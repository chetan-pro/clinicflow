import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { FhirReader } from "@clinicflow/tools/fhir";
import { draftReportMessage, sendResultToOrderer } from "@clinicflow/tools/reports";

const report = {
  resourceType: "DiagnosticReport", id: "r1", status: "final", conclusion: "SECRET RESULT",
  subject: { reference: "Patient/p1" }, basedOn: [{ reference: "ServiceRequest/o1" }],
};
const order = {
  resourceType: "ServiceRequest", id: "o1", code: { text: "MRI of the left knee" },
  subject: { reference: "Patient/p1" }, requester: { reference: "Practitioner/d1" },
};
const patient = { resourceType: "Patient", id: "p1", name: [{ given: ["Harpreet"], family: "Singh" }] };
const doctor = {
  resourceType: "Practitioner", id: "d1", name: [{ given: ["Sameer"], family: "Mehta" }],
  telecom: [{ system: "email", value: "mehta@cityclinic.example" }],
};

/** Answers the report search with these records, and any contact search with the doctor. */
const fhirWith = (records: unknown[]): FhirReader => ({
  search: async (type) => ({ ok: true, data: type === "Practitioner" ? [doctor] : records }),
});
const draft = async (records: unknown[]) => {
  const result = await draftReportMessage(fhirWith(records), "r1");
  return result.ok ? result.data : result.error.code;
};

test("a finished report is addressed to the doctor who ordered it, without the result", async () => {
  for (const status of ["final", "amended", "corrected"]) {
    const message = await draft([{ ...report, status }, order, patient, doctor]);
    assert.ok(typeof message === "object", status);
    assert.equal(message.recipientFhirId, "d1");
    assert.match(message.text, /Dear Dr\. Sameer Mehta.*Harpreet Singh.*MRI of the left knee/s);
    assert.doesNotMatch(message.text, /SECRET/);
  }
});

test("a report that is unfinished, misfiled or unknown is not sent", async () => {
  const others = [order, patient, doctor];
  assert.equal(await draft([{ ...report, status: "preliminary" }, ...others]), "REPORT_NOT_FINAL");
  assert.equal(await draft([{ ...report, subject: { reference: "Patient/p2" } }, ...others]), "REPORT_MISMATCH");
  assert.equal(await draft([{ ...report, subject: undefined }, ...others]), "REPORT_MISMATCH");
  assert.equal(await draft([report, patient, doctor]), "REPORT_MISMATCH");
  assert.equal(await draft([report, order, { ...order, id: "o2" }, patient, doctor]), "REPORT_MISMATCH");
  assert.equal(await draft([report, order, patient]), "RECIPIENT_NOT_ON_RECORD");
  assert.equal(await draft([]), "REPORT_NOT_FOUND");
});

test("sends the approved text, but only if the report can still be sent", async (t) => {
  const received: { to: string; text: string }[] = [];
  const server = createServer(async (req, res) => {
    received.push(JSON.parse((await req.toArray()).join("")));
    res.end(JSON.stringify({ messageId: "1" }));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const messaging = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const approved = { diagnosticReportId: "r1", text: "Edited by the coordinator", idempotencyKey: "k" };

  const withdrawn = fhirWith([{ ...report, status: "entered-in-error" }, order, patient, doctor]);
  assert.equal((await sendResultToOrderer(withdrawn, messaging, approved)).ok, false);
  assert.equal(received.length, 0);

  assert.ok((await sendResultToOrderer(fhirWith([report, order, patient, doctor]), messaging, approved)).ok);
  assert.deepEqual(received.map(({ to, text }) => [to, text]), [["mehta@cityclinic.example", approved.text]]);
});
