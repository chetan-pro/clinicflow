import { createHash } from "node:crypto";

// Fields that hold personal or clinical data. Their values never leave this computer.
const PERSONAL = new Set([
  "text", "message", "replies", "reply", "note",
  "name", "givenName", "familyName", "patientName", "patientGivenName", "patient",
  "birthDate", "phone", "to", "email", "address",
  "insuranceMemberId", "memberId",
  "reason", "testNameAsWritten", "timeWish", "preferredLocation", "prepText",
]);

// Record IDs can carry a name (the synthetic clinic uses "rahul-verma"). They are replaced by a short stable code,
// so the spans of one patient still belong together, but the ID itself is not sent.
const IDS = /(fhirid|patientid|recipientid)$/i;

// A last net for personal data inside free text that has no field name of its own.
const PATTERNS: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]"],
  [/(?:\+\d{1,3}[\s-]?)?\b\d{5}[\s-]?\d{5}\b/g, "[phone]"], // Indian mobile numbers, with or without +91
  [/\bCF\d{6}\b/g, "[member-id]"],
];

/** A copy of the value with personal data masked. Field names decide first; patterns catch the rest. */
export function mask(value: unknown, key = ""): unknown {
  if (value === null || value === undefined) return value;
  if (PERSONAL.has(key)) return "[masked]";
  if (IDS.test(key) && typeof value === "string") return `id-${createHash("sha256").update(value).digest("hex").slice(0, 10)}`;
  if (typeof value === "string") return PATTERNS.reduce((text, [pattern, label]) => text.replace(pattern, label), value);
  if (Array.isArray(value)) return value.map((item) => mask(item, key));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)]));
  return value;
}

/**
 * Masks span attributes. A value that is JSON (such as a tool's arguments) is read, masked field by field and
 * written back, so a name inside it is caught by its field name, not only by a pattern.
 */
export function maskAttributes<T extends Record<string, unknown>>(attributes: T): T {
  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => {
      if (typeof value === "string" && /^[[{]/.test(value)) {
        try {
          return [key, JSON.stringify(mask(JSON.parse(value)))];
        } catch {
          // not JSON after all; the patterns below still apply
        }
      }
      // Attribute names are ours ("gen_ai.request.model"), so only the patterns apply to plain values.
      return [key, mask(value)];
    }),
  ) as T;
}
