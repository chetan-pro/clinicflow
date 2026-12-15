import { addReply, closeRun, type Decision } from "@clinicflow/agent/run";
import type { Db } from "@clinicflow/runs/db";
import type { RunQueue } from "@clinicflow/runs/queue";
import {
  type Changed, changeRun, createRun, decideRun, IdTakenError, listRuns, loadRun, type RunRef,
} from "@clinicflow/runs/store";
import { alertsFor, dashboard } from "@clinicflow/runs/metrics";
import fastify, { type FastifyReply } from "fastify";
import { z } from "zod";
import type { Html } from "./html.ts";
import { dashboardPage, messagePage, newNotePage, queuePage, runPage } from "./pages.ts";
import { STYLE } from "./style.ts";

const RunId = z.uuid().toLowerCase();
// Browsers send line breaks in a text box as \r\n. Without this, every message would look edited.
const FormText = z.string().transform((text) => text.replace(/\r\n/g, "\n"));
const Note = z.object({ id: RunId, text: FormText.pipe(z.string().trim().min(1).max(10_000)) });
const Reply = z.object({ text: FormText.pipe(z.string().trim().max(5_000)) });
const Close = z.object({ note: z.string().trim().max(1_000) });
const ProposalId = z.object({ proposalId: z.coerce.number().int() });
const Window = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
const Answer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), text: FormText.pipe(z.string().max(2_000)).optional() }),
  z.object({ action: z.literal("change_slot"), slotId: z.string() }),
  z.object({ action: z.literal("pick_patient"), fhirId: z.string().min(1) }),
  z.object({ action: z.literal("new_patient") }),
  z.object({ action: z.literal("reject"), reason: z.string().trim().max(1_000) }),
  z.object({ action: z.literal("take_over") }),
]);

type Params = { Params: { id: string } };

