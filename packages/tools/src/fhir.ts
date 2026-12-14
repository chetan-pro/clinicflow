import { z } from "zod";
import { httpError, requestJson } from "./http.ts";
import type { ToolResult } from "./result.ts";

const Bundle = z.object({
  entry: z.array(z.object({ resource: z.unknown() })).default([]),
  link: z.array(z.object({ relation: z.string(), url: z.string() })).default([]),
});

const Saved = z.object({
  entry: z.array(z.object({ response: z.object({ location: z.string() }) })),
});

export type SearchParams = [name: string, value: string][];

/** What a tool that only looks things up receives. It has no way to change data. */
export type FhirReader = {
  /** Returns the first page of matches, or every page when allPages is set. */
  search(type: string, params: SearchParams, options?: { allPages?: boolean }): Promise<ToolResult<unknown[]>>;
};

export type FhirWrite = {
  fullUrl?: string; // a temporary name, so another record in the same transaction can point to this one
  resource: object;
  request: { method: "POST" | "PUT"; url: string; ifMatch?: string; ifNoneExist?: string };
};

export type FhirClient = FhirReader & {
  /**
   * Saves every record or none, and returns their IDs in order. FHIR_CONFLICT means somebody else changed
   * one of them first, so nothing was saved.
   */
  transaction(writes: FhirWrite[]): Promise<ToolResult<string[]>>;
};

export function createFhirClient(baseUrl: string, timeoutMs?: number): FhirClient {
  return {
    async search(type, params, { allPages = false } = {}) {
      const resources: unknown[] = [];
      let url: string | undefined = `${baseUrl}/${type}?${new URLSearchParams(params)}`;
      while (url) {
        // HAPI reuses a search result for a while. We must see a slot that was booked a second ago.
        const page = await requestJson(url, timeoutMs, { headers: { "Cache-Control": "no-cache" } });
        if (!page.ok) return httpError("FHIR", page.status);
        const bundle = Bundle.parse(page.data);
        resources.push(...bundle.entry.map((e) => e.resource));
        url = allPages ? bundle.link.find((l) => l.relation === "next")?.url : undefined;
      }
      return { ok: true, data: resources };
    },

    async transaction(writes) {
      const res = await requestJson(baseUrl, timeoutMs, {
        method: "POST",
        headers: { "Content-Type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: writes }),
      });
      if (res.ok) {
        // A location looks like "Appointment/1234/_history/1".
        return { ok: true, data: Saved.parse(res.data).entry.map((e) => e.response.location.split("/")[1]!) };
      }
      if (res.status === 409 || res.status === 412) {
        return {
          ok: false,
          error: { code: "FHIR_CONFLICT", retryable: false, message: "Somebody else changed this record first" },
        };
      }
      return httpError("FHIR", res.status);
    },
  };
}

/** In a FHIR search a comma means "or". Escaping makes a value from a note match only as plain text. */
export function escapeSearchValue(value: string): string {
  return value.replace(/[\\,$|]/g, "\\$&");
}

const KEY_SYSTEM = "urn:clinicflow:idempotency-key";

/** The label that marks a record as created by one request. */
export const keyIdentifier = (idempotencyKey: string) => ({ system: KEY_SYSTEM, value: idempotencyKey });

/** The search that finds it, for a "create only if this finds nothing" request. */
export const keyQuery = (idempotencyKey: string) =>
  new URLSearchParams({ identifier: `${KEY_SYSTEM}|${escapeSearchValue(idempotencyKey)}` }).toString();

/** Finds the record an earlier try of the same request already created, if there is one. */
export async function findByKey(fhir: FhirReader, type: string, idempotencyKey: string): Promise<ToolResult<unknown>> {
  const search = await fhir.search(type, [["identifier", `${KEY_SYSTEM}|${escapeSearchValue(idempotencyKey)}`]]);
  return search.ok ? { ok: true, data: search.data[0] } : search;
}
