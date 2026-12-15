import type { ModelSize } from "@clinicflow/agent/config";
import type { Model, ModelCall } from "@clinicflow/agent/model";
import { IntakeRecord } from "@clinicflow/tools/intake";
import type { EvalCase } from "./case.ts";

/**
 * A model that already knows the right answer: it reads every note as the case's expected record. It costs nothing,
 * and it checks the eval itself, not the agent. With it, every case should pass. A case that fails anyway has a wrong
 * expectation, or the code around the model has a bug.
 * It finds no slot for a time wish, so those runs take the earliest slot and say so in a remark.
 */
export function standIn(evalCase: EvalCase): ((size: ModelSize, onCall: (call: ModelCall) => void) => Model) | null {
  const record = IntakeRecord.safeParse(withoutMissingFields(evalCase.expected.extracted));
  if (!record.success) return null; // the case lists only some fields, so there is no full answer to give
  return (size, onCall) => ({
    async answer({ input, tools }) {
      let answer: unknown = record.data;
      if (tools?.length) answer = { slotIds: [] };
      else if (input.startsWith("{")) answer = `Booked: ${Object.values(JSON.parse(input)).join(", ")}.`; // a draft
      onCall({ model: `stand-in-${size}`, inputTokens: 0, outputTokens: 0, ms: 0 });
      const text = JSON.stringify({ answer });
      return { ok: true, data: { text, end: "complete", toolCalls: [], turn: [], inputTokens: 0, outputTokens: 0 } };
    },
  });
}

function withoutMissingFields(extracted: Record<string, unknown> | undefined) {
  if (!extracted) return undefined;
  const { missingFields: _, ...record } = extracted;
  return record;
}
