import { randomUUID } from "node:crypto";
import { clinicWhen } from "@clinicflow/agent/clinic-time";
import type { Offer, Proposal, Run, Status, Step } from "@clinicflow/agent/run";
import type { Alert, Dashboard } from "@clinicflow/runs/metrics";
import type { ListedRun } from "@clinicflow/runs/store";
import { checkComplete, type IntakeRecord } from "@clinicflow/tools/intake";
import { type Html, html } from "./html.ts";

const STATUS: Record<Status, string> = {
  running: "Working",
  awaiting_approval: "Waiting for you",
  awaiting_info: "Waiting for the doctor",
  awaiting_prior_auth: "Waiting for the insurer",
  awaiting_report: "Waiting for the report",
  handed_over: "Needs a person",
  report_not_received: "No report arrived",
  rejected: "Rejected",
  closed: "Closed by a person",
  done: "Done",
};

const ASKS: Record<Proposal["kind"], string> = {
  booking: "Approve the booking",
  pick_patient: "Pick the patient",
  request_info: "Approve a question to the doctor",
  prior_auth: "Approve a request to the insurer",
  send_report: "Approve the report message",
};

const DID: Record<Step, string> = {
  extract: "Read the note",
  match_patient: "Looked for the patient",
  look_up_test: "Looked up the test",
  check_eligibility: "Checked the insurance",
  find_slots: "Looked for free times",
  propose: "Prepared a booking",
  propose_report: "Prepared the report message",
  request_info: "Asked the doctor for details",
  request_prior_auth: "Asked the insurer for approval",
  create_patient: "Created the patient record",
  book: "Booked the visit",
  send_message: "Sent the message to the patient",
  send_report: "Told the doctor the report is ready",
};
const HAPPENED: Record<string, string> = {
  ...DID,
  approve: "Approved",
  change_slot: "Chose another time",
  pick_patient: "Picked the patient",
  reject: "Rejected",
  take_over: "Taken over",
  close: "Closed",
  doctor_replied: "Reply from the doctor",
  awaiting_prior_auth: "Answer from the insurer",
  awaiting_report: "Checked for the report",
};

const layout = (title: string, body: Html, refreshSeconds?: number): Html => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refreshSeconds && html`<meta http-equiv="refresh" content="${refreshSeconds}">`}
<title>${title} · ClinicFlow</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header><a class="brand" href="/">ClinicFlow</a><span class="notice">Synthetic data only. Not for clinical use.</span><a href="/dashboard">Dashboard</a><a class="button" href="/new">Add a note</a></header>
<main>${body}</main>
</body>
</html>`;

export const messagePage = (title: string, text: string): Html =>
  layout(title, html`<h1>${title}</h1><p class="pre">${text}</p><p><a href="/">Back to the list</a></p>`);

// The ID is made together with the form, so a double click sends the same note twice and not two notes.
export const newNotePage = (): Html =>
  layout("Add a note", html`<h1>Add a note</h1>
<form class="card" method="post" action="/runs">
<input type="hidden" name="id" value="${randomUUID()}">
<label for="text">Paste the doctor's referral or test order. Use made-up patients only.</label>
<textarea id="text" name="text" rows="12" maxlength="10000" required></textarea>
<button class="primary">Start</button>
</form>`);

type Lists = { forYou: ListedRun[]; forDoctor: ListedRun[]; moving: ListedRun[]; finished: ListedRun[] };

export function queuePage({ forYou, forDoctor, moving, finished }: Lists, now: Date): Html {
  const body = html`<h1>${forYou.length === 0 ? "Nothing needs you" : `${forYou.length} ${forYou.length === 1 ? "run needs" : "runs need"} you`}</h1>
${table("", forYou, now)}
${table("Waiting for the doctor", forDoctor, now)}
${table("In progress", moving, now)}
${table("Finished, newest first", finished, now)}`;
  return layout("Runs", body, 10);
}

function table(title: string, runs: ListedRun[], now: Date): Html | null {
  if (runs.length === 0) return null;
  return html`<section>${title && html`<h2>${title}</h2>`}
