export type Db = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };

export type Message = { to: string; text: string; idempotencyKey: string };
export type StoredMessage = { messageId: string; to: string; text: string; sentAt: Date };

/** Creates the outbox table if it is not there yet. It has its own schema, apart from ClinicFlow's tables. */
export async function createOutbox(db: Db): Promise<void> {
  await db.query("CREATE SCHEMA IF NOT EXISTS mock");
  await db.query(`
    CREATE TABLE IF NOT EXISTS mock.outbox (
      id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      idempotency_key text NOT NULL UNIQUE,
      recipient       text NOT NULL,
      body            text NOT NULL,
      sent_at         timestamptz NOT NULL DEFAULT now()
    )`);
}

/**
 * Stores a message once per key and returns its ID. A repeat returns the first message's ID.
 * Returns null if the key was already used for a different message, because that is a bug in the caller.
 *
 * Postgres enforces the UNIQUE rule itself, so this holds even when two repeats arrive at the same moment.
 */
export async function saveMessage(db: Db, message: Message): Promise<string | null> {
  const inserted = await db.query(
    `INSERT INTO mock.outbox (idempotency_key, recipient, body) VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id::text`,
    [message.idempotencyKey, message.to, message.text],
  );
  const existing =
    inserted.rows.length > 0
      ? inserted
      : await db.query("SELECT id::text FROM mock.outbox WHERE idempotency_key = $1 AND recipient = $2 AND body = $3", [
          message.idempotencyKey,
          message.to,
          message.text,
        ]);
  return (existing.rows[0] as { id: string } | undefined)?.id ?? null;
}

export async function listMessages(db: Db, to: string): Promise<StoredMessage[]> {
  const { rows } = await db.query(
    `SELECT id::text AS "messageId", recipient AS "to", body AS "text", sent_at AS "sentAt"
     FROM mock.outbox WHERE recipient = $1 ORDER BY id`,
    [to],
  );
  return rows as StoredMessage[];
}
