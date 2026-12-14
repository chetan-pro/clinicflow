import { z } from "zod";
import type { ToolResult } from "./result.ts";

const Bundle = z.object({
  entry: z.array(z.object({ resource: z.unknown() })).default([]),
  link: z.array(z.object({ relation: z.string(), url: z.string() })).default([]),
});

export type SearchParams = [name: string, value: string][];

export type FhirClient = {
  /** Returns the first page of matches, or every page when allPages is set. */
  search(type: string, params: SearchParams, options?: { allPages?: boolean }): Promise<ToolResult<unknown[]>>;
};

export function createFhirClient(baseUrl: string, timeoutMs = 10_000): FhirClient {
  return {
    async search(type, params, { allPages = false } = {}) {
      const resources: unknown[] = [];
      let url: string | undefined = `${baseUrl}/${type}?${new URLSearchParams(params)}`;
      while (url) {
        const page = await getJson(url, timeoutMs);
        if (!page.ok) return page;
        const bundle = Bundle.parse(page.data);
        resources.push(...bundle.entry.map((e) => e.resource));
        url = allPages ? bundle.link.find((l) => l.relation === "next")?.url : undefined;
      }
      return { ok: true, data: resources };
    },
  };
}

// Error messages carry only the status. The URL holds the patient's name, so it must not reach logs.
async function getJson(url: string, timeoutMs: number): Promise<ToolResult<unknown>> {
  try {
    const res = await fetch(url, {
      // HAPI reuses a search result for a while. We must see a slot that was booked a second ago.
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return { ok: true, data: await res.json() };
    if (res.status < 500 && res.status !== 429) {
      return {
        ok: false,
        error: { code: "FHIR_REJECTED", retryable: false, message: `The FHIR server refused the request (${res.status})` },
      };
    }
    return unavailable(`it answered ${res.status}`);
  } catch {
    return unavailable("no answer");
  }
}

function unavailable(reason: string): ToolResult<never> {
  return {
    ok: false,
    error: { code: "FHIR_UNAVAILABLE", retryable: true, message: `The FHIR server is unavailable: ${reason}` },
  };
}

/** In a FHIR search a comma means "or". Escaping makes a value from a note match only as plain text. */
export function escapeSearchValue(value: string): string {
  return value.replace(/[\\,$|]/g, "\\$&");
}
