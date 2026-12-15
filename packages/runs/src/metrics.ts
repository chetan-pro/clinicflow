import { costOf } from "@clinicflow/agent/prices";
import type { Call } from "@clinicflow/agent/step";
import type { Queries } from "./db.ts";

const ENDED = new Set(["done", "rejected", "closed", "handed_over", "report_not_received"]);
const ANSWERED = new Set(["booking", "request_info", "send_report", "prior_auth"]); // proposals with something to approve

type Spread = { p50: number; p95: number; count: number };
export type Dashboard = {
  since: Date;
  until: Date;
  runs: { started: number; ended: number; done: number; waiting: number; handedOver: { code: string; count: number }[] };
  taskSuccess: number | null; // done, out of ended runs
  decisions: { total: number; asIs: number; edited: number; rejected: number; takenOver: number };
  tools: { calls: number; failed: number; byTool: { name: string; calls: number; failed: number; codes: Record<string, number> }[] };
  retriesPerRun: number | null;
  toFirstStop: Spread | null; // ms from the note to the first proposal for a person, or the end
  perStep: ({ step: string; tokens: number } & Spread)[]; // ms spent in model and tool calls
  cost: { total: number | null; perRun: number | null; byModel: { model: string; calls: number; tokens: number; cost: number | null }[] };
  messages: { judged: number; passed: number };
};

type Event = { run_id: string; at: Date; kind: string; name: string; result: string; details: Record<string, unknown> | null };

/** Nearest rank: the value that `share` of all values are at or below. */
export function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;
}
const spread = (values: number[]): Spread | null =>
  values.length ? { p50: percentile(values, 0.5), p95: percentile(values, 0.95), count: values.length } : null;
const share = (part: number, whole: number) => (whole ? part / whole : null);

/** The numbers for runs that started in [since, until). Computed from the audit log, so they always match it. */
export async function dashboard(db: Queries, since: Date, until: Date): Promise<Dashboard> {
  const window = [since, until];
  const [runs, events, decisions] = await Promise.all([
    db.query(
      `SELECT id, status, state -> 'outcome' ->> 'code' AS code, created_at FROM runs
       WHERE created_at >= $1 AND created_at < $2`, window),
    db.query(
      `SELECT e.run_id, e.at, e.kind, e.name, e.result, e.details FROM audit_events e JOIN runs r ON r.id = e.run_id
       WHERE r.created_at >= $1 AND r.created_at < $2 ORDER BY e.run_id, e.id`, window),
    db.query(
      `SELECT a.proposal ->> 'kind' AS kind, a.decision FROM approvals a JOIN runs r ON r.id = a.run_id
       WHERE r.created_at >= $1 AND r.created_at < $2`, window),
  ]);
  const runRows = runs.rows as { id: string; status: string; code: string | null; created_at: Date }[];
  const started = new Map(runRows.map((r) => [r.id, new Date(r.created_at).getTime()]));

  const ended = runRows.filter((r) => ENDED.has(r.status));
  const handedOver = new Map<string, number>();
  for (const r of ended) if (r.status === "handed_over") handedOver.set(r.code ?? "UNKNOWN", (handedOver.get(r.code ?? "UNKNOWN") ?? 0) + 1);
  const done = ended.filter((r) => r.status === "done").length;

  const counted = { total: 0, asIs: 0, edited: 0, rejected: 0, takenOver: 0 };
  for (const { kind, decision } of decisions.rows as { kind: string; decision: { action: string; text?: string } }[]) {
    if (!ANSWERED.has(kind)) continue;
    counted.total++;
    if (decision.action === "reject") counted.rejected++;
    else if (decision.action === "take_over") counted.takenOver++;
    else if (decision.action === "change_slot" || decision.text !== undefined) counted.edited++;
    else counted.asIs++;
  }

  // The calls of a step are saved just before the step itself, so a step event closes the group of calls before it.
  const tools = new Map<string, { name: string; calls: number; failed: number; codes: Record<string, number> }>();
  const steps = new Map<string, { ms: number[]; tokens: number }>();
  const models = new Map<string, Call[]>();
  const firstStop: number[] = [];
  let retries = 0;
  let judged = 0;
  let passed = 0;
  let pending: Event[] = [];
  let run = "";
  let lastStepAt: number | null = null;
  let stopped = false;
  const closeRun = () => {
    if (run && lastStepAt !== null) firstStop.push(lastStepAt - started.get(run)!);
  };
  for (const event of events.rows as Event[]) {
    if (event.run_id !== run) {
      closeRun();
      [run, pending, lastStepAt, stopped] = [event.run_id, [], null, false];
    }
    if (event.kind === "tool_call" || event.kind === "model_call") {
      pending.push(event);
    } else if (event.kind === "step") {
      const step = steps.get(event.name) ?? { ms: [], tokens: 0 };
      if (pending.length) step.ms.push(pending.reduce((sum, call) => sum + Number(call.details?.ms ?? 0), 0));
      for (const [i, call] of pending.entries()) {
        if (call.kind === "model_call") {
          step.tokens += Number(call.details?.inputTokens ?? 0) + Number(call.details?.outputTokens ?? 0);
          const list = models.get(call.name) ?? [];
          list.push({ at: String(call.at), kind: "model_call", name: call.name, result: call.result, details: call.details ?? {} });
          models.set(call.name, list);
          continue;
        }
        const tool = tools.get(call.name) ?? { name: call.name, calls: 0, failed: 0, codes: {} };
        tool.calls++;
        if (call.result !== "ok") {
          tool.failed++;
          tool.codes[call.result] = (tool.codes[call.result] ?? 0) + 1;
        }
        if (pending.slice(0, i).some((c) => c.name === call.name && c.result !== "ok")) retries++;
        tools.set(call.name, tool);
      }
      steps.set(event.name, step);
      pending = [];
      if (!stopped) lastStepAt = new Date(event.at).getTime();
    } else if (event.kind === "decision") {
      stopped = true;
    } else if (event.kind === "online_eval") {
      judged++;
      if (event.result === "pass") passed++;
    }
  }
  closeRun();

  const allModelCalls = [...models.values()].flat();
  const total = costOf(allModelCalls);
  const withSteps = new Set((events.rows as Event[]).filter((e) => e.kind === "step").map((e) => e.run_id)).size;
  return {
    since,
    until,
    runs: {
      started: runRows.length,
      ended: ended.length,
      done,
      waiting: runRows.length - ended.length,
      handedOver: [...handedOver].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
    },
    taskSuccess: share(done, ended.length),
    decisions: counted,
    tools: {
      calls: [...tools.values()].reduce((sum, t) => sum + t.calls, 0),
      failed: [...tools.values()].reduce((sum, t) => sum + t.failed, 0),
      byTool: [...tools.values()].sort((a, b) => b.failed - a.failed || b.calls - a.calls),
    },
    retriesPerRun: share(retries, withSteps),
    toFirstStop: spread(firstStop),
    perStep: [...steps].flatMap(([step, { ms, tokens }]) => {
      const s = spread(ms);
      return s ? [{ step, tokens, ...s }] : [];
    }),
    cost: {
      total,
      perRun: total === null ? null : share(total, withSteps),
      byModel: [...models].map(([model, calls]) => ({
        model,
        calls: calls.length,
        tokens: calls.reduce((sum, c) => sum + Number((c.details as any).inputTokens) + Number((c.details as any).outputTokens), 0),
        cost: costOf(calls),
      })),
    },
    messages: { judged, passed },
  };
}

