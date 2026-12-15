import type { Call } from "@clinicflow/agent/step";

/**
 * US dollars per million tokens, standard tier, for short prompts only. Checked on 15 December 2026 at
 * https://platform.claude.com/docs/en/about-claude/pricing and https://developers.openai.com/api/docs/pricing
 * A model that is not listed, or a call with a longer prompt, has no price, and the report says so instead of guessing.
 * Prompt caching and batch discounts are not used by this project, so they are left out.
 */
export const PRICES: Record<string, { input: number; output: number; promptUpTo: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, promptUpTo: 100_000 },
  "claude-opus-5-5": { input: 4, output: 20, promptUpTo: Infinity },
  "gpt-6-luna": { input: 0.1, output: 0.5, promptUpTo: 272_000 },
  "gpt-6.2-sol": { input: 2, output: 10, promptUpTo: 272_000 },
  // The stand-in that checks the eval itself costs nothing.
  "stand-in-small": { input: 0, output: 0, promptUpTo: Infinity },
  "stand-in-large": { input: 0, output: 0, promptUpTo: Infinity },
};

type Usage = { inputTokens: number; outputTokens: number };

/** The cost of every model call in the list, or null if one of them has no known price. */
export function costOf(calls: Call[]): number | null {
  let total = 0;
  for (const call of calls) {
    if (call.kind !== "model_call") continue;
    const price = PRICES[call.name];
    const { inputTokens, outputTokens } = call.details as Usage;
    if (!price || inputTokens > price.promptUpTo) return null;
    total += (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
  }
  return total;
}

export function tokensOf(calls: Call[]): Usage {
  const usage = calls.filter((c) => c.kind === "model_call").map((c) => c.details as Usage);
  return {
    inputTokens: usage.reduce((sum, u) => sum + u.inputTokens, 0),
    outputTokens: usage.reduce((sum, u) => sum + u.outputTokens, 0),
  };
}