export function buildServer(
  { db, queue, coordinator, now = () => new Date() }:
  { db: Db; queue: Pick<RunQueue, "add">; coordinator: string; now?: () => Date },
) {
  const app = fastify();

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  // There is no login, so two checks make sure that only the coordinator's own browser can act:
  // Host: another site can point its name at this computer. Then the browser would treat it as our own page.
  // Origin: any website the coordinator visits could send a form to this address, for example an approval.
  app.addHook("onRequest", async (request, reply) => {
    const { host, origin } = request.headers;
    const ours = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host ?? "");
    if (!ours || (origin !== undefined && origin !== `http://${host}`)) {
      return reply.code(403).send({ error: "This request did not come from ClinicFlow's own pages" });
    }
    reply.headers({
      "content-security-policy":
        "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "cache-control": "no-store", // pages show patient details
    });
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const isApi = request.url.startsWith("/api/");
    const answer = (code: number, text: string) =>
      isApi ? reply.code(code).send({ error: text }) : page(reply, messagePage("This did not work", text), code);
    if (error instanceof z.ZodError) return answer(400, z.prettifyError(error));
    if (error instanceof IdTakenError) return answer(409, error.message);
    if (error.statusCode && error.statusCode < 500) return answer(error.statusCode, error.message);
    console.error(`${request.method} ${request.routeOptions.url} failed:`, error.message || error);
    return answer(500, "Something broke on our side. Please try again.");
  });
  app.setNotFoundHandler((_request, reply) => page(reply, messagePage("Not found", "There is no such page."), 404));

  /** The run is already saved. If the queue is down, the worker finds the run by itself a few minutes later. */
  const queueRun = (run: RunRef) =>
    queue.add(run).catch((error: Error) => console.error(`Run ${run.id} is saved but not queued:`, error.message));

  app.get("/health", async () => ({ ok: true }));

  // For the system that sends notes
  app.post("/api/runs", async (request, reply) => {
    const { id, text } = Note.parse(request.body);
    await queueRun(await createRun(db, text, id));
    return reply.code(202).send({ id });
  });

  app.get<Params>("/api/runs/:id", async (request, reply) => {
    const stored = await find(request.params.id);
    if (!stored) return reply.code(404).send({ error: "There is no such run" });
    const { id, status, outcome, booking } = stored.run;
    return { id, status, outcome, booking };
  });

  // For the coordinator
  app.get("/style.css", (_request, reply) => reply.type("text/css").send(STYLE));

  app.get("/", async (_request, reply) => {
    const [forYou, forDoctor, moving, finished] = await Promise.all([
      listRuns(db, ["awaiting_approval", "handed_over", "report_not_received"], { limit: 200 }),
      listRuns(db, ["awaiting_info"], { limit: 200 }),
      listRuns(db, ["running", "awaiting_prior_auth", "awaiting_report"], { limit: 200 }),
      listRuns(db, ["done", "rejected", "closed"], { limit: 20, newestFirst: true }),
    ]);
    return page(reply, queuePage({ forYou, forDoctor, moving, finished }, now()));
  });

  app.get("/new", (_request, reply) => page(reply, newNotePage()));

  app.get("/dashboard", async (request, reply) => {
    const { days } = Window.parse(request.query);
    const until = now();
    const since = new Date(until.getTime() - days * 86_400_000);
    const [current, before] = await Promise.all([
      dashboard(db, since, until),
      dashboard(db, new Date(since.getTime() - days * 86_400_000), since),
    ]);
    return page(reply, dashboardPage(current, alertsFor(current, before), days));
  });

  app.post("/runs", async (request, reply) => {
    const { id, text } = Note.parse(request.body);
    await queueRun(await createRun(db, text, id));
    return reply.redirect(`/runs/${id}`, 303);
  });

  app.get<Params>("/runs/:id", async (request, reply) => {
    const stored = await find(request.params.id);
    if (!stored) return reply.callNotFound();
    return page(reply, runPage(stored.run));
  });

  app.post<Params>("/runs/:id/decision", async (request, reply) => {
    const { proposalId } = ProposalId.parse(request.body);
    const id = RunId.parse(request.params.id);
    const decision = await toDecision(id, Answer.parse(request.body));
    return after(reply, id, await decideRun(db, id, { proposalId, by: coordinator, at: now(), decision }));
  });

  app.post<Params>("/runs/:id/reply", async (request, reply) => {
    const { text } = Reply.parse(request.body);
    const id = RunId.parse(request.params.id);
    return after(reply, id, await changeRun(db, id, (run) => addReply(run, { text, by: coordinator, at: now() })));
  });

  app.post<Params>("/runs/:id/close", async (request, reply) => {
    const { note } = Close.parse(request.body);
    const id = RunId.parse(request.params.id);
    return after(reply, id, await changeRun(db, id, (run) => closeRun(run, { note, by: coordinator, at: now() })));
  });

  async function find(id: string) {
    const valid = RunId.safeParse(id);
    return valid.success ? loadRun(db, valid.data) : null;
  }

  async function toDecision(id: string, answer: z.infer<typeof Answer>): Promise<Decision> {
    if (answer.action === "new_patient") return { action: "pick_patient", fhirId: null };
    if (answer.action !== "approve") return answer;
    // Text that was not touched is not an edit. This keeps the share of edited messages honest.
    const proposal = (await loadRun(db, id))?.run.proposal;
    const draft = proposal && ("text" in proposal ? proposal.text : "message" in proposal ? proposal.message : undefined);
    return answer.text === undefined || answer.text === draft ? { action: "approve" } : { action: "approve", text: answer.text };
  }

  /** Shows the run again. After a refusal the page says why, and shows the run as it is now. */
  async function after(reply: FastifyReply, id: string, result: Changed) {
    if (result.ok) {
      if (result.data.status === "running") await queueRun(result.data);
      return reply.redirect(`/runs/${id}`, 303);
    }
    const stored = await loadRun(db, id);
    if (!stored) return reply.callNotFound();
    return page(reply, runPage(stored.run, `${result.error.message}. Nothing was changed.`), 409);
  }

  return app;
}

const page = (reply: FastifyReply, content: Html, code = 200) =>
  reply.code(code).type("text/html; charset=utf-8").send(content.source);
