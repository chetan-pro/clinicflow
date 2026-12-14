import { z } from "zod";
import { httpError, requestJson } from "./http.ts";
import type { ToolResult } from "./result.ts";

const AuthStatus = z.enum(["approved", "pending", "denied"]);

const Eligibility = z.discriminatedUnion("eligible", [
  z.object({ eligible: z.literal(true) }),
  z.object({ eligible: z.literal(false), reason: z.string() }),
]);
export type Eligibility = z.infer<typeof Eligibility>;

const PriorAuth = z.discriminatedUnion("required", [
  z.object({ required: z.literal(false) }),
  z.object({ required: z.literal(true), status: AuthStatus, authId: z.string() }),
]);
export type PriorAuth = z.infer<typeof PriorAuth>;

const PriorAuthStatus = z.object({ status: AuthStatus });

/** Where the insurer's API is. timeoutMs is 10 seconds unless set. */
export type PayerClient = { baseUrl: string; timeoutMs?: number };

/** Asks the insurer if the plan covers a specialty or test. "Not eligible" is a normal answer, not an error. */
export function checkEligibility(
  payer: PayerClient,
  input: { memberId: string; serviceType: string },
): Promise<ToolResult<Eligibility>> {
  return ask(payer, Eligibility, "/eligibility", input);
}

/**
 * Asks whether a test needs prior approval and, if it does, requests it.
 * This creates a request at the insurer, so it takes an idempotency key: sending it twice makes one request.
 */
export function checkPriorAuth(
  payer: PayerClient,
  input: { memberId: string; testCode: string; idempotencyKey: string },
): Promise<ToolResult<PriorAuth>> {
  return ask(payer, PriorAuth, "/prior-auth", input);
}

/** Looks up a request that was pending. It changes nothing. */
export function getPriorAuthStatus(
  payer: PayerClient,
  authId: string,
): Promise<ToolResult<z.infer<typeof PriorAuthStatus>>> {
  return ask(payer, PriorAuthStatus, `/prior-auth/${encodeURIComponent(authId)}`);
}

async function ask<T>(payer: PayerClient, answer: z.ZodType<T>, path: string, body?: object): Promise<ToolResult<T>> {
  const res = await requestJson(
    payer.baseUrl + path,
    payer.timeoutMs ?? 10_000,
    body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  if (res.ok) return { ok: true, data: answer.parse(res.data) };
  if (res.status === 404) {
    return {
      ok: false,
      error: body
        ? { code: "MEMBER_NOT_FOUND", retryable: false, message: "The insurer does not know this member ID" }
        : { code: "PRIOR_AUTH_NOT_FOUND", retryable: false, message: "The insurer does not know this prior approval" },
    };
  }
  return httpError("PAYER", res.status);
}
