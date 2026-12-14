import type { ModelConfig } from "./model.ts";

/**
 * Reads which provider and model to use. There are no defaults: a missing value stops the program at the start,
 * instead of quietly running on another model or somebody else's key.
 */
export function smallModelConfig(env: NodeJS.ProcessEnv): ModelConfig {
  const read = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set. See .env.example`);
    return value;
  };
  const provider = read("PROVIDER");
  if (provider !== "openai" && provider !== "anthropic") throw new Error('PROVIDER must be "openai" or "anthropic"');
  const prefix = provider.toUpperCase();
  return { provider, model: read(`${prefix}_MODEL_SMALL`), apiKey: read(`${prefix}_API_KEY`) };
}
