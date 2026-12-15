import { randomUUID } from "node:crypto";
import { decide, type Run, startRun, type Status } from "@clinicflow/agent/run";
import type { SlotHolds } from "@clinicflow/agent/holds";
import type { Call } from "@clinicflow/agent/step";
import type { ToolResult } from "@clinicflow/tools/result";
import type { Db, Queries } from "./db.ts";

/** A run and the version it was read at. Saving fails if somebody else saved in between. */
export type StoredRun = { run: Run; version: number };
export type RunRef = { id: string; version: number };

/** Somebody else saved this run first. Their version counts, and ours is dropped. */
export class RunChangedError extends Error {}

// How many minutes until a run is looked at again. A run that is missing here waits for a person, or has ended.
// "running" is a safety net: it finds runs whose job got lost, for example because Redis was down.
const CHECK_AFTER: Partial<Record<Status, number>> = { running: 5, awaiting_report: 5, awaiting_prior_auth: 60 };

/** The sender used the ID of an earlier note for a different one. */
export class IdTakenError extends Error {}

/** Creates the tables if they are not there yet. */
export async function createTables(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    // Two programs may start at the same moment. The second one waits here until the first is done.
    await tx.query("SELECT pg_advisory_xact_lock(20260101)");
    await tx.query(`
      CREATE TABLE IF NOT EXISTS runs (
        id            uuid PRIMARY KEY,
        status        text NOT NULL,
        state         jsonb NOT NULL,
        version       integer NOT NULL DEFAULT 1,
        next_check_at timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )`);
    await tx.query("CREATE INDEX IF NOT EXISTS runs_to_check ON runs (next_check_at) WHERE next_check_at IS NOT NULL");
    await tx.query("CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, updated_at)");
    await tx.query(`
      CREATE TABLE IF NOT EXISTS approvals (
        run_id      uuid NOT NULL REFERENCES runs,
        proposal_id integer NOT NULL,
        proposal    jsonb NOT NULL,
        decision    jsonb NOT NULL,
        decided_by  text NOT NULL,
        decided_at  timestamptz NOT NULL,
        PRIMARY KEY (run_id, proposal_id)
      )`);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        run_id  uuid NOT NULL REFERENCES runs,
        at      timestamptz NOT NULL,
        kind    text NOT NULL,
        name    text NOT NULL,
        result  text NOT NULL,
        details jsonb
      )`);
    await tx.query("CREATE INDEX IF NOT EXISTS audit_events_of_run ON audit_events (run_id, id)");
    // One row per slot. A row whose run has moved on is a hold no longer: the next run to claim the slot takes it over.
    await tx.query(`
      CREATE TABLE IF NOT EXISTS slot_holds (
        slot_id text PRIMARY KEY,
        run_id  uuid NOT NULL REFERENCES runs,
        held_at timestamptz NOT NULL
      )`);
    await tx.query("CREATE INDEX IF NOT EXISTS slot_holds_of_run ON slot_holds (run_id)");
    await tx.query(`
      CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% can only be added to', TG_TABLE_NAME;
      END $$`);
    for (const table of ["approvals", "audit_events"]) {
      await tx.query(`
        CREATE OR REPLACE TRIGGER only_add BEFORE UPDATE OR DELETE OR TRUNCATE ON ${table}
        FOR EACH STATEMENT EXECUTE FUNCTION refuse_change()`);
    }
  });
}

/**
 * Saves a new note as a run. It starts once its reference is put on the queue. The sender chooses the ID, so sending
 * the same note again, for example after a timeout, gives the same run and not a second visit.
 */
export async function createRun(db: Db, text: string, id: string = randomUUID()): Promise<RunRef> {
  const run = startRun(id, text);
  return db.transaction(async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO runs (id, status, state, next_check_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => ($4::jsonb ->> $2)::int))
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [run.id, run.status, JSON.stringify(run), JSON.stringify(CHECK_AFTER)],
    );
    if (rows.length === 0) {
      const known = (await loadRun(tx, id))!;
      if (known.run.text !== text) throw new IdTakenError("This ID already belongs to another note");
      return { id, version: known.version };
    }
    await addEvents(tx, run.id, [{ at: new Date().toISOString(), kind: "received", name: "note", result: "ok" }]);
    return { id: run.id, version: 1 };
  });
}

export async function loadRun(db: Queries, id: string): Promise<StoredRun | null> {
  const { rows } = await db.query("SELECT state AS run, version FROM runs WHERE id = $1", [id]);
  return (rows[0] as StoredRun | undefined) ?? null;
}

export type ListedRun = { run: Run; since: Date };

/** The runs in these statuses. Urgent ones come first, then those that have waited longest, or the newest ones. */
export async function listRuns(
  db: Queries,
  statuses: Status[],
  { limit, newestFirst = false }: { limit: number; newestFirst?: boolean },
): Promise<ListedRun[]> {
  const { rows } = await db.query(
    `SELECT state AS run, updated_at AS since FROM runs WHERE status = ANY($1)
     ORDER BY ${newestFirst ? "updated_at DESC" : "(state -> 'record' ->> 'urgency' = 'urgent') DESC NULLS LAST, updated_at"}
     LIMIT $2`,
    [statuses, limit],
  );
  return rows as ListedRun[];
}

/** Saves the run together with what happened since `before`, so the audit log can never disagree with the run. */
export function saveRun(db: Db, before: StoredRun, run: Run, calls: Call[] = []): Promise<StoredRun> {
  return db.transaction((tx) => save(tx, before, run, calls));
}

async function save(tx: Queries, before: StoredRun, run: Run, calls: Call[]): Promise<StoredRun> {
  const { rows } = await tx.query(
    `UPDATE runs
     SET state = $3, status = $4, version = version + 1, updated_at = now(),
         next_check_at = now() + make_interval(mins => ($5::jsonb ->> $4)::int)
     WHERE id = $1 AND version = $2
     RETURNING version`,
    [run.id, before.version, JSON.stringify(run), run.status, JSON.stringify(CHECK_AFTER)],
  );
  const saved = rows[0] as { version: number } | undefined;
  if (!saved) throw new RunChangedError(`Run ${run.id} was changed by somebody else after version ${before.version}`);

  const news = run.history.slice(before.run.history.length);
  await addEvents(tx, run.id, [
    ...calls,
    ...news.map(({ event, ...rest }) => ({ ...rest, name: event })),
  ]);
  return { run, version: saved.version };
}

export type Changed = ToolResult<RunRef & { status: Status }>;

/** Applies a coordinator's decision. The run continues once its reference is put on the queue. */
export function decideRun(db: Db, id: string, answer: Parameters<typeof decide>[1]): Promise<Changed> {
  return changeRun(db, id, (run) => decide(run, answer), async (tx, { proposal }) => {
    await tx.query(
      `INSERT INTO approvals (run_id, proposal_id, proposal, decision, decided_by, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, answer.proposalId, JSON.stringify(proposal), JSON.stringify(answer.decision), answer.by, answer.at],
    );
  });
}

