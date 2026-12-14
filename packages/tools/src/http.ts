import type { ToolResult } from "./result.ts";

/** Where another service's API is. timeoutMs is 10 seconds unless set. */
export type Service = { baseUrl: string; timeoutMs?: number };

export type HttpAnswer = { ok: true; data: unknown } | { ok: false; status: number | null }; // null: no answer

/** Sends a request and returns JSON. It never throws for a slow, broken or unreachable server. */
export async function requestJson(url: string, timeoutMs = 10_000, init: RequestInit = {}): Promise<HttpAnswer> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? { ok: true, data: await res.json() } : { ok: false, status: res.status };
  } catch {
    return { ok: false, status: null };
  }
}

/**
 * Turns a failed request into a tool error. A busy, broken or silent server may recover, so that is retryable.
 * The message carries only the status: addresses and bodies hold patient details and must not reach logs.
 */
export function httpError(service: "FHIR" | "PAYER" | "MESSAGING" | "MODEL", status: number | null): ToolResult<never> {
  if (status === null || status >= 500 || status === 429) {
    const reason = status === null ? "no answer" : `it answered ${status}`;
    return {
      ok: false,
      error: { code: `${service}_UNAVAILABLE`, retryable: true, message: `The ${service} server is unavailable: ${reason}` },
    };
  }
  return {
    ok: false,
    error: { code: `${service}_REJECTED`, retryable: false, message: `The ${service} server refused the request (${status})` },
  };
}