/** Starting values, to be tuned once real traffic comes in. A rule needs enough runs to mean something. */
export const ALERTS = {
  taskSuccessDropPoints: 10,
  minEndedRuns: 20,
  toolErrorRate: 0.05,
  minToolCalls: 20,
  costPerRunUsd: 0.1,
  messagePassRate: 0.9,
  minJudged: 10,
};

export type Alert = { key: string; text: string };

/**
 * Alerts for this window, compared with the one before it. One alert per problem, not per run:
 * a broken tool raises one alert with its error codes, however many runs it broke.
 */
export function alertsFor(now: Dashboard, before: Dashboard): Alert[] {
  const alerts: Alert[] = [];
  if (now.runs.ended >= ALERTS.minEndedRuns && before.runs.ended >= ALERTS.minEndedRuns && now.taskSuccess !== null && before.taskSuccess !== null) {
    const drop = (before.taskSuccess - now.taskSuccess) * 100;
    if (drop >= ALERTS.taskSuccessDropPoints) {
      alerts.push({ key: "task_success", text: `Task success fell from ${pct(before.taskSuccess)} to ${pct(now.taskSuccess)}` });
    }
  }
  for (const tool of now.tools.byTool) {
    if (tool.calls >= ALERTS.minToolCalls && tool.failed / tool.calls >= ALERTS.toolErrorRate) {
      const codes = Object.entries(tool.codes).map(([code, n]) => `${code} ×${n}`).join(", ");
      alerts.push({ key: `tool:${tool.name}`, text: `${tool.name} failed ${tool.failed} of ${tool.calls} times (${codes})` });
    }
  }
  if (now.cost.perRun !== null && now.cost.perRun > ALERTS.costPerRunUsd) {
    alerts.push({ key: "cost", text: `Cost per run is $${now.cost.perRun.toFixed(4)}, over the budget of $${ALERTS.costPerRunUsd}` });
  }
  if (now.messages.judged >= ALERTS.minJudged && now.messages.passed / now.messages.judged < ALERTS.messagePassRate) {
    alerts.push({ key: "messages", text: `Only ${now.messages.passed} of ${now.messages.judged} judged messages passed` });
  }
  return alerts;
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