/** Saves what a person did with a run. If two people act at once, only the first one counts. */
export async function changeRun(
  db: Db,
  id: string,
  change: (run: Run) => ToolResult<Run>,
  alsoSave?: (tx: Queries, before: Run) => Promise<void>,
): Promise<Changed> {
  try {
    return await db.transaction(async (tx) => {
      const stored = await loadRun(tx, id);
      if (!stored) return refuse("RUN_NOT_FOUND", "There is no such run");
      const changed = change(stored.run);
      if (!changed.ok) return changed;
      const { version } = await save(tx, stored, changed.data, []);
      await alsoSave?.(tx, stored.run);
      return { ok: true, data: { id, version, status: changed.data.status } };
    });
  } catch (error) {
    if (!(error instanceof RunChangedError)) throw error;
    return refuse("RUN_CHANGED", "Somebody else changed this run a moment ago");
  }
}

/**
 * Takes the runs that should be looked at now, and sets the time of their next check. Several workers can call
 * this at once: SKIP LOCKED makes each one pass over the rows another one is taking.
 */
export async function takeDueRuns(db: Queries, limit = 100): Promise<RunRef[]> {
  const { rows } = await db.query(
    `UPDATE runs SET next_check_at = now() + make_interval(mins => ($1::jsonb ->> status)::int)
     WHERE id IN (
       SELECT id FROM runs WHERE next_check_at <= now() ORDER BY next_check_at LIMIT $2 FOR UPDATE SKIP LOCKED
     )
     RETURNING id, version`,
    [JSON.stringify(CHECK_AFTER), limit],
  );
  return rows as RunRef[];
}

export type AuditEvent = { at: string | Date; kind: string; name: string; result: string; details?: object | null };

async function addEvents(tx: Queries, runId: string, events: AuditEvent[]): Promise<void> {
  if (events.length === 0) return;
  await tx.query(
    `INSERT INTO audit_events (run_id, at, kind, name, result, details)
     SELECT $1, e.at, e.kind, e.name, e.result, e.details
     FROM ROWS FROM (jsonb_to_recordset($2) AS (at timestamptz, kind text, name text, result text, details jsonb))
       WITH ORDINALITY AS e(at, kind, name, result, details, position)
     ORDER BY e.position`,
    [runId, JSON.stringify(events)],
  );
}

/** Adds one event to a run's audit log without changing the run, such as the online judge's verdict. */
export function addAuditEvent(db: Queries, runId: string, event: AuditEvent): Promise<void> {
  return addEvents(db, runId, [event]);
}

export async function auditLog(db: Queries, runId: string): Promise<AuditEvent[]> {
  const { rows } = await db.query(
    "SELECT at, kind, name, result, details FROM audit_events WHERE run_id = $1 ORDER BY id",
    [runId],
  );
  return rows as AuditEvent[];
}

const refuse = (code: string, message: string): ToolResult<never> => ({
  ok: false,
  error: { code, retryable: false, message },
});

// A run holds its slot while it works on it or waits for the coordinator to approve it.
const HOLDING = "('running', 'awaiting_approval')";

/**
 * Soft holds on slots, kept in Postgres so that every worker sees them. Claiming is one statement: when two runs claim
 * the same slot at the same moment, Postgres lets one insert the row, and the other finds it and gets nothing back.
 */
export function slotHolds(db: Db): SlotHolds {
  return {
    async heldByOthers(runId) {
      const { rows } = await db.query(
        `SELECT h.slot_id FROM slot_holds h JOIN runs r ON r.id = h.run_id
         WHERE h.run_id <> $1 AND r.status IN ${HOLDING}`,
        [runId],
      );
      return new Set((rows as { slot_id: string }[]).map((r) => r.slot_id));
    },
    async claim(runId, slotId) {
      const { rows } = await db.query(
        `WITH let_go AS (DELETE FROM slot_holds WHERE run_id = $2 AND slot_id <> $1)
         INSERT INTO slot_holds (slot_id, run_id, held_at) VALUES ($1, $2, now())
         ON CONFLICT (slot_id) DO UPDATE SET run_id = EXCLUDED.run_id, held_at = EXCLUDED.held_at
         WHERE slot_holds.run_id = EXCLUDED.run_id
            OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = slot_holds.run_id AND r.status IN ${HOLDING})
         RETURNING slot_id`,
        [slotId, runId],
      );
      return rows.length === 1;
    },
  };
}
