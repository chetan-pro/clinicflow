import { createHash } from "node:crypto";
import { ROOT_CONTEXT, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor, type IdGenerator, RandomIdGenerator, type ReadableSpan, SimpleSpanProcessor, type SpanExporter,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { costOf } from "@clinicflow/agent/prices";
import type { Run } from "@clinicflow/agent/run";
import type { Call } from "@clinicflow/agent/step";
import { maskAttributes } from "./mask.ts";

export type RunTracer = {
  /** Records one step of a run, from the run before and after it and the calls it made. */
  recordStep(before: Run, after: Run, calls: Call[], startedAt: Date, endedAt: Date): void;
  /** Sends what is still waiting. Call it before the process stops. */
  shutdown(): Promise<void>;
};

/** The trace ID is the run ID, so a run's trace can be found from the approval screen, and every step joins it. */
export function traceIdOf(runId: string): string {
  const hex = runId.replaceAll("-", "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : createHash("sha256").update(runId).digest("hex").slice(0, 32);
}

// The SDK asks for a trace ID only for a span without a parent. A step span is started right after `next` is set,
// in the same synchronous call, so it gets the run's trace ID; every other span gets a random one as usual.
class RunIds implements IdGenerator {
  next: string | null = null;
  private random = new RandomIdGenerator();
  generateTraceId() {
    const id = this.next ?? this.random.generateTraceId();
    this.next = null;
    return id;
  }
  generateSpanId() {
    return this.random.generateSpanId();
  }
}

/**
 * Every span passes through here on its way out, so personal data is masked in one place, whatever code made the span.
 * A failed send is logged: traces that silently stop arriving look exactly like a quiet system.
 */
class MaskingExporter implements SpanExporter {
  private inner: SpanExporter;
  constructor(inner: SpanExporter) {
    this.inner = inner;
  }
  export(spans: ReadableSpan[], done: Parameters<SpanExporter["export"]>[1]) {
    const masked = spans.map((span) => Object.create(span, { attributes: { value: maskAttributes(span.attributes) } }));
    this.inner.export(masked, (result) => {
      if (result.code !== 0) console.error(`Sending ${spans.length} spans failed:`, result.error?.message ?? "no reason given");
      done(result);
    });
  }
  shutdown() {
    return this.inner.shutdown();
  }
  forceFlush() {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

/** `batch: false` sends each span at once; tests use it to read spans right after a step. */
export function createRunTracer(exporter: SpanExporter, { batch = true } = {}): RunTracer {
  const ids = new RunIds();
  const masking = new MaskingExporter(exporter);
  const provider = new TracerProvider({
    idGenerator: ids,
    resource: resourceFromAttributes({ "service.name": "clinicflow-worker" }),
    spanProcessors: [batch ? new BatchSpanProcessor({ exporter: masking }) : new SimpleSpanProcessor({ exporter: masking })],
  });
  const tracer = provider.getTracer("clinicflow");

  return {
    recordStep(before, after, calls, startedAt, endedAt) {
      const last = after.history.at(-1);
      const isNew = after.history.length > before.history.length && last;
      const name = isNew ? (last.kind === "step" ? `step ${last.event}` : `${last.kind} ${last.event}`) : "step";
      const result = isNew ? last.result : "ok";
      const cost = costOf(calls);
      const retries = calls.filter((call, i) => calls.slice(0, i).some((c) => c.name === call.name && c.result !== "ok")).length;

      ids.next = traceIdOf(after.id);
      const step = tracer.startSpan(name, { startTime: startedAt, attributes: {
        "langfuse.trace.name": after.record?.kind ?? "intake",
        "langfuse.session.id": after.id,
        "clinicflow.run.id": after.id,
        "clinicflow.step.result": result,
        "clinicflow.run.status": after.status,
        "clinicflow.calls.retries": retries,
        "clinicflow.calls.failed": calls.filter((c) => c.result !== "ok").length,
        ...(cost === null ? {} : { "clinicflow.cost_usd": cost }),
      } }, ROOT_CONTEXT);
      ids.next = null;
      const parent = trace.setSpan(ROOT_CONTEXT, step);
      const session = { "langfuse.session.id": after.id }; // on every span, so Langfuse can filter a run's calls too

      for (const call of calls) {
        const at = new Date(call.at);
        const details = call.details as { ms?: number; args?: object; inputTokens?: number; outputTokens?: number };
        const ms = details.ms ?? 0;
        let span: Span;
        if (call.kind === "model_call") {
          // A model call is noted when it ends; a tool call when it starts.
          const callCost = costOf([call]);
          span = tracer.startSpan(`model ${call.name}`, { startTime: new Date(at.getTime() - ms), attributes: {
            ...session,
            "langfuse.observation.type": "generation",
            "gen_ai.request.model": call.name,
            "gen_ai.usage.input_tokens": details.inputTokens ?? 0,
            "gen_ai.usage.output_tokens": details.outputTokens ?? 0,
            ...(callCost === null ? {} : { "gen_ai.usage.cost": callCost }),
          } }, parent);
          span.end(at);
        } else {
          span = tracer.startSpan(`tool ${call.name}`, { startTime: at, attributes: {
            ...session,
            "langfuse.observation.type": "tool",
            "clinicflow.tool.result": call.result,
            "gen_ai.tool.call.arguments": JSON.stringify(details.args ?? {}),
          } }, parent);
          if (call.result !== "ok") span.setStatus({ code: SpanStatusCode.ERROR, message: call.result });
          span.end(new Date(at.getTime() + ms));
        }
      }

      if (result === "UNEXPECTED_ERROR") step.setStatus({ code: SpanStatusCode.ERROR, message: result });
      step.end(endedAt);
    },
    shutdown: () => provider.shutdown(),
  };
}

/**
 * Tracing is on when OTEL_EXPORTER_OTLP_ENDPOINT is set; the exporter reads it and OTEL_EXPORTER_OTLP_HEADERS itself.
 * Without it the worker runs as before and says so once at start.
 */
export function tracerFromEnv(env: NodeJS.ProcessEnv): RunTracer | null {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT && !env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
    console.log("Tracing is off: OTEL_EXPORTER_OTLP_ENDPOINT is not set");
    return null;
  }
  return createRunTracer(new OTLPTraceExporter());
}
