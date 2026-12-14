import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createFhirClient, escapeSearchValue } from "@clinicflow/tools/fhir";

/** Starts a fake FHIR server for one test and returns its address. */
async function fakeServer(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const errorOf = async (url: string, timeoutMs?: number) => {
  const result = await createFhirClient(url, timeoutMs).search("Patient", [["family", "Kumar"]]);
  assert.equal(result.ok, false);
  return result.error;
};

test("a busy, slow or missing server can be retried; a refused request can not", async (t) => {
  for (const status of [503, 500, 429]) {
    const error = await errorOf(await fakeServer(t, (_, res) => res.writeHead(status).end()));
    assert.deepEqual([error.code, error.retryable], ["FHIR_UNAVAILABLE", true], String(status));
  }
  const refused = await errorOf(await fakeServer(t, (_, res) => res.writeHead(400).end()));
  assert.deepEqual([refused.code, refused.retryable], ["FHIR_REJECTED", false]);

  const slow = await errorOf(await fakeServer(t, () => {}), 50);
  assert.deepEqual([slow.code, slow.retryable], ["FHIR_UNAVAILABLE", true]);
});

test("errors never contain the patient's name", async (t) => {
  for (const status of [400, 503]) {
    const error = await errorOf(await fakeServer(t, (_, res) => res.writeHead(status).end("Kumar")));
    assert.doesNotMatch(JSON.stringify(error), /Kumar/);
  }
});

test("reads every page only when asked to", async (t) => {
  const url = await fakeServer(t, (req, res) => {
    const second = req.url === "/page2";
    const link = second ? [] : [{ relation: "next", url: `http://${req.headers.host}/page2` }];
    res.end(JSON.stringify({ resourceType: "Bundle", entry: [{ resource: { id: second ? "b" : "a" } }], link }));
  });
  const fhir = createFhirClient(url);
  assert.deepEqual(await fhir.search("Patient", []), { ok: true, data: [{ id: "a" }] });
  assert.deepEqual(await fhir.search("Patient", [], { allPages: true }), { ok: true, data: [{ id: "a" }, { id: "b" }] });
});

test("a comma in a name is not treated as 'or'", () => {
  assert.equal(escapeSearchValue("Kumar,Desai"), "Kumar\\,Desai");
});

test("a save reports the new IDs, or a conflict when somebody else was first", async (t) => {
  const saved = { entry: [{ response: { location: "Slot/7/_history/2" } }, { response: { location: "Appointment/42/_history/1" } }] };
  const good = createFhirClient(await fakeServer(t, (_, res) => res.end(JSON.stringify(saved))));
  assert.deepEqual(await good.transaction([]), { ok: true, data: ["7", "42"] });

  for (const status of [409, 412]) {
    const busy = createFhirClient(await fakeServer(t, (_, res) => res.writeHead(status).end()));
    const result = await busy.transaction([]);
    assert.ok(!result.ok);
    assert.deepEqual([result.error.code, result.error.retryable], ["FHIR_CONFLICT", false]);
  }
});
