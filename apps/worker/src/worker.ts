import { continueRun, type Engine } from "@clinicflow/agent/engine";
import { checkWaiting } from "@clinicflow/agent/waiting";
import type { Model } from "@clinicflow/agent/model";
import { judgeSent, justSent, sampled } from "@clinicflow/evals/online";
import type { Db } from "@clinicflow/runs/db";
import { consumeQueue, type RunQueue } from "@clinicflow/runs/queue";
import { addAuditEvent, loadRun, RunChangedError, saveRun, slotHolds, takeDueRuns } from "@clinicflow/runs/store";
import type { RunTracer } from "@clinicflow/telemetry/tracing";

/** The slot holds come from the database, so every worker sees the same ones. */
export type WorkerServices = Omit<Engine, "save" | "slotHolds">;
/** Optional extras: traces, and the judge that scores a sample of the messages sent to patients. */
export type Watchers = { tracer?: RunTracer | null; judge?: { model: Model; name: string } | null };

/**
 * Takes one run as far as it can go: until it ends, or needs a person, the insurer or the lab.
 * It is safe to call at any time and more than once, because the saved run says what to do next.
 */
export async function workOnRun(db: Db, services: WorkerServices, runId: string, { tracer, judge }: Watchers = {}): Promise<void> {
  let stored = await loadRun(db, runId);
  if (!stored) throw new Error("There is no such run");
  let stepStarted = new Date();
  const save: Engine["save"] = async (run, calls) => {
    const before = stored!.run;
    stored = await saveRun(db, stored!, run, calls);
    // Only what was saved is traced, so a trace never shows a step that another worker undid.
    tracer?.recordStep(before, run, calls, stepStarted, new Date());
    if (judge && justSent(before, run) && sampled(run.id)) await judgeOnline(db, judge, run, services.now());
    stepStarted = new Date();
  };
  try {
    const news = await checkWaiting(stored.run, services);
    if (news) await save(news, []);
    await continueRun(stored.run, { ...services, slotHolds: slotHolds(db), save });
  } catch (error) {
    // Another worker or a coordinator was faster. The run goes on from what they saved.
    if (!(error instanceof RunChangedError)) throw error;
    console.log(error.message);
  }
}

/** The online eval never stops a run: the message is already sent. A failure is logged, and the run goes on. */
async function judgeOnline(db: Db, judge: NonNullable<Watchers["judge"]>, run: Parameters<typeof justSent>[1], now: Date) {
  try {
    const verdict = await judgeSent(judge, run, now);
    if (verdict) await addAuditEvent(db, run.id, verdict);
  } catch (error) {
    console.error(`Online eval of run ${run.id} failed:`, (error as Error).message);
  }
}

/** Puts every run that is due on the queue: reports and prior approvals to check, and runs whose job got lost. */
export async function queueDueRuns(db: Db, queue: RunQueue): Promise<number> {
  // If the queue is down, the transaction is undone, so these runs stay due and the next look finds them.
  return db.transaction(async (tx) => {
    const due = await takeDueRuns(tx);
    for (const run of due) await queue.add(run);
    return due.length;
  });
}

export function startWorker(
  { db, queue, redisUrl, services, watchers = {}, lookEveryMs = 60_000 }:
  { db: Db; queue: RunQueue; redisUrl: string; services: WorkerServices; watchers?: Watchers; lookEveryMs?: number },
): { stop(): Promise<void> } {
  const consumer = consumeQueue(redisUrl, (runId) => workOnRun(db, services, runId, watchers));
  const look = () => queueDueRuns(db, queue).catch((error) => console.error("Looking for due runs failed:", error.message));
  void look();
  const timer = setInterval(look, lookEveryMs);
  return {
    /** Takes no new runs and waits for the current ones. */
    async stop() {
      clearInterval(timer);
      await consumer.close();
    },
  };
}
