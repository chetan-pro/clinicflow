import assert from "node:assert/strict";
import { test } from "node:test";
import { mask, maskAttributes } from "./mask.ts";

test("personal fields are masked by name, at any depth, and record IDs become stable codes", () => {
  const masked = mask({
    patient: { givenName: "Asha" },
    args: { name: "Asha Bhosle", birthDate: "1991-01-01", patientFhirId: "asha-bhosle", slotId: "s1", replies: ["born 1991"] },
  }) as any;
  assert.deepEqual(masked.patient, "[masked]");
  assert.equal(masked.args.name, "[masked]");
  assert.equal(masked.args.birthDate, "[masked]");
  assert.equal(masked.args.replies, "[masked]"); // the whole list, by its field name
  assert.equal(masked.args.slotId, "s1");
  assert.match(masked.args.patientFhirId, /^id-[0-9a-f]{10}$/);
  assert.equal(masked.args.patientFhirId, (mask({ patientFhirId: "asha-bhosle" }) as any).patientFhirId);
});

test("phone numbers, emails and member IDs are caught in text without a field name", () => {
  assert.equal(
    mask("Call +91 00000 00042 or 0000000043, mail a@clinic.example, member CF100001, slot 2030-01-10"),
    "Call [phone] or [phone], mail [email], member [member-id], slot 2030-01-10",
  );
});

test("JSON attribute values are masked field by field; other values only by the patterns", () => {
  const masked = maskAttributes({
    "gen_ai.tool.call.arguments": JSON.stringify({ text: "Hello Asha", recipientFhirId: "asha", slotId: "s1" }),
    "gen_ai.request.model": "claude-haiku-5-5",
    "clinicflow.note": "phone +91 00000 00042",
    "gen_ai.usage.input_tokens": 10,
  });
  const args = JSON.parse(masked["gen_ai.tool.call.arguments"] as string);
  assert.equal(args.text, "[masked]");
  assert.match(args.recipientFhirId, /^id-/);
  assert.equal(args.slotId, "s1");
  assert.equal(masked["gen_ai.request.model"], "claude-haiku-5-5");
  assert.equal(masked["clinicflow.note"], "phone [phone]");
  assert.equal(masked["gen_ai.usage.input_tokens"], 10);
});
