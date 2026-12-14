import { z } from "zod";
import { httpError, requestJson } from "./http.ts";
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
        // HAPI reuses a search result for a while. We must see a slot that was booked a second ago.
        const page = await requestJson(url, timeoutMs, { headers: { "Cache-Control": "no-cache" } });
        if (!page.ok) return httpError("FHIR", page.status);
        const bundle = Bundle.parse(page.data);
        resources.push(...bundle.entry.map((e) => e.resource));
        url = allPages ? bundle.link.find((l) => l.relation === "next")?.url : undefined;
      }
      return { ok: true, data: resources };
    },
  };
}

/** In a FHIR search a comma means "or". Escaping makes a value from a note match only as plain text. */
export function escapeSearchValue(value: string): string {
  return value.replace(/[\\,$|]/g, "\\$&");
}
