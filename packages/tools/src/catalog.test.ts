import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog, getPrepInstructions, lookupTest } from "@clinicflow/tools/catalog";

const codeFor = (name: string) => {
  const result = lookupTest(name);
  return result.ok ? result.data.testCode : result.error.code;
};

test("finds a test however the doctor writes it", () => {
  const names = {
    "Lipid profile": "LIPID",
    "  LIPID PROFILE TEST ": "LIPID",
    "Thyroid (TSH)": "TSH",
    "kidney function tests": "KFT",
    "x-ray chest": "XRAY-CHEST",
    "MRI of the left knee": "MRI-KNEE",
  };
  for (const [name, code] of Object.entries(names)) assert.equal(codeFor(name), code, name);
});

test("says not found instead of picking a similar test", () => {
  const names = ["MRI brain", "CT chest", "random blood sugar", "thyroid profile", "urine culture", "MRI", "test", ""];
  for (const name of names) assert.equal(codeFor(name), "NOT_IN_CATALOG", name);
});

test("returns the details the next steps need", () => {
  assert.deepEqual(lookupTest("knee MRI"), {
    ok: true,
    data: { testCode: "MRI-KNEE", name: "MRI knee", type: "imaging", needsPriorAuth: true, homeCollection: false },
  });
});

test("preparation text: exact, none needed, and unknown code are three different answers", () => {
  assert.deepEqual(getPrepInstructions("LIPID"), { ok: true, data: { text: "Fast 10 to 12 hours; water is fine" } });
  assert.deepEqual(getPrepInstructions("CBC"), { ok: true, data: { text: null } });
  assert.deepEqual(getPrepInstructions("MRI-BRAIN"), {
    ok: false,
    error: { code: "NOT_IN_CATALOG", retryable: false, message: 'Test code "MRI-BRAIN" is not in the test catalog' },
  });
});

test("a broken catalog is refused", () => {
  const cbc = { code: "CBC", name: "CBC", type: "lab", needsPriorAuth: false, homeCollection: true, prep: null, aliases: [] };
  assert.throws(() => buildCatalog([cbc, { ...cbc, name: "Other" }]), /code "CBC" is used twice/);
  assert.throws(() => buildCatalog([cbc, { ...cbc, code: "FBC", name: "Full", aliases: ["cbc test"] }]), /belongs to both CBC and FBC/);
  assert.throws(() => buildCatalog([{ ...cbc, prep: "" }]));
});
