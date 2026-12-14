/** Reads a setting. A missing one stops the program at the start, instead of failing later or using a wrong value. */
export function setting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. See .env.example`);
  return value;
}
