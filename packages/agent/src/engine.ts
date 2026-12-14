import { setTimeout as sleep } from "node:timers/promises";
import type { ModelSize } from "./config.ts";
import type { Model, ModelCall } from "./model.ts";
import type { Run } from "./run.ts";
import type { Call, Services } from "./step.ts";
import { steps } from "./steps.ts";

const MAX_STEPS = 12; // without a person's decision in between
const MAX_TOKENS = 50_000; // for the whole run
const RETRY_AFTER_MS = [500, 1_000, 2_000];

export type Engine = Omit<Services, "models" | "tool"> & {
  connectModel: (size: ModelSize, onCall: (call: ModelCall) => void) => Model;
  save: (run: Run, calls: Call[]) => Promise<void>;
  logError: (runId: string, error: unknown) => void;
  wait?: (ms: number) => Promise<unknown>; // only tests set this
};

/**
 * Does one step after another until the run ends or needs a person. The run is saved after every step, so after a
 * crash this can be called again with the last saved run. At most the last step is done twice, and the
 * idempotency keys make that harmless.
 */
export async function continueRun(run: Run, engine: Engine): Promise<Run> {
  while (run.status === "running") {
    const calls: Call[] = [];
    run = await doStep(run, engine, calls);
    await engine.save(run, calls);
  }
  return run;
}

async function doStep(run: Run, engine: Engine, calls: Call[]): Promise<Run> {
  if (run.stepsSinceDecision >= MAX_STEPS) return { ...run, ...stop(run, "TOO_MANY_STEPS", `More than ${MAX_STEPS} steps`) };
  if (run.tokensUsed >= MAX_TOKENS) return { ...run, ...stop(run, "TOO_MANY_TOKENS", `More than ${MAX_TOKENS} tokens`) };

  let tokens = 0;
  const count = ({ model, ...usage }: ModelCall) => {
    tokens += usage.inputTokens + usage.outputTokens;
    calls.push({ at: engine.now().toISOString(), kind: "model_call", name: model, result: "ok", details: usage });
  };
  const models = { small: engine.connectModel("small", count), large: engine.connectModel("large", count) };
  const tool: Services["tool"] = async (name, args, call) => {
    const at = engine.now().toISOString();
    const started = performance.now();
    const note = (result: string) => {
      const ms = Math.round(performance.now() - started);
      calls.push({ at, kind: "tool_call", name, result, details: { args, ms } });
    };
    try {
      const result = await call();
      note(result.ok ? "ok" : result.error.code);
      return result;
    } catch (error) {
      note("UNEXPECTED_ERROR");
      throw error;
    }
  };
  const finish = (result: string, change: Partial<Run>): Run => ({
    ...run,
    ...change,
    stepsSinceDecision: run.stepsSinceDecision + 1,
    tokensUsed: run.tokensUsed + tokens,
    history: [...run.history, { at: engine.now().toISOString(), kind: "step", event: run.step, result }],
  });

  try {
    for (let attempt = 0; ; attempt++) {
      const result = await steps[run.step](run, { ...engine, models, tool });
      if (result.ok) {
        const { event, ...change } = result.data;
        return finish(event ?? change.outcome?.code ?? "ok", change);
      }
      const { code, message, retryable } = result.error;
      const delay = RETRY_AFTER_MS[attempt];
      if (!retryable || delay === undefined) {
        return finish(code, stop(run, code, message));
      }
      await (engine.wait ?? sleep)(delay);
    }
  } catch (error) {
    // A bug must not leave the run stuck. A person gets it, and the log gets the details.
    engine.logError(run.id, error);
    return finish("UNEXPECTED_ERROR", stop(run, "UNEXPECTED_ERROR", `Something broke in the step "${run.step}"`));
  }
}

/** Hands the run to a person. They must know if a visit was already booked, or they might book a second one. */
const stop = (run: Run, code: string, message: string): Partial<Run> => ({
  status: "handed_over",
  outcome: { code, message: run.booking ? `The visit is already booked. ${message}` : message },
});
