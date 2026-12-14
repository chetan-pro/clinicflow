import pg from "pg";

export type Queries = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };
export type Db = Queries & {
  /** Saves everything `work` writes, or nothing if it throws. */
  transaction<T>(work: (tx: Queries) => Promise<T>): Promise<T>;
};

export function connectDb(connectionString: string): Db & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 });
  // Without this listener, losing the database while idle would crash the process. The pool reconnects by itself.
  pool.on("error", (error) => console.error("Lost a database connection:", error.message));
  return {
    query: (sql, params) => pool.query(sql, params),
    close: () => pool.end(),
    async transaction(work) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => (broken = true));
        throw error;
      } finally {
        client.release(broken); // a connection that can't roll back is thrown away, not used again
      }
    },
  };
}
