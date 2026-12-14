import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { FhirReader } from "@clinicflow/tools/fhir";
import { requestMissingInfo, sendMessage } from "@clinicflow/tools/messages";
import { checkEligibility, checkPriorAuth, getPriorAuthStatus } from "@clinicflow/tools/payer";
import { createOutbox, listMessages } from "./outbox.ts";
import { buildServer } from "./server.ts";

// Runs the real tools against the real mock server, so both must agree on every field.

// PGlite is Postgres running inside this process, so the real SQL is tested without Docker.
const db = new PGlite();
await createOutbox(db);
after(() => db.close()); // left open, it keeps the test process alive for 10 more seconds

async function startMock(t: TestContext) {
  const app = buildServer(db);
  t.after(() => app.close());
  return { baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) };
}

const errorCode = (result: { ok: boolean; error?: { code: string; retryable: boolean } }) => [
  result.error?.code,
  result.error?.retryable,
];

test("eligibility follows the member ID", async (t) => {
  const payer = await startMock(t);
  const check = (memberId: string) => checkEligibility(payer, { memberId, serviceType: "cardiology" });

  assert.deepEqual(await check("CF100001"), { ok: true, data: { eligible: true } });
  assert.deepEqual(await check("CF100010"), {
    ok: true,
    data: { eligible: false, reason: "The plan does not cover this service" },
  });
  assert.deepEqual(errorCode(await check("CF100019")), ["PAYER_UNAVAILABLE", true]);
  assert.deepEqual(errorCode(await check("ABC")), ["MEMBER_NOT_FOUND", false]);
  assert.deepEqual(errorCode(await check(" ")), ["PAYER_REJECTED", false]);
});

test("prior approval: not needed, approved, denied, or pending and then approved", async (t) => {
  const payer = await startMock(t);
  const request = async (memberId: string, testCode: string) => {
    const result = await checkPriorAuth(payer, { memberId, testCode, idempotencyKey: "run-1" });
    assert.ok(result.ok);
    return result.data;
  };
  const statusOf = async (memberId: string) => {
    const answer = await request(memberId, "MRI-KNEE");
    assert.ok(answer.required);
    return { first: answer.status, later: await getPriorAuthStatus(payer, answer.authId) };
  };

  assert.deepEqual(await request("CF100001", "LIPID"), { required: false });
  assert.deepEqual(await statusOf("CF100001"), { first: "approved", later: { ok: true, data: { status: "approved" } } });
  assert.deepEqual(await statusOf("CF100028"), { first: "denied", later: { ok: true, data: { status: "denied" } } });
  assert.deepEqual(await statusOf("CF100015"), { first: "pending", later: { ok: true, data: { status: "approved" } } });
  assert.deepEqual(errorCode(await getPriorAuthStatus(payer, "PA-unknown")), ["PRIOR_AUTH_NOT_FOUND", false]);
});

test("sending the same prior approval request twice makes one request", async (t) => {
  const payer = await startMock(t);
  const authId = async (idempotencyKey: string) => {
    const result = await checkPriorAuth(payer, { memberId: "CF100001", testCode: "CT-HEAD", idempotencyKey });
    assert.ok(result.ok && result.data.required);
    return result.data.authId;
  };
  assert.equal(await authId("run-1"), await authId("run-1"));
  assert.notEqual(await authId("run-1"), await authId("run-2"));
});

test("an insurer that never answers is given up on and can be retried", async (t) => {
  const silent = createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((resolve) => silent.once("listening", resolve));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const payer = { baseUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`, timeoutMs: 50 };
  const result = await checkEligibility(payer, { memberId: "CF100001", serviceType: "cardiology" });
  assert.deepEqual(errorCode(result), ["PAYER_UNAVAILABLE", true]);
});

const fhirWith = (...telecom: { system: string; value: string }[]): FhirReader => ({
  search: async () => ({ ok: true, data: [{ id: "someone", telecom }] }),
});
const phone = { system: "phone", value: "+91 00000 00001" };
const email = { system: "email", value: "mehta@cityclinic.example" };

test("a message goes to the contact on record: phone for a patient, email for a doctor", async (t) => {
  const mock = await startMock(t);
  const message = { recipientFhirId: "someone", text: "Hello" };
  assert.ok((await sendMessage(fhirWith(email, phone), mock, { ...message, idempotencyKey: "to-patient" })).ok);
  assert.ok((await requestMissingInfo(fhirWith(phone, email), mock, { ...message, idempotencyKey: "to-doctor" })).ok);
  assert.equal((await listMessages(db, phone.value)).length, 1);
  assert.equal((await listMessages(db, email.value)).length, 1);
});

test("nothing is sent when the person or their contact is not on record", async (t) => {
  const mock = await startMock(t);
  const unknown: FhirReader = { search: async () => ({ ok: true, data: [] }) };
  const message = { recipientFhirId: "someone", text: "Must not be sent", idempotencyKey: "no-contact" };
  for (const fhir of [unknown, fhirWith(), fhirWith(email)]) {
    assert.deepEqual(errorCode(await sendMessage(fhir, mock, message)), ["RECIPIENT_NOT_ON_RECORD", false]);
  }
  const { rows } = await db.query("SELECT 1 FROM mock.outbox WHERE idempotency_key = 'no-contact'");
  assert.equal(rows.length, 0);
});

test("a repeated message is sent once, and a key can not be reused for another message", async (t) => {
  const mock = await startMock(t);
  const fhir = fhirWith({ system: "phone", value: "+91 00000 00099" });
  const send = (text: string) => sendMessage(fhir, mock, { recipientFhirId: "someone", text, idempotencyKey: "booking-1" });

  const first = await send("Your visit is at 9:00");
  assert.ok(first.ok);
  assert.deepEqual(await send("Your visit is at 9:00"), first);
  assert.deepEqual(errorCode(await send("Your visit is at 10:00")), ["MESSAGING_REJECTED", false]);

  const texts = (await listMessages(db, "+91 00000 00099")).map((m) => m.text);
  assert.deepEqual(texts, ["Your visit is at 9:00"]);
});
