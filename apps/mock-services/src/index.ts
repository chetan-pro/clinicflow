import pg from "pg";
import { createOutbox } from "./outbox.ts";
import { buildServer } from "./server.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

const db = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
// Without this listener, losing the database while idle would crash the process. The pool reconnects by itself.
db.on("error", (error) => console.error("Lost a database connection:", error.message));
await createOutbox(db);

// Runs inside Docker, where 0.0.0.0 is needed to be reachable. Compose opens it to this computer only.
await buildServer(db).listen({ host: "0.0.0.0", port: 4000 });
console.log("Mock services are listening on port 4000");
