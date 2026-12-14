import { Queue, Worker } from "bullmq";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunRef } from "./store.ts";

const NAME = "runs";

export type RunQueue = { add(run: RunRef): Promise<void>; close(): Promise<void> };

/**
 * The queue only says "look at this run". Everything about the run stays in Postgres, so Redis never holds patient
 * details, and a lost job loses nothing: takeDueRuns finds the run again.
 */
export async function connectQueue(redisUrl: string): Promise<RunQueue> {
  // If Redis goes away later, adding fails at once instead of keeping the caller waiting.
  const connection = { url: redisUrl, enableOfflineQueue: false, maxRetriesPerRequest: 1 };
  const queue = new Queue(NAME, { connection });
  queue.on("error", logError);
  const ready = await Promise.race([queue.waitUntilReady().then(() => true), sleep(5_000, false, { ref: false })]);
  if (!ready) {
    void queue.close().catch(() => {});
    throw new Error("Redis did not answer within 5 seconds");
  }
  return {
    async add({ id, version }) {
      // The same run at the same version is one job, however often it is added.
      await queue.add("continue", { id }, { jobId: `${id}-${version}`, removeOnComplete: true, removeOnFail: true });
    },
    close: () => queue.close(),
  };
}

// When nothing answers at the address, the message is empty and only the code says why.
const logError = (error: Error & { code?: string }) => console.error("Queue:", error.message || error.code);

/** Calls `handle` for each run on the queue, up to `concurrency` at once. If this process dies, its jobs run again. */
export function consumeQueue(
  redisUrl: string,
  handle: (runId: string) => Promise<void>,
  { concurrency = 5 } = {},
): { close(): Promise<void> } {
  const worker = new Worker<{ id: string }>(NAME, (job) => handle(job.data.id), {
    connection: { url: redisUrl, maxRetriesPerRequest: null },
    concurrency,
  });
  worker.on("error", logError);
  worker.on("failed", (job, error) => console.error(`Run ${job?.data.id} could not continue:`, error.message));
  return { close: () => worker.close() };
}
