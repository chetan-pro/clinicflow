import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Proposal, Run } from "@clinicflow/agent/run";
import { createRun, createTables, loadRun, type RunRef, saveRun } from "@clinicflow/runs/store";
import { buildServer } from "./server.ts";

const db = new PGlite();
await createTables(db);
const queued: RunRef[] = [];
let queueIsDown = false;
const queue = {
  async add(run: RunRef) {
    if (queueIsDown) throw new Error("Redis is down");
    queued.push(run);
  },
};
const app = buildServer({ db, queue, coordinator: "Asha" });
after(() => db.close());

const slot = (slotId: string) => ({
  slotId, start: "2030-01-09T10:00:00+05:30", place: "Baner Clinic", practitioner: "Asha Rao", atHome: false,
});
const booking: Proposal = {
  id: 1, kind: "booking", patient: { fhirId: "p1", name: "Asha Bhosle" }, slot: slot("s1"), otherSlots: [slot("s2")],
  message: "Hello Asha,\n\nsee you there.", remarks: [],
};
async function run(change: Partial<Run>, text = "a note") {
  const { id } = await createRun(db, text);
  const stored = (await loadRun(db, id))!;
  await saveRun(db, stored, { ...stored.run, ...change });
  return id;
}
const waiting = (proposal: Proposal = booking) => run({ status: "awaiting_approval", proposals: 1, proposal });
const get = (url: string, headers = {}) => app.inject({ url, headers: { host: "localhost:3000", ...headers } });
const post = (url: string, form: Record<string, string>, headers = {}) =>
  app.inject({
    method: "POST", url, payload: new URLSearchParams(form).toString(),
    headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/x-www-form-urlencoded", ...headers },
  });
const send = (body: object) =>
  app.inject({ method: "POST", url: "/api/runs", payload: body, headers: { host: "localhost:3000" } });
const stateOf = async (id: string) => (await loadRun(db, id))!.run;

test("a note sent twice with the same ID is one run, and is queued", async () => {
  const id = randomUUID();
  queued.length = 0;
  assert.equal((await send({ id: id.toUpperCase(), text: "Dear colleague" })).statusCode, 202);
  assert.equal((await send({ id, text: "Dear colleague" })).statusCode, 202);
  assert.deepEqual(queued, [{ id, version: 1 }, { id, version: 1 }]); // the queue drops the second one
  assert.equal((await send({ id, text: "Another note" })).statusCode, 409);
  assert.equal((await send({ id, text: " " })).statusCode, 400);
  assert.equal((await send({ text: "No ID" })).statusCode, 400);
  const answer = await get(`/api/runs/${id}`);
  assert.deepEqual(answer.json(), { id, status: "running", outcome: null, booking: null });
  for (const url of [`/api/runs/${randomUUID()}`, "/api/runs/1", "/runs/1"]) assert.equal((await get(url)).statusCode, 404, url);
});

test("a note is kept when the queue is down", async () => {
  queueIsDown = true;
  const id = randomUUID();
  const answer = await send({ id, text: "Dear colleague" });
  queueIsDown = false;
  assert.equal(answer.statusCode, 202);
  assert.equal((await stateOf(id)).status, "running");
});

test("approving keeps the drafted message, and an edit is used exactly", async () => {
  const { message } = booking as Extract<Proposal, { kind: "booking" }>;
  const approve = async (text: string) => {
    const id = await waiting();
    const answer = await post(`/runs/${id}/decision`, { proposalId: "1", action: "approve", text });
    assert.deepEqual([answer.statusCode, answer.headers.location], [303, `/runs/${id}`]);
    assert.equal(queued.at(-1)!.id, id);
    const { rows } = await db.query<any>("SELECT decision, decided_by FROM approvals WHERE run_id = $1", [id]);
    assert.equal(rows[0].decided_by, "Asha");
    return [rows[0].decision, ((await stateOf(id)).approved as any).message];
  };
  // Browsers send \r\n for a line break. That alone is not an edit.
  assert.deepEqual(await approve(message.replaceAll("\n", "\r\n")), [{ action: "approve" }, message]);
  assert.deepEqual(await approve("New\r\nwords"), [{ action: "approve", text: "New\nwords" }, "New\nwords"]);
});

