// npm run evals:gate -- <result.json> [more results] [--markdown gate.md]   checks results against the baseline
// npm run evals:baseline -- <result.json>                                   makes a result the baseline of its provider
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { type Baseline, gate, markdown, promote, type ResultFile } from "./gate.ts";

const BASELINE = new URL("../baseline.json", import.meta.url);
const { values: args, positionals } = parseArgs({ allowPositionals: true, options: { markdown: { type: "string" } } });
const [command, ...files] = positionals;
if ((command !== "check" && command !== "promote") || files.length === 0) {
  throw new Error("Use: gate-cli.ts check <result.json>... [--markdown file], or gate-cli.ts promote <result.json>");
}
const read = async <T>(file: string | URL): Promise<T> => JSON.parse(await readFile(file, "utf8"));
const baseline: Baseline = existsSync(BASELINE) ? await read(BASELINE) : {};
const results = await Promise.all(files.map((f) => read<ResultFile>(f)));

if (command === "promote") {
  const updated = promote(results[0]!, baseline);
  await writeFile(BASELINE, `${JSON.stringify(updated, null, 2)}\n`);
  console.log(`packages/evals/baseline.json now holds ${results[0]!.provider} from commit ${results[0]!.sha}`);
} else {
  const reports = results.map((r) => gate(r, baseline));
  const table = markdown(reports);
  console.log(table);
  if (args.markdown) await writeFile(args.markdown, table);
  if (!reports.every((r) => r.pass)) process.exitCode = 1;
}
