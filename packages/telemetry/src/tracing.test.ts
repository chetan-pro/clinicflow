import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import { type Run, startRun } from "@clinicflow/agent/run";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import { clinic, decided } from "../../agent/src/clinic.fixture.ts";
import { createRunTracer, traceIdOf } from "./tracing.ts";

const referral: IntakeRecord = {
  kind: "specialist_referral",
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: "+91 00000 00042", insuranceMemberId: "CF100001" },
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology", reason: "Palpitations", urgency: "routine", preferredLocation: null, timeWish: null,
};

test("a run becomes one trace: a span per step, a child span per model or tool call, and no personal data", async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = createRunTracer(exporter, { batch: false });
  const { engine } = clinic(referral);
  const model = engine.connectModel("small", () => {});
  let before: Run = startRun("6f1c2a3b-0000-4000-8000-00000000abcd", "Asha Bhosle, born 1991, phone +91 00000 00042");
  let started = new Date();
  const traced: Engine = {
    ...engine,
    // Like a real model, it reports its use; the fixture's model does not.
    connectModel: (_size, onCall) => ({
      answer: async (question) => {
        onCall({ model: "claude-haiku-5-5", inputTokens: 1000, outputTokens: 200, ms: 7 });
        return model.answer(question);
      },
    }),
    save: async (run, calls) => {
      tracer.recordStep(before, run, calls, started, new Date());
      [before, started] = [run, new Date()];
    },
  };
  const waiting = await continueRun(before, traced);
  const done = await continueRun(decided(waiting, { action: "approve" }), traced);
  assert.equal(done.status, "done");
  before = done; // the decision itself is saved by the API, not traced here

  const spans = exporter.getFinishedSpans();
  const traceId = traceIdOf(done.id);
  assert.equal(traceId, "6f1c2a3b00004000800000000000abcd"); // the run ID without dashes
  assert.ok(spans.every((s) => s.spanContext().traceId === traceId));

  const stepSpans = spans.filter((s) => s.name.startsWith("step "));
  assert.deepEqual(stepSpans.map((s) => s.name), done.history.filter((h) => h.kind === "step").map((h) => `step ${h.event}`));
  assert.ok(stepSpans.every((s) => s.parentSpanContext === undefined));
  for (const child of spans.filter((s) => !s.name.startsWith("step "))) {
    assert.ok(stepSpans.some((s) => s.spanContext().spanId === child.parentSpanContext?.spanId), child.name);
  }

  const modelSpan = spans.find((s) => s.name === "model claude-haiku-5-5")!;
  assert.equal(modelSpan.attributes["gen_ai.usage.input_tokens"], 1000);
  assert.equal(modelSpan.attributes["gen_ai.usage.cost"], 0.0002); // (1000 × 0.1 + 200 × 0.5) / 1,000,000
  const send = spans.find((s) => s.name === "tool send_message")!;
  assert.equal(send.attributes["clinicflow.tool.result"], "ok");

  const everything = JSON.stringify(spans.map((s) => [s.name, s.attributes]));
  for (const personal of ["Asha", "Bhosle", "1991", "00000 00042", "+91", "CF100001", "\"asha\"", "Palpitations", "Mehta"]) {
    const at = everything.indexOf(personal);
    assert.ok(at < 0, `${personal} was sent: ${everything.slice(Math.max(0, at - 200), at + 60)}`);
  }
});
