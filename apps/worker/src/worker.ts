import { continueRun, type Engine } from "@clinicflow/agent/engine";
import { checkWaiting } from "@clinicflow/agent/waiting";
import type { Db } from "@clinicflow/runs/db";
import { consumeQueue, type RunQueue } from "@clinicflow/runs/queue";
import { loadRun, RunChangedError, saveRun, takeDueRuns } from "@clinicflow/runs/store";

export type WorkerServices = Omit<Engine, "save">;

/**
 * Takes one run as far as it can go: until it ends, or needs a person, the insurer or the lab.
 * It is safe to call at any time and more than once, because the saved run says what to do next.
 */
export async function workOnRun(db: Db, services: WorkerServices, runId: string): Promise<void> {
  let stored = await loadRun(db, runId);
  if (!stored) throw new Error("There is no such run");
  const save: Engine["save"] = async (run, calls) => {
    stored = await saveRun(db, stored!, run, calls);
  };
  try {
    const news = await checkWaiting(stored.run, services);
    if (news) await save(news, []);
    await continueRun(stored.run, { ...services, save });
  } catch (error) {
    // Another worker or a coordinator was faster. The run goes on from what they saved.
    if (!(error instanceof RunChangedError)) throw error;
    console.log(error.message);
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
  { db, queue, redisUrl, services, lookEveryMs = 60_000 }:
  { db: Db; queue: RunQueue; redisUrl: string; services: WorkerServices; lookEveryMs?: number },
): { stop(): Promise<void> } {
  const consumer = consumeQueue(redisUrl, (runId) => workOnRun(db, services, runId));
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
