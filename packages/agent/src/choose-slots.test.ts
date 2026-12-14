import assert from "node:assert/strict";
import { test } from "node:test";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import type { Model } from "@clinicflow/agent/model";
import { startRun } from "@clinicflow/agent/run";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import { booking, clinic, says } from "./clinic.fixture.ts";

// The clinic is at 8 January 2030, a Tuesday. Its free slots are at 9:00 on the 10th (s1), 11th (s2) and 12th (s3).

const note = (change: object = {}): IntakeRecord => ({
  kind: "specialist_referral",
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null },
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology", reason: "Palpitations", urgency: "routine", preferredLocation: null, timeWish: "Saturdays only",
  ...change,
});
const search = (change: object = {}) => ({
  from: "2030-01-12", to: "2030-01-12", earliestStart: null, latestStart: null, atPlaceAskedFor: false, ...change,
});

/** A large model that follows a script: each entry is a search to make, or the slots to answer with. */
function scripted(...script: (object | string[])[]) {
  const asked: { instructions: string; input: string; lastResult: string | undefined }[] = [];
  const model: Model = {
    async answer({ instructions, input }, earlier = []) {
      asked.push({ instructions, input, lastResult: earlier.at(-1)?.results[0]!.content });
      const now = script.shift()!;
      const reply = says(Array.isArray(now) ? { slotIds: now } : null);
      if (!Array.isArray(now)) reply.data.toolCalls = [{ id: "t", name: "find_free_times", input: now }];
      return reply;
    },
  };
  return { model, asked };
}

async function run(record: IntakeRecord, ...script: (object | string[])[]) {
  const world = clinic(record);
  const large = scripted(...script);
  const engine: Engine = {
    ...world.engine,
    connectModel: (size, onCall) => (size === "large" ? large.model : world.engine.connectModel(size, onCall)),
  };
  return { ...world, asked: large.asked, run: await continueRun(startRun("r1", "the whole note, with a phone number"), engine) };
}

test("a wish in the note decides the slot, and the coordinator sees why", async () => {
  const { run: waiting, asked, slotSearches, appointments } = await run(note(), search(), ["s3"]);
  assert.equal(booking(waiting).slot.slotId, "s3");
  assert.deepEqual(booking(waiting).remarks, ['Chosen for what the note says: "Saturdays only"']);
  assert.equal(appointments.length, 0);
  assert.match(slotSearches[0]!.start!, /^le2030-01-12/);
  assert.match(asked[1]!.lastResult!, /"slotId":"s3","date":"Saturday 12 January 2030","time":"9:00 AM"/);
});

test("the model with the tool sees only the wish and the place, never the note or the patient", async () => {
  const { asked } = await run(note({ preferredLocation: "Baner" }), search(), ["s3"]);
  const seen = JSON.parse(asked[0]!.input);
  assert.deepEqual([seen.wish, seen.placeAskedFor, seen.today], ["Saturdays only", "Baner", "2030-01-08"]);
  assert.deepEqual(seen.dates.slice(0, 2), ["2030-01-08 Tuesday", "2030-01-09 Wednesday"]);
  assert.doesNotMatch(asked[0]!.input + asked[0]!.instructions, /Asha|Bhosle|phone number|Palpitations/);
});

test("without a wish the large model is not asked at all", async () => {
  const { run: waiting, asked } = await run(note({ timeWish: null }));
  assert.deepEqual([booking(waiting).slot.slotId, asked.length], ["s1", 0]);
});

test("a slot the model made up is refused, and it is told why", async () => {
  const { run: waiting, asked } = await run(note(), ["s3"], search(), ["s3"]);
  assert.equal(booking(waiting).slot.slotId, "s3");
  assert.match(asked[1]!.instructions, /did not come from a search/);

  const twice = await run(note(), ["invented"], ["invented"]);
  assert.deepEqual([twice.run.status, twice.run.outcome?.code], ["handed_over", "SCHEMA_INVALID"]);
});

test("dates outside the calendar are not searched", async () => {
  for (const dates of [{ from: "2030-01-07" }, { to: "2031-01-01" }, { from: "2030-01-13" }]) {
    const { asked, slotSearches } = await run(note(), search(dates), []);
    assert.match(asked[1]!.lastResult!, /Search between 2030-01-08 and 2030-02-04/);
    assert.equal(slotSearches.length, 1, "only the normal search that follows");
  }
});

test("if nothing fits, the earliest slot is offered and the coordinator is told", async () => {
  const { run: waiting } = await run(note({ timeWish: "evenings" }), search({ earliestStart: "18:00" }), []);
  assert.equal(booking(waiting).slot.slotId, "s1");
  assert.deepEqual(booking(waiting).remarks, ['No free time was found that fits what the note says: "evenings"']);
});

test("the coordinator is told when the wish moves the visit late, or away from the place asked for", async () => {
  const { run: waiting, slots } = await run(
    note({ urgency: "soon", preferredLocation: "Kothrud" }),
    search({ atPlaceAskedFor: true }), search(), ["s3"],
  );
  assert.equal(slots.length, 3);
  assert.deepEqual(booking(waiting).remarks.slice(1), ["The note asks for Kothrud, but this one is elsewhere"]);

  const world = clinic(note({ urgency: "soon" }));
  world.slots[2]!.start = "2030-01-19T09:00:00+05:30";
  const { model } = scripted(search({ from: "2030-01-19", to: "2030-01-19" }), ["s3"]);
  const engine: Engine = { ...world.engine, connectModel: (size, f) => (size === "large" ? model : world.engine.connectModel(size, f)) };
  const late = await continueRun(startRun("r1", "note"), engine);
  assert.match(booking(late).remarks[1]!, /later than the 7 days/);
});
