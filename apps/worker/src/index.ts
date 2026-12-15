import { modelConfig } from "@clinicflow/agent/config";
import { createModel } from "@clinicflow/agent/model";
import { judgeConfig } from "@clinicflow/evals/judge";
import { connectDb } from "@clinicflow/runs/db";
import { setting } from "@clinicflow/runs/env";
import { connectQueue } from "@clinicflow/runs/queue";
import { createTables } from "@clinicflow/runs/store";
import { tracerFromEnv } from "@clinicflow/telemetry/tracing";
import { createFhirClient } from "@clinicflow/tools/fhir";
import { startWorker } from "./worker.ts";

const models = { small: modelConfig(process.env, "small"), large: modelConfig(process.env, "large") };
const redisUrl = setting("REDIS_URL");
const services = {
  fhir: createFhirClient(setting("FHIR_URL")),
  payer: { baseUrl: setting("PAYER_URL") },
  messaging: { baseUrl: setting("MESSAGING_URL") },
};
const db = connectDb(setting("DATABASE_URL"));
await createTables(db);
const queue = await connectQueue(redisUrl);
const tracer = tracerFromEnv(process.env);
const judgeSetup = judgeConfig(process.env, models.large.provider);
if (typeof judgeSetup === "string") console.log(`Online evals are off: ${judgeSetup}`);
const judge = typeof judgeSetup === "string" ? null : { model: createModel(judgeSetup), name: judgeSetup.model };

const worker = startWorker({
  db,
  queue,
  redisUrl,
  watchers: { tracer, judge },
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
    await tracer?.shutdown();
    await queue.close();
    await db.close();
  });
}
