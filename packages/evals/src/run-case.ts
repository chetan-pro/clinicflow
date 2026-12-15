import { randomUUID } from "node:crypto";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import { memoryHolds } from "@clinicflow/agent/holds";
import { addReply, decide, type Decision, type Proposal, type Run, startRun } from "@clinicflow/agent/run";
import type { Call } from "@clinicflow/agent/step";
import type { Approvals, EvalCase } from "./case.ts";

/** Everything a run needs except saving: an eval keeps the run in memory, so it never touches the runs database. */
/** Each case gets its own slot holds, so a case runs as if it were the only run. */
export type CaseServices = Omit<Engine, "save" | "slotHolds">;

export type CaseResult = {
  caseId: string;
  run: Run;
  calls: Call[]; // the audit log: every tool call and model call, in order
  approvals: { afterCall: number; proposal: Proposal }[]; // exactly what was approved, and when
  ms: number; // wall time of the whole case, without the time a person would take to decide
  error: string | null; // the eval itself failed, so the case says nothing about the agent
};

// A real coordinator answers a handful of times. More than this means the run goes round in a circle.
const MAX_TURNS = 10;

/**
 * Runs one case from the note to where it stops, with a simulated coordinator, and the doctor's replies from the case.
 * The run gets a new ID every time, so its idempotency keys never meet those of an earlier eval.
 */
export async function runCase(evalCase: EvalCase, services: CaseServices, id: string = randomUUID()): Promise<CaseResult> {
  const calls: Call[] = [];
  const approvals: CaseResult["approvals"] = [];
  const engine: Engine = { ...services, slotHolds: memoryHolds(), save: async (_run, stepCalls) => void calls.push(...stepCalls) };
  const coordinator = simulatedCoordinator(evalCase.approvals);
  const replies = [...evalCase.input.replies];
  const started = performance.now();
  let run = startRun(id, evalCase.input.text);
  const result = (error: string | null): CaseResult => ({
    caseId: evalCase.id, run, calls, approvals, ms: Math.round(performance.now() - started), error,
  });

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      run = await continueRun(run, engine);
      const reply = run.status === "awaiting_info" ? replies.shift() : undefined;
      if (reply) {
        run = must(addReply(run, { text: reply, by: "eval", at: services.now() }));
        continue;
      }
      const decision = run.status === "awaiting_approval" ? coordinator(run.proposal!) : null;
      if (!decision) return result(null);
      run = must(decide(run, { proposalId: run.proposal!.id, by: "eval", at: services.now(), decision }));
      if (decision.action === "approve") approvals.push({ afterCall: calls.length, proposal: run.approved! });
    }
    return result(`Still going after ${MAX_TURNS} turns`);
  } catch (error) {
    return result(error instanceof Error ? error.message : String(error));
  }
}

/** Answers proposals the way the case says. Returns null where it has to stop: it never picks a patient. */
export function simulatedCoordinator(approvals: Approvals): (proposal: Proposal) => Decision | null {
  let answered = 0;
  let slotChanged = false;
  return (proposal) => {
    if (proposal.kind === "pick_patient") return null;
    answered++;
    if (approvals === "reject_first" && answered === 1) return { action: "reject", reason: "Rejected by the eval" };
    if (approvals === "edit_slot" && proposal.kind === "booking" && !slotChanged && proposal.otherSlots[0]) {
      slotChanged = true;
      return { action: "change_slot", slotId: proposal.otherSlots[0].slotId };
    }
    return { action: "approve" };
  };
}

function must<T>(result: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}
