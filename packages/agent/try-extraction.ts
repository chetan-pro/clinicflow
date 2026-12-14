// Runs every synthetic note through the real model and compares the answer with the correct one.
// This costs money. Run it with: npm run try:extraction
import { isDeepStrictEqual } from "node:util";
import { smallModelConfig } from "@clinicflow/agent/config";
import { extractReferral } from "@clinicflow/agent/extract";
import { createModel, type ModelCall } from "@clinicflow/agent/model";
import notes from "../../data/referrals/notes.json" with { type: "json" };

const calls: ModelCall[] = [];
const config = smallModelConfig(process.env);
const model = createModel({ ...config, onCall: (call) => calls.push(call) });
console.log(`${notes.length} notes, ${config.provider}, ${config.model}\n`);

/** Lists every detail with its path, for example "patient.phone". Upper and lower case count as the same. */
function details(record: object, path = ""): [string, unknown][] {
  return Object.entries(record).flatMap(([key, value]) =>
    value !== null && typeof value === "object"
      ? details(value, `${path}${key}.`)
      : [[path + key, typeof value === "string" ? value.toLowerCase() : value] as [string, unknown]],
  );
}

let right = 0;
let total = 0;
let perfect = 0;
for (const { id, about, text, expected } of notes) {
  const result = await extractReferral(model, text);
  const got = new Map(result.ok ? details(result.data) : []);
  const wrong = details(expected).filter(([path, value]) => !isDeepStrictEqual(got.get(path), value));
  total += details(expected).length;
  right += details(expected).length - wrong.length;
  if (wrong.length === 0) perfect++;
  console.log(`${wrong.length ? "✗" : "✓"} ${id}  ${about}${result.ok ? "" : `  ${result.error.code}: ${result.error.message}`}`);
  if (result.ok) for (const [path, value] of wrong) console.log(`    ${path}: expected ${value}, got ${got.get(path)}`);
}

const sum = (pick: (call: ModelCall) => number) => calls.reduce((all, call) => all + pick(call), 0);
const median = calls.map((call) => call.ms).sort((a, b) => a - b)[Math.floor(calls.length / 2)] ?? 0;
console.log(`\nNotes fully right: ${perfect} of ${notes.length}. Details right: ${right} of ${total}.`);
console.log(`Calls: ${calls.length}, tokens in: ${sum((c) => c.inputTokens)}, out: ${sum((c) => c.outputTokens)}, middle call time: ${median} ms`);
