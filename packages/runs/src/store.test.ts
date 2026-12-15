import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { closeRun, type Run } from "@clinicflow/agent/run";
import type { Call } from "@clinicflow/agent/step";
import {
  auditLog, changeRun, createRun, createTables, decideRun, IdTakenError, listRuns, loadRun, RunChangedError, saveRun, slotHolds,
  takeDueRuns,
} from "./store.ts";

// PGlite is Postgres running inside this process, so the real SQL is tested without Docker.
const db = new PGlite();
await createTables(db);
await createTables(db); // every start does this again, so it must be harmless
after(() => db.close());

const at = "2030-01-08T09:00:00.000Z";
const step = (event: string): Run["history"][number] => ({ at, kind: "step", event, result: "ok" });
const call = (name: string): Call => ({ at, kind: "tool_call", name, result: "ok", details: { args: { a: 1 }, ms: 5 } });
async function newRun() {
  const { id } = await createRun(db, "a note");
  return (await loadRun(db, id))!;
}
/** A run that waits for approval of a message to a doctor. */
async function waitingRun() {
  const stored = await newRun();
  const proposal = { id: 1, kind: "request_info" as const, doctorFhirId: "d1", text: "The draft" };
  return saveRun(db, stored, { ...stored.run, status: "awaiting_approval", proposals: 1, proposal });
}
const answer = (decision: Parameters<typeof decideRun>[2]["decision"], proposalId = 1) => ({
  proposalId, decision, by: "asha", at: new Date(at),
});
const due = (id: string) => db.query("UPDATE runs SET next_check_at = now() - interval '1 second' WHERE id = $1", [id]);

test("saving keeps the run and adds what happened to the audit log, in order", async () => {
  const first = await newRun();
  const run: Run = { ...first.run, step: "match_patient", tokensUsed: 7, history: [step("extract")] };
  const second = await saveRun(db, first, run, [call("extract_referral"), call("search_patient")]);
  assert.deepEqual(await loadRun(db, run.id), { run, version: 2 });
  await saveRun(db, second, { ...run, history: [...run.history, step("match_patient")] });

  const log = await auditLog(db, run.id);
  assert.deepEqual(log.map((e) => `${e.kind} ${e.name}`), [
    "received note", "tool_call extract_referral", "tool_call search_patient", "step extract", "step match_patient",
  ]);
  assert.deepEqual(log[1]!.details, { args: { a: 1 }, ms: 5 });
  assert.equal(new Date(log[1]!.at).toISOString(), at);
});

test("if two workers save the same version, the second one fails and leaves no trace", async () => {
  const stored = await newRun();
  await saveRun(db, stored, { ...stored.run, tokensUsed: 1, history: [step("extract")] });
  await assert.rejects(saveRun(db, stored, { ...stored.run, tokensUsed: 2, history: [step("propose")] }), RunChangedError);
  assert.equal((await loadRun(db, stored.run.id))!.run.tokensUsed, 1);
  assert.deepEqual((await auditLog(db, stored.run.id)).map((e) => e.name), ["note", "extract"]);
});

test("a run is never saved without its audit log", async () => {
  const stored = await newRun();
  const broken = { ...step("extract"), at: "not a time" };
  await assert.rejects(saveRun(db, stored, { ...stored.run, history: [broken] }));
  assert.equal((await loadRun(db, stored.run.id))!.version, 1);
});

test("a decision is stored with the proposal it was about, and counts once", async () => {
  const { run } = await waitingRun();
  const result = await decideRun(db, run.id, answer({ action: "approve", text: "My words" }));
  assert.deepEqual(result, { ok: true, data: { id: run.id, version: 3, status: "running" } });
  const { rows } = await db.query<any>("SELECT * FROM approvals WHERE run_id = $1", [run.id]);
  assert.deepEqual([rows[0].proposal.text, rows[0].decision.text, rows[0].decided_by], ["The draft", "My words", "asha"]);
  assert.deepEqual((await auditLog(db, run.id)).at(-1)!.name, "approve");

  const code = async (id: string, proposalId?: number) => {
    const again = await decideRun(db, id, answer({ action: "approve" }, proposalId));
    return again.ok || again.error.code;
  };
  assert.equal(await code(run.id), "PROPOSAL_CHANGED");
  assert.equal(await code(randomUUID()), "RUN_NOT_FOUND");
  assert.equal(await code((await waitingRun()).run.id, 9), "PROPOSAL_CHANGED");
});

