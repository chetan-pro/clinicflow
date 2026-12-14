import { createHash } from "node:crypto";
import fastify from "fastify";
import { z } from "zod";
import { type Db, listMessages, saveMessage } from "./outbox.ts";

// A stand-in for the insurance company and the messaging provider.
//
// Insurance: the answer depends only on the member ID, so every run and
// every eval gets the same result:
//   not "CF" and 6 digits   unknown member (404)
//   ends in 0               not eligible
//   ends in 5               prior approval is pending first, then approved on the next check
//   ends in 8               prior approval is denied
//   ends in 9               the insurer is down (503)
//   anything else           eligible, and approved at once
//
// Messages: saved in Postgres and never sent to anyone.
//
// Nothing is kept in memory, so a restart changes nothing.

const Text = z.string().trim().min(1);
const EligibilityRequest = z.object({ memberId: Text, serviceType: Text });
const PriorAuthRequest = z.object({ memberId: Text, testCode: Text, idempotencyKey: Text });

const MessageRequest = z.object({ to: Text, text: Text.max(2000), idempotencyKey: Text });
const MessageQuery = z.object({ to: Text });

const isKnown = (memberId: string) => /^CF\d{6}$/.test(memberId);
const needsPriorAuth = (testCode: string) => /^(MRI|CT)-/.test(testCode);

export function buildServer(db: Db) {
  const app = fastify();

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: z.prettifyError(error) });
    return reply.send(error);
  });

  app.get("/health", (_request, reply) => reply.send({ ok: true }));

  app.post("/eligibility", (request, reply) => {
    const { memberId } = EligibilityRequest.parse(request.body);
    if (!isKnown(memberId)) return reply.code(404).send({ error: "Unknown member" });
    if (memberId.endsWith("9")) return reply.code(503).send({ error: "Try again later" });
    if (memberId.endsWith("0")) return reply.send({ eligible: false, reason: "The plan does not cover this service" });
    return reply.send({ eligible: true });
  });

  app.post("/prior-auth", (request, reply) => {
    const { memberId, testCode, idempotencyKey } = PriorAuthRequest.parse(request.body);
    if (!isKnown(memberId)) return reply.code(404).send({ error: "Unknown member" });
    if (memberId.endsWith("9")) return reply.code(503).send({ error: "Try again later" });
    if (!needsPriorAuth(testCode)) return reply.send({ required: false });
    // The same key always gives the same ID, so a repeated request is the same request, not a second one.
    const authId = `PA-${memberId}-${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 8)}`;
    return reply.send({ required: true, status: statusFor(memberId, "first answer"), authId });
  });

  app.get<{ Params: { authId: string } }>("/prior-auth/:authId", (request, reply) => {
    const memberId = /^PA-(CF\d{6})-[0-9a-f]{8}$/.exec(request.params.authId)?.[1];
    if (!memberId) return reply.code(404).send({ error: "Unknown prior approval" });
    return reply.send({ status: statusFor(memberId, "later check") });
  });

  app.post("/messages", async (request, reply) => {
    const messageId = await saveMessage(db, MessageRequest.parse(request.body));
    if (messageId === null) return reply.code(409).send({ error: "This key was used for a different message" });
    return { messageId };
  });

  app.get("/messages", async (request) => ({ messages: await listMessages(db, MessageQuery.parse(request.query).to) }));

  return app;
}

function statusFor(memberId: string, when: "first answer" | "later check") {
  if (memberId.endsWith("8")) return "denied";
  return memberId.endsWith("5") && when === "first answer" ? "pending" : "approved";
}