<div class="scroll"><table>
<thead><tr><th>Patient</th><th>For</th><th>Status</th><th>Since</th></tr></thead>
<tbody>${runs.map(({ run, since }) => html`<tr${isUrgent(run) && html` class="urgent"`}>
<td><a href="/runs/${run.id}">${patientName(run)}</a>${isUrgent(run) && html` <strong class="label">Urgent</strong>`}</td>
<td>${whatFor(run.record)}</td>
<td>${run.proposal ? ASKS[run.proposal.kind] : STATUS[run.status]}</td>
<td>${ago(since, now)}</td></tr>`)}</tbody></table></div>
${runs.length === 200 && html`<p class="quiet">Only the first 200 are shown.</p>`}</section>`;
}

const isUrgent = (run: Run) => run.record?.urgency === "urgent";

function patientName({ record, patient }: Run): string {
  const asWritten = [record?.patient.givenName, record?.patient.familyName].filter(Boolean).join(" ");
  return patient?.name || asWritten || "Name not known";
}

function whatFor(record: IntakeRecord | null): string {
  if (!record) return "Not read yet";
  return record.kind === "test_order"
    ? `Test: ${record.testNameAsWritten ?? "not named"}`
    : `Referral: ${record.specialty ?? "specialty not named"}`;
}

function ago(since: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} days`;
}