test("the audit log and the approvals can only be added to", async () => {
  const { run } = await waitingRun();
  await decideRun(db, run.id, answer({ action: "take_over" }));
  for (const table of ["audit_events", "approvals"]) {
    for (const sql of [`UPDATE ${table} SET run_id = run_id`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
      await assert.rejects(db.query(sql), /can only be added to/, sql);
    }
  }
  await assert.rejects(db.query("DELETE FROM runs WHERE id = $1", [run.id]), /violates foreign key/);
});

test("sending the same note twice with one ID gives one run", async () => {
  const id = randomUUID();
  assert.deepEqual(await createRun(db, "a note", id), { id, version: 1 });
  const stored = (await loadRun(db, id))!;
  await saveRun(db, stored, { ...stored.run, tokensUsed: 5 });
  assert.deepEqual(await createRun(db, "a note", id), { id, version: 2 }); // the run goes on, it does not start again
  assert.equal((await auditLog(db, id)).length, 1);
  await assert.rejects(createRun(db, "another note", id), IdTakenError);
});

test("what a person wrote when closing a run is in the audit log", async () => {
  const stored = await newRun();
  await saveRun(db, stored, { ...stored.run, status: "handed_over" });
  const close = (run: Run) => closeRun(run, { note: "Called the patient", by: "asha", at: new Date(at) });
  assert.ok((await changeRun(db, stored.run.id, close)).ok);
  const last = (await auditLog(db, stored.run.id)).at(-1)!;
  assert.deepEqual([last.name, last.result, last.details], ["close", "by asha", { note: "Called the patient" }]);
  assert.equal((await changeRun(db, stored.run.id, close)).ok, false);
});

test("the list puts urgent runs first, then the ones that have waited longest", async () => {
  await db.query("UPDATE runs SET status = 'done' WHERE status = 'handed_over'");
  const add = async (name: string, urgency: string, hoursAgo: number) => {
    const stored = await newRun();
    const record = { urgency } as Run["record"];
    await saveRun(db, stored, { ...stored.run, text: name, record, status: "handed_over" });
    await db.query("UPDATE runs SET updated_at = now() - make_interval(hours => $2) WHERE id = $1", [stored.run.id, hoursAgo]);
  };
  await add("new", "routine", 1);
  await add("old", "routine", 9);
  await add("urgent", "urgent", 0);
  const names = (runs: { run: Run }[]) => runs.map(({ run }) => run.text);
  assert.deepEqual(names(await listRuns(db, ["handed_over"], { limit: 10 })), ["urgent", "old", "new"]);
  assert.deepEqual(names(await listRuns(db, ["handed_over"], { limit: 2, newestFirst: true })), ["urgent", "new"]);
});

test("only runs that are due are taken, once, and never one that waits for a person", async () => {
  await db.query("UPDATE runs SET next_check_at = NULL"); // forget the runs of the other tests
  const lost = await newRun();
  const fresh = await newRun();
  const waiting = await waitingRun();
  const forReport = await newRun();
  await saveRun(db, forReport, { ...forReport.run, status: "awaiting_report" });
  assert.deepEqual(await takeDueRuns(db), []);

  await due(lost.run.id);
  await due(forReport.run.id);
  const taken = await takeDueRuns(db);
  assert.deepEqual(new Set(taken.map((r) => r.id)), new Set([lost.run.id, forReport.run.id]));
  assert.deepEqual(await takeDueRuns(db), []);
  const { rows } = await db.query<any>("SELECT id, next_check_at FROM runs WHERE id = ANY($1)", [[waiting.run.id, fresh.run.id]]);
  assert.equal(rows.find((r) => r.id === waiting.run.id).next_check_at, null);
  assert.ok(rows.find((r) => r.id === fresh.run.id).next_check_at > new Date());
});

test("a slot is held by one run at a time, for as long as that run works on it or waits for approval", async () => {
  const holds = slotHolds(db);
  const [a, b] = [await newRun(), await newRun()];
  // Both claim at the same moment: Postgres lets only one of them have it.
  const won = await Promise.all([holds.claim(a.run.id, "slot-1"), holds.claim(b.run.id, "slot-1")]);
  assert.deepEqual(won.toSorted(), [false, true]);
  const [holder, other] = won[0] ? [a, b] : [b, a];
  assert.deepEqual([...(await holds.heldByOthers(other.run.id))], ["slot-1"]);
  assert.deepEqual([...(await holds.heldByOthers(holder.run.id))], []);

  // A run holds one slot: claiming another lets go of the first.
  assert.equal(await holds.claim(holder.run.id, "slot-2"), true);
  assert.equal(await holds.claim(other.run.id, "slot-1"), true);

  // Once the holder has moved on, its slot is free to take.
  assert.equal(await holds.claim(other.run.id, "slot-2"), false);
  await saveRun(db, holder, { ...holder.run, status: "done" });
  assert.equal(await holds.claim(other.run.id, "slot-2"), true);
});
