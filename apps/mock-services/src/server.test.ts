import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { checkEligibility, checkPriorAuth, getPriorAuthStatus } from "@clinicflow/tools/payer";
import { buildServer } from "./server.ts";

// Runs the real tools against the real mock server, so both must agree on every field.

async function startPayer(t: TestContext) {
  const app = buildServer();
  t.after(() => app.close());
  return { baseUrl: await app.listen({ port: 0, host: "127.0.0.1" }) };
}

const errorCode = (result: { ok: boolean; error?: { code: string; retryable: boolean } }) => [
  result.error?.code,
  result.error?.retryable,
];

test("eligibility follows the member ID", async (t) => {
  const payer = await startPayer(t);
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
  const payer = await startPayer(t);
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
  const payer = await startPayer(t);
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
