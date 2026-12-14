import type { ModelConfig } from "./model.ts";

/** Small reads notes and words messages. Large decides. */
export type ModelSize = "small" | "large";

/**
 * Reads which provider and model to use. There are no defaults: a missing value stops the program at the start,
 * instead of quietly running on another model or somebody else's key.
 */
export function modelConfig(env: NodeJS.ProcessEnv, size: ModelSize): ModelConfig {
  const read = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set. See .env.example`);
    return value;
  };
  const provider = read("PROVIDER");
  if (provider !== "openai" && provider !== "anthropic") throw new Error('PROVIDER must be "openai" or "anthropic"');
  const prefix = provider.toUpperCase();
  return { provider, model: read(`${prefix}_MODEL_${size.toUpperCase()}`), apiKey: read(`${prefix}_API_KEY`) };
}
