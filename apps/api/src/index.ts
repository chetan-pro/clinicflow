import { connectDb } from "@clinicflow/runs/db";
import { setting } from "@clinicflow/runs/env";
import { connectQueue } from "@clinicflow/runs/queue";
import { createTables } from "@clinicflow/runs/store";
import { buildServer } from "./server.ts";

const coordinator = setting("COORDINATOR_NAME");
const redisUrl = setting("REDIS_URL");
const db = connectDb(setting("DATABASE_URL"));
await createTables(db);
const queue = await connectQueue(redisUrl);

const app = buildServer({ db, queue, coordinator });
// There is no login, so only this computer may connect.
await app.listen({ host: "127.0.0.1", port: 3000 });
console.log("The approval screen is at http://localhost:3000");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await queue.close();
    await db.close();
  });
}
