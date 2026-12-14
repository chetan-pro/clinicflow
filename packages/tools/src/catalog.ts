import { z } from "zod";
import catalogJson from "../../../data/catalog/tests.json" with { type: "json" };
import type { ToolResult } from "./result.ts";

const CatalogTest = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["lab", "imaging"]),
  needsPriorAuth: z.boolean(),
  homeCollection: z.boolean(),
  prep: z.string().min(1).nullable(), // null: no preparation needed
  aliases: z.array(z.string().min(1)), // other ways doctors write the same test
});
type CatalogTest = z.infer<typeof CatalogTest>;

const FILLER_WORDS = new Set(["test", "tests", "of", "the"]);

/** "MRI of the Knee" and "mri-knee" both become "mri knee". */
function normalise(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "" && !FILLER_WORDS.has(word))
    .join(" ");
}

/** Checks the catalog and indexes it. Throws if two tests share a code or a name. */
export function buildCatalog(json: unknown) {
  const byCode = new Map<string, CatalogTest>();
  const byName = new Map<string, CatalogTest>();
  for (const entry of z.array(CatalogTest).parse(json)) {
    if (byCode.has(entry.code)) throw new Error(`Test catalog: code "${entry.code}" is used twice`);
    byCode.set(entry.code, entry);
    for (const name of [entry.name, ...entry.aliases]) {
      const key = normalise(name);
      const other = byName.get(key);
      if (other && other !== entry) {
        throw new Error(`Test catalog: "${name}" belongs to both ${other.code} and ${entry.code}`);
      }
      byName.set(key, entry);
    }
  }
  return { byCode, byName };
}

// Runs once at startup, so a broken catalog stops the app instead of failing in the middle of a run.
const catalog = buildCatalog(catalogJson);

function notInCatalog(what: string): ToolResult<never> {
  return {
    ok: false,
    error: { code: "NOT_IN_CATALOG", retryable: false, message: `${what} is not in the test catalog` },
  };
}

export type TestDetails = {
  testCode: string;
  name: string;
  type: "lab" | "imaging";
  needsPriorAuth: boolean;
  homeCollection: boolean;
};

/**
 * Finds a test by its name or a listed alias. It never picks the closest name:
 * "MRI brain" looks like "MRI knee", and booking the wrong test is worse than asking the doctor.
 */
export function lookupTest(testNameAsWritten: string): ToolResult<TestDetails> {
  const found = catalog.byName.get(normalise(testNameAsWritten));
  if (!found) return notInCatalog(`"${testNameAsWritten}"`);
  const { code, name, type, needsPriorAuth, homeCollection } = found;
  return { ok: true, data: { testCode: code, name, type, needsPriorAuth, homeCollection } };
}

/** Says which kind of slot a test needs, or why it can not be booked that way. */
export function slotServiceFor(testCode: string, homeCollection: boolean): ToolResult<string> {
  const found = catalog.byCode.get(testCode);
  if (!found) return notInCatalog(`Test code "${testCode}"`);
  if (homeCollection && !found.homeCollection) {
    return {
      ok: false,
      error: { code: "NO_HOME_COLLECTION", retryable: false, message: `${found.name} can not be done at home` },
    };
  }
  if (homeCollection) return { ok: true, data: "home-collection" };
  return { ok: true, data: found.type === "lab" ? "lab" : found.code }; // each scan has its own machine
}

/** Returns the preparation text exactly as the catalog has it, or null if the test needs none. */
export function getPrepInstructions(testCode: string): ToolResult<{ text: string | null }> {
  const found = catalog.byCode.get(testCode);
  if (!found) return notInCatalog(`Test code "${testCode}"`);
  return { ok: true, data: { text: found.prep } };
}
