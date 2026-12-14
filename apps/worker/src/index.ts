import { modelConfig } from "@clinicflow/agent/config";
import { createModel } from "@clinicflow/agent/model";
import { connectDb } from "@clinicflow/runs/db";
import { connectQueue } from "@clinicflow/runs/queue";
import { createTables } from "@clinicflow/runs/store";
import { createFhirClient } from "@clinicflow/tools/fhir";
import { startWorker } from "./worker.ts";

const read = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. See .env.example`);
  return value;
};

const models = { small: modelConfig(process.env, "small"), large: modelConfig(process.env, "large") };
const redisUrl = read("REDIS_URL");
const services = {
  fhir: createFhirClient(read("FHIR_URL")),
  payer: { baseUrl: read("PAYER_URL") },
  messaging: { baseUrl: read("MESSAGING_URL") },
};
const db = connectDb(read("DATABASE_URL"));
await createTables(db);
const queue = await connectQueue(redisUrl);

const worker = startWorker({
  db,
  queue,
  redisUrl,
  services: {
    ...services,
    connectModel: (size, onCall) => createModel({ ...models[size], onCall }),
    now: () => new Date(),
    logError: (runId, error) => console.error(`Run ${runId}:`, error),
  },
});
console.log(`The worker is running with ${models.small.model} and ${models.large.model}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    console.log("Finishing the current runs");
    await worker.stop();
    await queue.close();
    await db.close();
  });
}
