import { getPriorAuthStatus } from "@clinicflow/tools/payer";
import { findFinishedReport } from "@clinicflow/tools/reports";
import type { Run } from "./run.ts";
import { end, next, type Services, type StepResult } from "./step.ts";
import { afterPriorAuth } from "./test-order.ts";

type WaitingServices = Omit<Services, "models" | "messaging" | "tool" | "slotHolds">;

const REPORT_DAYS = 30; // after the visit

/**
 * Looks whether the insurer or the lab has answered a waiting run. Returns the changed run, or null if there is
 * nothing new. A wait can be checked thousands of times, so checks without news are not saved or recorded.
 */
export async function checkWaiting(run: Run, services: WaitingServices): Promise<Run | null> {
  const news = await look(run, services);
  if (!news) return null;
  if (!news.ok) {
    const { code, message, retryable } = news.error;
    // If the other service is down, the next check simply tries again.
    return retryable ? null : changed(run, services.now(), { status: "handed_over", outcome: { code, message } });
  }
  return changed(run, services.now(), news.data);
}

const changed = (run: Run, at: Date, change: Partial<Run>): Run => ({
  ...run,
  status: "running",
  stepsSinceDecision: 0,
  ...change,
  history: [...run.history, { at: at.toISOString(), kind: "answer", event: run.status, result: change.outcome?.code ?? "ok" }],
});

async function look(run: Run, { fhir, payer, now }: WaitingServices): Promise<StepResult | null> {
  if (run.status === "awaiting_prior_auth") {
    const answer = await getPriorAuthStatus(payer, run.priorAuthId!);
    if (!answer.ok) return answer;
    return answer.data.status === "pending" ? null : afterPriorAuth(answer.data.status);
  }
  if (run.status === "awaiting_report") {
    const { serviceRequestId, visitStart } = run.booking!;
    const found = await findFinishedReport(fhir, serviceRequestId!);
    if (!found.ok) return found;
    if (found.data.reportId) return next("propose_report", { reportId: found.data.reportId });
    const daysSince = (now().getTime() - Date.parse(visitStart)) / 86_400_000;
    return daysSince > REPORT_DAYS
      ? end("report_not_received", "REPORT_NOT_RECEIVED", `No report came within ${REPORT_DAYS} days of the visit`)
      : null;
  }
  return null;
}
