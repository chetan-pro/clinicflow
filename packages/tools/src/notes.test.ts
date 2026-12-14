import assert from "node:assert/strict";
import { test } from "node:test";
import clinic from "../../../data/fhir/clinic.json" with { type: "json" };
import notes from "../../../data/referrals/notes.json" with { type: "json" };
import { IntakeRecord } from "@clinicflow/tools/intake";

// These checks are about our own data: a wrong "expected" answer would later blame the model for our mistake.

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ");

test("every note has its own ID and an expected answer that fits the schema", () => {
  assert.equal(new Set(notes.map((n) => n.id)).size, notes.length);
  for (const note of notes) assert.deepEqual(IntakeRecord.parse(note.expected), note.expected, note.id);
});

test("every expected detail is really written in its note", () => {
  for (const { id, text, expected } of notes) {
    const record = IntakeRecord.parse(expected);
    const { birthDate, ...patient } = record.patient;
    const doctor = record.kind === "test_order" ? record.orderingDoctor : record.referringDoctor;
    const own = record.kind === "test_order" ? [record.testNameAsWritten] : [record.reason, record.preferredLocation];
    for (const value of [...Object.values(patient), ...Object.values(doctor), ...own, record.timeWish]) {
      if (value !== null) assert.ok(squash(text).includes(squash(value)), `${id}: "${value}" is not in the note`);
    }
    if (birthDate !== null) {
      const [year, , day] = birthDate.split("-") as [string, string, string];
      assert.ok(text.includes(year.slice(2)) && text.includes(String(Number(day))), `${id}: birth date`);
    }
  }
});

test("notes about people on record use their real birth date", () => {
  for (const { id, expected } of notes) {
    const { familyName, birthDate } = expected.patient;
    const onRecord = clinic.patients.filter((p) => p.family === familyName).map((p) => p.birthDate);
    if (birthDate !== null && onRecord.length > 0) assert.ok(onRecord.includes(birthDate), id);
  }
});
