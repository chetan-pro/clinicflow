import { createHash } from "node:crypto";
import type { Model } from "@clinicflow/agent/model";
import type { Run } from "@clinicflow/agent/run";
import { judgeMessage, passes, sentMessage } from "./judge.ts";

/** The share of runs whose patient message is judged in production. */
export const ONLINE_SHARE = 0.1;

/**
 * Whether a run is in the sample. It depends only on the run ID, so a run is judged once, by whichever worker
 * sends its message, and the sample can be checked later from the IDs alone.
 */
export function sampled(runId: string, share = ONLINE_SHARE): boolean {
  return createHash("sha256").update(runId).digest().readUInt32BE(0) / 2 ** 32 < share;
}

/** True when this save sent the booking message to the patient. */
export function justSent(before: Run, after: Run): boolean {
  return after.history.slice(before.history.length).some((h) => h.kind === "step" && h.event === "send_message" && h.result === "ok");
}

export type OnlineVerdict = { at: string; kind: "online_eval"; name: string; result: string; details: object };

/** The judge's verdict on the message that was sent, as an audit event: "pass", "fail" or the judge's error code. */
export async function judgeSent(judge: { model: Model; name: string }, run: Run, now: Date): Promise<OnlineVerdict | null> {
  const sent = sentMessage(run);
  if (!sent) return null;
  const verdict = await judgeMessage(judge.model, sent.facts, sent.message);
  return {
    at: now.toISOString(),
    kind: "online_eval",
    name: judge.name,
    result: verdict.ok ? (passes(verdict.data) ? "pass" : "fail") : verdict.error.code,
    details: verdict.ok ? verdict.data : { message: verdict.error.message },
  };
}
