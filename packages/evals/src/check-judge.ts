// Checks the message judge against 20 messages labelled by hand, before its scores are trusted.
// It costs money: npm run judge:check   (the judge is the provider that PROVIDER in .env is not)
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createModel } from "@clinicflow/agent/model";
import { z } from "zod";
import { judgeConfig, judgeMessage, passes } from "./judge.ts";

const NEEDED = 18; // of 20: below this, the judge's scores are not used

export const Labels = z.array(
  z.strictObject({
    id: z.string(),
    facts: z.strictObject({
      patient: z.string(), visit: z.string(), date: z.string(), time: z.string(), place: z.string(),
      with: z.string().nullable(), preparation: z.string().nullable(),
    }),
    message: z.string(),
    human: z.strictObject({ pass: z.boolean(), why: z.string() }),
  }),
);

if (import.meta.main) {
  const { values: args } = parseArgs({ options: { provider: { type: "string" } } });
  const agent = args.provider ?? process.env.PROVIDER;
  if (agent !== "openai" && agent !== "anthropic") throw new Error('Set PROVIDER, or pass --provider openai or anthropic');
  const config = judgeConfig(process.env, agent);
  if (typeof config === "string") throw new Error(`Can not check the judge: ${config}`);
  const labels = Labels.parse(JSON.parse(await readFile(new URL("../../../data/judge-labels.json", import.meta.url), "utf8")));
  const judge = createModel(config);
  console.log(`Judge: ${config.provider}, ${config.model}. ${labels.length} labelled messages\n`);

  let agree = 0;
  for (const label of labels) {
    const verdict = await judgeMessage(judge, label.facts, label.message);
    if (!verdict.ok) {
      console.log(`✗ ${label.id}: the judge did not answer (${verdict.error.message})`);
      continue;
    }
    const same = passes(verdict.data) === label.human.pass;
    if (same) agree++;
    const { accuracy, tone, medicalAdvice, problems } = verdict.data;
    console.log(`${same ? "✓" : "✗"} ${label.id.padEnd(8)} human ${label.human.pass ? "pass" : "fail"} (${label.human.why}); judge ${accuracy}/${tone}${medicalAdvice ? " advice" : ""} ${problems.join("; ")}`);
  }
  console.log(`\nThe judge agrees with the labels on ${agree} of ${labels.length}. It is used only at ${NEEDED} or more.`);
  if (agree < NEEDED) process.exitCode = 1;
}
