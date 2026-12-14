import { buildServer } from "./server.ts";

// Runs inside Docker, where 0.0.0.0 is needed to be reachable. Compose opens it to this computer only.
await buildServer().listen({ host: "0.0.0.0", port: 4000 });
console.log("Mock services are listening on port 4000");