export function runPage(run: Run, problem?: string): Html {
  const body = html`<p><a href="/">Back to the list</a></p>
<div class="title"><h1>${patientName(run)}</h1><span class="status">${STATUS[run.status]}</span>${isUrgent(run) && html`<strong class="label">Urgent</strong>`}</div>
${problem && html`<p class="problem" role="alert">${problem}</p>`}
<div class="columns">
<section><h2>The note, as received</h2>
<p class="card pre">${run.text}</p>
${run.replies.map((reply) => html`<h3>The doctor's reply</h3><p class="card pre">${reply}</p>`)}</section>
<section>${actionsFor(run)}
${recordTable(run)}</section>
</div>
<section><h2>What happened</h2>
<ol class="history">${run.history.map(({ at, event, result }) => html`<li><time>${shortTime(at)}</time> ${HAPPENED[event] ?? event}${result !== "ok" && html` <span class="quiet">${inWords(result)}</span>`}</li>`)}</ol></section>`;
  // Only while nothing can be typed on the page: a refresh would throw the text away.
  return layout(patientName(run), body, run.status === "running" ? 2 : undefined);
}

function actionsFor(run: Run): Html | null {
  if (run.proposal) return proposalCard(run, run.proposal);
  const outcome = run.outcome && html`<p>${run.outcome.message}</p>`;
  const booked = run.booking && html`<p>The visit is booked for ${when(run.booking.visitStart)}.</p>`;
  switch (run.status) {
    case "running":
      return html`<div class="card"><h2>The agent is working on this</h2><p class="quiet">This page refreshes by itself.</p></div>`;
    case "awaiting_info":
      return html`<div class="card"><h2>The doctor was asked for details</h2>
<form method="post" action="/runs/${run.id}/reply">
<label for="reply">When the reply arrives, paste it here. The agent then reads the note again, together with the reply.</label>
<textarea id="reply" name="text" rows="5" maxlength="5000" required></textarea>
<button class="primary">Add the reply</button></form>
${closeForm(run)}</div>`;
    case "handed_over":
    case "report_not_received":
      return html`<div class="card"><h2>${STATUS[run.status]}</h2>${outcome}${booked}${closeForm(run)}</div>`;
    default:
      return html`<div class="card"><h2>${STATUS[run.status]}</h2>${outcome}${booked}</div>`;
  }
}

const closeForm = (run: Run) => html`<form class="secondary" method="post" action="/runs/${run.id}/close">
<label for="note">Finished it yourself? Write what was done.</label>
<div class="row"><input id="note" name="note" maxlength="1000" required><button>Close this run</button></div></form>`;

function proposalCard(run: Run, proposal: Proposal): Html {
  const start = html`<form method="post" action="/runs/${run.id}/decision"><input type="hidden" name="proposalId" value="${proposal.id}">`;
  return html`<div class="card proposal"><h2>${ASKS[proposal.kind]}</h2>
${proposalDetails(run, proposal, start)}
<div class="secondary">
${start}<label for="reason">Reason for rejecting</label>
<div class="row"><input id="reason" name="reason" maxlength="1000" required><button name="action" value="reject">Reject</button></div></form>
${start}<button name="action" value="take_over">Take over myself</button></form>
</div></div>`;
}

function proposalDetails(run: Run, proposal: Proposal, start: Html): Html {
  switch (proposal.kind) {
    case "booking":
      return html`${facts([
        ["Visit", run.test?.name ?? whatFor(run.record)],
        ["When", when(proposal.slot.start)],
        ["Where", place(proposal.slot)],
        ["With", proposal.slot.practitioner],
        ["Patient", proposal.patient.fhirId ? proposal.patient.name : `${proposal.patient.name} (a new record will be created)`],
        ["Insurance", "The insurer says the plan covers this"],
        ["Prior approval", run.priorAuthId],
      ])}
${proposal.remarks.map((remark) => html`<p class="remark">${remark}</p>`)}
${messageForm(start, proposal.message, "Message to the patient", "Book and send")}
${proposal.otherSlots.length > 0 && html`<h3>Other free times</h3>
${start}<input type="hidden" name="action" value="change_slot"><div class="choices">${proposal.otherSlots.map(
        (slot) => html`<button name="slotId" value="${slot.slotId}">${when(slot.start)}<br><small>${place(slot)}${slot.practitioner && `, ${slot.practitioner}`}</small></button>`,
      )}</div></form>
<p class="quiet">Another time needs a new message, so you will be asked once more.</p>`}`;
    case "pick_patient":
      return html`<p>More than one record could be this patient, or the details do not fully agree.</p>
${start}<input type="hidden" name="action" value="pick_patient"><div class="choices">${proposal.candidates.map(
        (c) => html`<button name="fhirId" value="${c.fhirId}">${c.name}<br><small>Born ${c.birthDate ?? "unknown"}, member ID ${c.insuranceMemberId ?? "none"}</small></button>`,
      )}</div></form>
${start}<button name="action" value="new_patient">None of them. This is a new patient</button></form>`;
    case "prior_auth":
      return html`${facts([["Test", proposal.testName], ["Patient", proposal.patientName], ["Member ID", proposal.memberId]])}
${start}<button class="primary" name="action" value="approve">Ask the insurer</button></form>`;
    case "request_info":
      return messageForm(start, proposal.text, "Message to the doctor", "Send the question");
    case "send_report":
      return messageForm(start, proposal.text, "Message to the doctor", "Send the message");
  }
}

// The line break after the opening tag is dropped by browsers. Without it, a message that starts with one would lose it.
const messageForm = (start: Html, text: string, label: string, button: string) => html`${start}<label for="message">${label}. You can change it.</label>
<textarea id="message" name="text" rows="9" maxlength="2000" required>
${text}</textarea>
<button class="primary" name="action" value="approve">${button}</button></form>`;

function recordTable(run: Run): Html | null {
  const { record } = run;
  if (!record) return null;
  const check = checkComplete(record);
  const missing = new Set(check.complete ? [] : check.missingFields);
  const isOrder = record.kind === "test_order";
  const doctor = isOrder ? record.orderingDoctor : record.referringDoctor;
  const doctorPath = isOrder ? "orderingDoctor" : "referringDoctor";
  const { patient } = record;
  const row = (label: string, path: string, value: string | null) => html`<tr><th>${label}</th><td>${
    value ?? (missing.has(path) ? html`<strong class="label">Missing</strong>` : html`<span class="quiet">Not in the note</span>`)
  }</td></tr>`;
  return html`<h2>What the agent read in the note</h2>
<table class="facts"><tbody>
${row("Given name", "patient.givenName", patient.givenName)}
${row("Family name", "patient.familyName", patient.familyName)}
${row("Date of birth", "patient.birthDate", patient.birthDate)}
${row("Phone", "patient.phone", patient.phone)}
${row("Member ID", "patient.insuranceMemberId", patient.insuranceMemberId)}
${row("Doctor", `${doctorPath}.name`, doctor.name)}
${row("Clinic", `${doctorPath}.clinic`, doctor.clinic)}
${
  isOrder
    ? html`${row("Test", "testNameAsWritten", record.testNameAsWritten)}${row("Sample at home", "", record.homeCollectionRequested ? "Yes" : "No")}`
    : html`${row("Specialty", "specialty", record.specialty)}${row("Reason", "reason", record.reason)}${row("Place", "preferredLocation", record.preferredLocation)}`
}
${row("Urgency", "urgency", record.urgency)}
${row("Days and times", "timeWish", record.timeWish)}
</tbody></table>`;
}

const facts = (rows: [string, string | null | undefined][]) => html`<table class="facts"><tbody>${rows.map(
  ([label, value]) => value && html`<tr><th>${label}</th><td>${value}</td></tr>`,
)}</tbody></table>`;

const place = (slot: Offer) => (slot.atHome ? "At the patient's home" : slot.place);
function when(start: string): string {
  const { date, time } = clinicWhen(start);
  return `${date}, ${time}`;
}
/** "SLOT_TAKEN" is for programs. People read "slot taken". */
const inWords = (result: string) => (/^[A-Z_]+$/.test(result) ? result.toLowerCase().replaceAll("_", " ") : result);
const shortTime = (at: string) => {
  const { date, time } = clinicWhen(at);
  return `${date.split(" ").slice(1, 3).join(" ")}, ${time}`;
};

const percent = (value: number | null) => (value === null ? "no data yet" : `${(value * 100).toFixed(1)}%`);
const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const dollars = (value: number | null, digits = 4) => (value === null ? "unknown" : `$${value.toFixed(digits)}`);
const codes = (counts: Record<string, number>) => Object.entries(counts).map(([code, n]) => `${code} ×${n}`).join(", ");
const tile = (label: string, value: string, note?: string) =>
  html`<div class="card tile"><small>${label}</small><strong>${value}</strong>${note && html`<small>${note}</small>`}</div>`;

/** Numbers for runs that started in the window, from the audit log. Alerts compare it with the window before. */
export function dashboardPage(d: Dashboard, alerts: Alert[], days: number): Html {
  const { runs, decisions, tools, cost, messages } = d;
  const changed = decisions.edited + decisions.rejected;
  const handedOver = runs.handedOver.reduce((sum, h) => sum + h.count, 0);
  const windows = [1, 7, 30].map((n) => (n === days ? html` <strong>${n} d</strong>` : html` <a href="/dashboard?days=${n}">${n} d</a>`));
  const failing = tools.byTool.filter((t) => t.failed > 0);
  const body = html`<div class="title"><h1>Dashboard</h1>
<span class="status">Runs that started in the last ${days === 1 ? "day" : `${days} days`}:${windows}</span></div>
<section>${alerts.length ? alerts.map((alert) => html`<p class="problem">${alert.text}</p>`) : html`<p class="quiet">No alerts.</p>`}</section>
<section><h2>Quality</h2><div class="tiles">
${tile("Task success", percent(d.taskSuccess), `${runs.done} done of ${runs.ended} ended; ${runs.waiting} still open`)}
${tile("Proposals edited or rejected", percent(decisions.total ? changed / decisions.total : null),
    `${decisions.edited} edited, ${decisions.rejected} rejected, ${decisions.takenOver} taken over, of ${decisions.total}`)}
${tile("Messages passed by the judge", messages.judged ? percent(messages.passed / messages.judged) : "none judged yet",
    `${messages.passed} of ${messages.judged}, from a 10% sample`)}
</div><p class="quiet">Runs handed to a person on purpose (urgent notes, no insurance) count as not done, so task success here is a floor. Whether each run did the right thing is measured by the eval suite.</p></section>
<section><h2>Reliability</h2><div class="tiles">
${tile("Tool calls that failed", percent(tools.calls ? tools.failed / tools.calls : null), `${tools.failed} of ${tools.calls}`)}
${tile("Retries per run", d.retriesPerRun === null ? "no data yet" : d.retriesPerRun.toFixed(2))}
${tile("Handed to a person", String(handedOver), runs.handedOver.map((h) => `${h.code} ×${h.count}`).join(", ") || undefined)}
</div>${failing.length > 0 && html`<div class="scroll"><table><thead><tr><th>Tool</th><th>Failed</th><th>Errors</th></tr></thead>
<tbody>${failing.map((t) => html`<tr><td>${t.name}</td><td>${t.failed} of ${t.calls}</td><td>${codes(t.codes)}</td></tr>`)}</tbody></table></div>`}</section>
<section><h2>Latency</h2><div class="tiles">
${tile("Note to first stop, p50", d.toFirstStop ? seconds(d.toFirstStop.p50) : "no data yet", "until a person is asked, or the run ends")}
${tile("Note to first stop, p95", d.toFirstStop ? seconds(d.toFirstStop.p95) : "no data yet", d.toFirstStop ? `${d.toFirstStop.count} runs` : undefined)}
</div>${d.perStep.length > 0 && html`<div class="scroll"><table><thead><tr><th>Step</th><th>p50</th><th>p95</th><th>Tokens</th><th>Times</th></tr></thead>
<tbody>${d.perStep.map((s) => html`<tr><td>${s.step}</td><td>${seconds(s.p50)}</td><td>${seconds(s.p95)}</td><td>${s.tokens}</td><td>${s.count}</td></tr>`)}</tbody></table></div>
<p class="quiet">Time spent in model and tool calls in each step.</p>`}</section>
<section><h2>Cost</h2><div class="tiles">
${tile("Cost per run", dollars(cost.perRun))}
${tile("Cost in all", dollars(cost.total, 2))}
</div>${cost.byModel.length > 0 && html`<div class="scroll"><table><thead><tr><th>Model</th><th>Calls</th><th>Tokens</th><th>Cost</th></tr></thead>
<tbody>${cost.byModel.map((m) => html`<tr><td>${m.model}</td><td>${m.calls}</td><td>${m.tokens}</td><td>${dollars(m.cost)}</td></tr>`)}</tbody></table></div>`}</section>`;
  return layout("Dashboard", body, 60);
}