test("every other decision reaches the run", async () => {
  const decide = async (form: Record<string, string>, proposal?: Proposal) => {
    const id = await waiting(proposal);
    await db.query("UPDATE runs SET state = jsonb_set(state, '{record}', $2) WHERE id = $1", [
      id, JSON.stringify({ kind: "specialist_referral", patient: { givenName: "Asha", familyName: "Bhosle" } }),
    ]);
    assert.equal((await post(`/runs/${id}/decision`, { proposalId: "1", ...form })).statusCode, 303, JSON.stringify(form));
    return stateOf(id);
  };
  const pick: Proposal = {
    id: 1, kind: "pick_patient",
    candidates: [{ fhirId: "p7", name: "A. Bhosle", birthDate: null, insuranceMemberId: null, matchScore: 0.7 }],
  };
  assert.equal((await decide({ action: "change_slot", slotId: "s2" })).slots[0]!.slotId, "s2");
  assert.equal((await decide({ action: "pick_patient", fhirId: "p7" }, pick)).patient!.fhirId, "p7");
  assert.equal((await decide({ action: "new_patient" }, pick)).patient!.fhirId, null);
  assert.equal((await decide({ action: "reject", reason: "Wrong clinic" })).outcome!.message, "Wrong clinic");
  assert.equal((await decide({ action: "take_over" })).status, "handed_over");
});

test("a decision on an old page changes nothing, and the page says so", async () => {
  const id = await waiting();
  const reject = () => post(`/runs/${id}/decision`, { proposalId: "1", action: "reject", reason: "No" });
  assert.equal((await reject()).statusCode, 303);
  const again = await reject();
  assert.equal(again.statusCode, 409);
  assert.match(again.body, /no longer waiting for a decision. Nothing was changed/);

  const other = await waiting();
  for (const form of [{ action: "approve" }, { proposalId: "1", action: "book_now" }, { proposalId: "1", action: "pick_patient" }]) {
    assert.equal((await post(`/runs/${other}/decision`, form as Record<string, string>)).statusCode, 400);
  }
  assert.equal((await post(`/runs/${other}/decision`, { proposalId: "2", action: "approve" })).statusCode, 409);
  assert.equal((await stateOf(other)).status, "awaiting_approval");
});

test("a reply starts the run again, and closing takes it off the list", async () => {
  const asked = await run({ status: "awaiting_info" });
  assert.equal((await post(`/runs/${asked}/reply`, { text: " " })).statusCode, 409);
  assert.equal((await post(`/runs/${asked}/reply`, { text: "Born 1 May 1990" })).statusCode, 303);
  const { status, step, replies } = await stateOf(asked);
  assert.deepEqual([status, step, replies], ["running", "extract", ["Born 1 May 1990"]]);
  assert.equal(queued.at(-1)!.id, asked);

  const urgent = await run({ status: "handed_over" }, "urgent note");
  assert.equal((await post(`/runs/${urgent}/close`, { note: "" })).statusCode, 409);
  assert.equal((await post(`/runs/${urgent}/close`, { note: "Sent to the hospital" })).statusCode, 303);
  assert.equal((await stateOf(urgent)).status, "closed");
  assert.notEqual(queued.at(-1)!.id, urgent); // nothing is left to do
});

test("only ClinicFlow's own pages can act: another website can't approve anything", async () => {
  const id = await waiting();
  const form = { proposalId: "1", action: "approve" };
  for (const headers of [
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: "http://localhost:9999" },
    { host: "evil.example:3000", origin: "http://evil.example:3000" }, // a name that points at this computer
  ]) {
    assert.equal((await post(`/runs/${id}/decision`, form, headers)).statusCode, 403, JSON.stringify(headers));
  }
  assert.equal((await get(`/runs/${id}`, { host: "evil.example" })).statusCode, 403);
  assert.equal((await stateOf(id)).status, "awaiting_approval");
});

test("a note can't put code into the page", async () => {
  const attack = `"><script>alert(1)</script><img src=x onerror='x'>`;
  const id = await run({ status: "awaiting_approval", proposals: 1, proposal: { ...booking, message: `</textarea>${attack}`, remarks: [attack] } as Proposal }, attack);
  for (const url of [`/runs/${id}`, "/"]) {
    const { body, headers } = await get(url);
    assert.ok(!body.includes("<script") && !body.includes("<img"), url);
    assert.match(String(headers["content-security-policy"]), /default-src 'none'/);
  }
  assert.equal((await get(`/runs/${id}`)).body.match(/<\/textarea>/g)!.length, 1);
});

test("if the database fails, the page says so and hides the details", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken = buildServer({ db: { ...db, query: async () => { throw new Error("secret detail"); } } as any, queue, coordinator: "Asha" });
  const answer = await broken.inject({ url: "/", headers: { host: "localhost:3000" } });
  assert.equal(answer.statusCode, 500);
  assert.ok(!answer.body.includes("secret detail"));
});

test("the dashboard shows the numbers of the window asked for, and refuses a window it can't show", async () => {
  await run({ status: "done", outcome: { code: "BOOKED", message: "Booked" } });
  const page = await get("/dashboard?days=1");
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<h1>Dashboard<\/h1>/);
  assert.match(page.body, /Task success/);
  assert.match(page.body, /No alerts\./);
  assert.equal((await get("/dashboard?days=400")).statusCode, 400);
});
