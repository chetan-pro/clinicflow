// Every tool returns this, so the agent handles success and failure the same way for all of them.
export type ToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; retryable: boolean; message: string } };
