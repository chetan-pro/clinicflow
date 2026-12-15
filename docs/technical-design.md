# ClinicFlow: Technical design

This document turns the [product spec](product-spec.md) into what a developer needs on day one: the state machines, schemas, contracts and formats.

## State machine: specialist referral

A referral run moves through nine fixed states and pauses for the coordinator before anything is booked or sent.

![A referral books nothing until the coordinator approves (Specialist referral run · 9 states, 5 exits)](images/referral-state-machine.png)

When the coordinator picks a patient, the run continues from eligibility. Run statuses: `running`, `awaiting_approval`, `awaiting_info`, `handed_over`, `rejected`, `closed`, `done`.

**How both workflows run** (`packages/agent/src/`: `run.ts`, `engine.ts`, `steps.ts`)

- A run is plain data. It is saved after every step, so another process can pick it up after a crash. At most the last step is done twice, and the idempotency keys make that harmless.
- Steps that change data read only the approved proposal. Without one they stop with an error.
- Every proposal has a number, and a decision must name it. A decision on an old or already decided proposal is refused.
- If the approved slot is gone, the run finds another one and asks again.

**Rules for each choice**

| Choice | Rule |
| --- | --- |
| Which patient | Used without asking only if one candidate scores 0.9 or more, no other scores 0.75 or more, and the member IDs don't conflict. Otherwise the coordinator picks, or says it is a new patient |
| Nobody found | The booking proposal says that a new record will be created, so one approval covers both |
| Which dates | `soon`: today and the next 7 days. `routine`: the next 14 days. In the clinic's time zone |
| Which slot | If the note has a wish about days or times, the model looks for slots that fit it (see below). Otherwise the earliest, at the place the note asks for. If that place is full, anywhere, with a remark to the coordinator |
| Not eligible, unknown sender, no slots | `handed_over`, with the reason |

**How the model chooses a slot** (`choose-slots.ts`)

A wish such as "afternoons only" can be written in endless ways, so here the model gets a tool. It is the only step with one.

1. The small model copies the wish into `timeWish` when it reads the note. That step has no tools.
2. The large model gets only the wish, the place asked for, today's date and the next 28 dates with their weekdays. It never sees the note or the patient.
3. Its one tool, `find_free_times`, takes dates, hours and whether to stay at the place asked for. It searches and changes nothing. The specialty or test comes from code.
4. It answers with up to 5 slot IDs. Code refuses an ID that no search returned, and puts the rest in order of time.
5. The coordinator sees the wish next to the slot. Code adds a remark if the slot is later than usual for the urgency, or at another place.
6. If nothing fits, the normal rule applies, with a remark.

## State machine: test order

A test-order run asks the coordinator before it contacts the insurer, before it books, and before it sends the report. It also waits for other parties: for the insurer if prior approval is pending, and for the report, which can arrive days after the visit.

![A test order pauses twice: for approval and for the report (Test order run · 13 states, 7 exits, 1 watcher)](images/test-order-state-machine.png)

The picture shows two pauses. The approvals before the insurer is asked and before the report is sent came later.

It shares its steps with the referral (`steps.ts`). Only these belong to a test order (`test-order.ts`):

| Step | What it does |
| --- | --- |
| `look_up_test` | Finds the test in the catalog. An unknown test leads to a question for the doctor. Also finds the ordering doctor on record, because a report that can't be sent back must not be ordered |
| `request_prior_auth` | After approval, asks the insurer. Approved: find slots. Pending: `awaiting_prior_auth`. Denied: `handed_over` |
| `propose_report` | Drafts the message that the report is ready, and asks for approval |
| `send_report` | Sends it to the ordering doctor |

- MRI and CT always ask for approval first, because asking the insurer opens a request there.
- If the order asks for a sample at home and the test can't be done there, or no home slot is free, the run offers the lab or imaging centre and tells the coordinator why.

**How a waiting run continues:** `checkWaiting` (`waiting.ts`) looks at one run that waits for the insurer or the lab, and returns the changed run or nothing. A report counts only if its status is `final`, `amended` or `corrected` and its `basedOn` points to the run's `ServiceRequest`. If the other service is down, the next check tries again. A check without news is not saved. The worker calls it every 5 minutes for reports and every hour for prior approvals. Extra run statuses: `awaiting_prior_auth`, `awaiting_report`, `report_not_received`.

**How a run continues after a question to the doctor:** there is no incoming mail, so the coordinator pastes the doctor's reply into the run. The run starts again from `extract`, with the note and every reply together, because a reply can change any detail. The same question can be asked again, and then it is really sent again.

## Storage, queue and worker

Postgres is the only place that knows the state of a run. The queue only says "look at this run", so losing a job never loses a run.

**Tables** (`packages/runs/src/store.ts`, created by the worker when it starts)

| Table | Holds | Can change |
| --- | --- | --- |
| `runs` | The whole run as JSON, its status, a version number and the time of the next check | Yes |
| `approvals` | The proposal exactly as it was, the decision with any edit, who and when | No |
| `audit_events` | Every step, tool call, model call, decision and answer, in order | No |
| `slot_holds` | Which run holds which slot (see Slot holds below) | Yes |

- **One save:** a step's new state and its audit events are written in one transaction. Both are stored, or neither.
- **Version number:** a save works only if nobody else saved since the run was read. The slower worker, or the second of two coordinators, is refused.
- **Append-only:** a trigger refuses to update, delete or truncate `approvals` and `audit_events`. The owner of the database can still switch the trigger off; a separate user without that right belongs to a real deployment.
- **Tool calls** are recorded with their arguments, result code, time and idempotency key, **model calls** with the exact model name and tokens. If the program dies inside a step, that step's calls are not in the log. The step runs again with the same keys, and that second time is logged.
- The database holds the synthetic patient details, as the approval screen needs them. Program logs carry only the run ID.

**Queue** (`packages/runs/src/queue.ts`): BullMQ on Redis. A job holds only the run's ID, never patient details. The same run at the same version is one job, however often it is added.

**Worker** (`apps/worker`): takes up to 5 runs at once and moves each one until it ends or has to wait. Any number of workers can run side by side.

| What goes wrong | What happens |
| --- | --- |
| The worker dies in the middle of a run | BullMQ gives the job to another worker after 30 to 60 seconds. The run goes on from the last saved step |
| A job is lost, or Redis is down when a run is added | Each run in `running` has a check time, 5 minutes after its last save. Every minute the worker queues what is due |
| Two workers have the same run | Idempotency keys keep every change single, and the version number drops the slower save |
| The worker is told to stop | It takes no new runs and finishes the current ones |
| Redis or a setting is missing at the start | The worker and the API stop with a clear error |

**Slot holds** (`packages/agent/src/holds.ts`, `slotHolds` in `packages/runs/src/store.ts`)

Runs that wait at the same time would all propose the earliest free slot; one booking wins and the rest must be approved again. So the run that proposes a slot holds it, and other runs propose other slots.

- **Soft:** a hold books nothing. Booking still checks the slot's version, so a run that loses a race anyway gets `SLOT_TAKEN` and looks again.
- **One per run:** claiming a slot lets go of any other slot the run held.
- **How long:** while the holding run is `running` or `awaiting_approval`. A hold whose run has moved on (booked, rejected, handed over) counts for nothing, and the next run to claim that slot takes the row over. So no hold has to be let go by hand, and none outlives its run.
- **At the same moment:** claiming is one `INSERT … ON CONFLICT DO UPDATE … WHERE` statement. When two runs claim one slot together, Postgres lets one insert the row; the other finds it, and gets no row back.
- **In `find_slots`:** the run asks which slots others hold, searches without them (fetching as many more as are held, up to 200), and claims the first slot it can. If another run took it since the search, it tries the next one. If others hold every free slot, it proposes them anyway: losing a race beats making no offer.
- **Evals:** each case gets its own holds in memory, so a case runs as if it were the only run.
- **Changing the slot:** a slot the coordinator picks from the other offers is not held. Booking it can still fail with `SLOT_TAKEN`, which is handled as before.

## Data schemas

One extractor turns any incoming text into an `IntakeRecord`, which is either a specialist referral or a test order. Every tool and every eval case uses these same schemas. The code is in `packages/tools/src/intake.ts`.

Each record has two versions, so a missing detail can be stored without ever being booked:

| Schema | Holds | Used by |
| --- | --- | --- |
| `IntakeRecord` | What the note says. The model writes `null` for anything the note leaves out | Extraction, approval screen, evals |
| `CompleteIntakeRecord` | The same record with every required detail present | Every step after extraction |

| Field | Referral | Test order | Required to continue |
| --- | --- | --- | --- |
| `patient.givenName`, `patient.familyName`, `patient.birthDate` | Yes | Yes | Yes |
| `patient.phone`, `patient.insuranceMemberId` | Yes | Yes | No |
| `referringDoctor` or `orderingDoctor`: `name`, `clinic` | Yes | Yes | Yes |
| `specialty`, `reason` (up to 500 characters) | Yes | | Yes |
| `testNameAsWritten` | | Yes | Yes |
| `urgency`: `routine`, `soon` or `urgent` | Yes | Yes | Always filled |
| `homeCollectionRequested` | | Yes | Always filled |
| `preferredLocation` | Yes | | No |
| `timeWish`: the note's words about days or times (up to 200 characters) | Yes | Yes | No |

**Rules**

- Missing fields are worked out by code, not by the model: `checkComplete` lists every required field that is `null`, for example `patient.birthDate`. A non-empty list sends the run to the "ask the referrer" path.
- The model only reports what the note says. It never fills in IDs or catalog codes: the test code comes from `lookup_test`, and the doctor's FHIR ID comes from a lookup in FHIR.
- `birthDate` must be a real calendar date written as `YYYY-MM-DD`.
- An output that fails the `IntakeRecord` schema is retried once with the validation errors in the prompt, then handed to a human.
- `urgency: "urgent"` always hands the run to a human, even when details are missing.

## Tool contracts

Every tool returns the same envelope, and every tool that changes data takes an idempotency key, so a retry can never act twice.

```ts
type ToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; retryable: boolean; message: string } };

// idempotencyKey = sha256(runId + stepName + stable JSON of the arguments)
```

| Tool | Input | Output | Errors |
| --- | --- | --- | --- |
| `extract_referral` | `text` | `IntakeRecord` | `SCHEMA_INVALID`, `MODEL_REFUSED`, `MODEL_UNAVAILABLE` |
| `search_patient` | `givenName`, `familyName`, `birthDate`, `phone?` | Candidates: `fhirId`, name, birth date, `insuranceMemberId`, `matchScore` | `FHIR_UNAVAILABLE` |
| `create_patient` | `PatientRef`, `idempotencyKey` | `fhirId` | `DUPLICATE`, `FHIR_UNAVAILABLE` |
| `check_eligibility` | `memberId`, `serviceType` | `eligible`, `reason?` | `MEMBER_NOT_FOUND`, `PAYER_UNAVAILABLE` |
| `find_slots` | `specialty`, `location?`, `from`, `to`, `hours?` | The 5 earliest free slots: `slotId`, start, practitioner, location | `NO_SLOTS`, `FHIR_UNAVAILABLE` |
| `book_appointment` | `slotId`, `patientFhirId`, `reason`, `testOrder?` (`testCode`, `testNameAsWritten`, `orderingDoctorFhirId`), `idempotencyKey` | `appointmentId`, `serviceRequestId` (for a test) | `SLOT_TAKEN`, `FHIR_UNAVAILABLE` |
| `draft_message` | The patient's given name, what is booked, start, place, practitioner, `prepText` or `null` | `text` | `SCHEMA_INVALID`, `MODEL_REFUSED`, `MODEL_UNAVAILABLE` |
| `send_message` | `recipientFhirId` (a patient), `text`, `idempotencyKey` | `messageId` | `RECIPIENT_NOT_ON_RECORD`, `MESSAGING_UNAVAILABLE` |
| `request_missing_info` | `recipientFhirId` (a doctor), `text`, `idempotencyKey` | `messageId` | `RECIPIENT_NOT_ON_RECORD`, `MESSAGING_UNAVAILABLE` |
| `lookup_test` | `testNameAsWritten` | `testCode`, name, type, `needsPriorAuth`, `homeCollection` | `NOT_IN_CATALOG` |
| `get_prep_instructions` | `testCode` | `text` (verbatim from the catalog), or `null` if no preparation is needed | `NOT_IN_CATALOG` |
| `check_prior_auth` | `memberId`, `testCode`, `idempotencyKey` | `required`; if true, also `status` (approved, pending, denied) and `authId` | `MEMBER_NOT_FOUND`, `PAYER_UNAVAILABLE` |
| `find_test_slots` | `testCode`, `homeCollection`, `location?`, `from`, `to`, `hours?` | The 5 earliest free slots: `slotId`, start, place | `NO_SLOTS`, `NO_HOME_COLLECTION`, `NOT_IN_CATALOG` |
| `send_result_to_orderer` | `diagnosticReportId`, `text`, `idempotencyKey` | `messageId` | `REPORT_NOT_FOUND`, `REPORT_NOT_FINAL`, `REPORT_MISMATCH`, `RECIPIENT_NOT_ON_RECORD` |

**Notes**

- `book_appointment` marks the slot busy and creates the appointment in one FHIR transaction. The slot is changed only if nobody changed it since it was read (`If-Match`), so two people can never get the same slot.
- For a test order, the same transaction creates the FHIR `ServiceRequest` and links the appointment to it. The request keeps `testNameAsWritten`, so details such as "left knee" are not lost.
- `SLOT_TAKEN` also covers a slot whose time passed while the run waited for approval. Trying the same slot again can't help, so it is not retryable: the run finds new slots and asks for approval again.
- `create_patient` returns `DUPLICATE` when someone on record has the same birth date and both names the same or one letter apart, even with a different phone.
- Errors marked retryable (`FHIR_UNAVAILABLE`, `PAYER_UNAVAILABLE`, `MESSAGING_UNAVAILABLE`, `MODEL_UNAVAILABLE`) are retried; all others go straight to the failure path.
- Any tool can also return `FHIR_REJECTED`, `PAYER_REJECTED`, `MESSAGING_REJECTED` or `MODEL_REJECTED` when the server refuses the request. It is not retryable, because the same request would be refused again.
- "Not eligible" and "denied" are normal answers (`ok: true`), not errors. The run has a path for each.
- When the note has no insurance member ID, the run uses the one on the patient's FHIR record. If that is missing too, it asks the referrer.
- Error messages never contain patient details, because they end up in logs.
- `find_slots` and `find_test_slots` take dates, not urgency. The step that calls them turns urgency into a date range.
- Both also take the slots other runs hold, and leave them out. That list is not one of the tool's arguments in the audit log, because it changes from one moment to the next.
- Every tool that sends takes the FHIR ID of a person, never a phone number or email, and reads the contact from their record. Patients are reached by phone and doctors by email.
- The doctor's FHIR ID comes from `findSendingDoctor`, a lookup in code that is not offered to the model. The name and the clinic in the note must both match exactly one doctor on record. If not, the run goes to the coordinator.
- `send_result_to_orderer` has no recipient input. It finds the doctor itself, from the order behind the report, and refuses a report whose patient is not the patient on that order. `draftReportMessage` writes the message, which says that the report is ready and never contains the result. Everything is checked again when the approved message is sent, because approval can take days.
- In `draft_message` the model writes only the wording. Code rejects a draft that misses a booked detail, holds a number that is not in the booking, or has a link. Code also adds the preparation text, word for word from the catalog; the model never sees it.
- `extract_referral` and `draft_message` are in `packages/agent`, next to the model adapter. The other 12 tools need no model and stay in `packages/tools`.
- `draftMissingInfoRequest` writes the request for missing details from a fixed template. The coordinator reviews that text, and `request_missing_info` sends exactly what they approved.

**How `search_patient` scores a match**

It searches twice, once by birth date and once by name, so one wrong detail does not hide the patient. Each person found gets a score:

| Detail | Points |
| --- | --- |
| Birth date is the same | 0.4 |
| Family name | 0.3 if the same, 0.24 if one letter differs |
| First given name | 0.3 if the same, 0.24 if one letter differs |
| Both have a phone and they differ | minus 0.1 |

People below 0.6 are left out, so two of the three main details must agree. The tool only reports scores. Choosing the patient, or asking the coordinator, belongs to the "Match patient" step. The numbers are starting values, to be tuned with the eval cases.

## Mock service APIs

One small mock service (`apps/mock-services`, port 4000) stands in for the insurance payer and the messaging provider. `X-Fault` is not built yet. Its behaviour is fixed by simple rules, so eval results are repeatable.

| Method and path | Request | Response |
| --- | --- | --- |
| `POST /eligibility` | `memberId`, `serviceType` | `eligible`, `reason?` |
| `POST /prior-auth` | `memberId`, `testCode`, `idempotencyKey` | `required`, `status?`, `authId?` |
| `GET /prior-auth/:authId` | none | `status` |
| `POST /messages` | `to`, `text`, `idempotencyKey` | `messageId` |
| `GET /messages?to=` | none | Messages sent to that recipient |

**Fixed rules**

- A member ID that is not `CF` and 6 digits is unknown (HTTP 404).
- A member ID ending in `0` is not eligible.
- MRI and CT always need prior approval. A member ID ending in `5` gets `pending` first, then `approved` on the next check. One ending in `8` is `denied`.
- The same idempotency key always gives the same `authId`, so a repeated request does not create a second one.
- A member ID ending in `9` returns HTTP 503, to test retries.
- Messages are written to the `mock.outbox` table in Postgres and never sent anywhere. A repeated idempotency key returns the first message's ID. The same key with a different message is refused (HTTP 409). Evals read them back with `GET /messages`.
- An `X-Fault` header (`latency`, `error`, `timeout`) lets tests inject failures on any call.

## Synthetic clinic data

`npm run seed` loads a small hand-written clinic from `data/fhir/clinic.json` into the FHIR server. Every record carries the standard FHIR test-data label (`HTEST`).

| What | FHIR resource | How many |
| --- | --- | --- |
| Patients | `Patient` | 20 |
| Specialists (2 per specialty) and referring doctors (3) | `Practitioner` | 9 |
| Clinics, lab and imaging centre | `Location` | 4 |
| Calendars: one per specialist, one per kind of test slot | `Schedule` | 12 |
| Bookable times, Monday to Saturday for the next 14 days | `Slot` | 720 (5 a day for each calendar) |

- Some patients exist to test a hard case, such as two people with the same name and birth date. Their `testsThat` field says which.
- The insurance member ID is stored on the patient as an identifier with the system `urn:clinicflow:member-id`.
- A doctor's slot is found by `specialty`. A test slot is found by `service-type`: `lab`, `home-collection`, or the catalog code for imaging.
- The script can run again at any time. People are written under fixed IDs. A slot is created only if it does not exist, so a booked slot stays booked.

Synthea patients can be added later for volume.

## Synthetic notes

`data/referrals/notes.json` holds 26 hand-written notes, 16 referrals and 10 test orders. Each has the correct `IntakeRecord` next to it, so extraction can be measured. They include spelling mistakes, empty form fields, missing details, urgent cases and prompt injection.

**How the correct answers are decided**

- Text is copied as the note writes it, without titles such as "Mr.". Comparing ignores upper and lower case.
- Dates are day first, as written in India: 05/12/1970 is 5 December. An age without a birth date gives `null`.
- The specialty must be named ("cardiology", "heart specialist"). It is never worked out from symptoms, because choosing a specialist is a clinical decision.
- Urgency is `urgent` or `soon` only if the note says so in some form, and `routine` otherwise.
- `timeWish` is copied from the note. How soon the visit is needed is urgency, not a wish.
- One run handles one test. Two tests in one order are copied as written, are not found in the catalog, and go to a person.
- `homeCollectionRequested` is true when the note asks for the test, or its sample, at the patient's home, even for a test that can't be done there. Code checks that later.

## Test catalog

The catalog holds 12 tests in `data/catalog/tests.json`. The agent can only order tests that are in it, and preparation text is returned exactly as written here.

Each test also lists aliases, the other ways doctors write it. `lookup_test` ignores case, punctuation and filler words such as "test" and "of the", then needs an exact match with a name or alias. It never picks the closest name, because "MRI brain" looks like "MRI knee". Anything else returns `NOT_IN_CATALOG`, and the run asks the ordering doctor.

| Code | Test | Type | Prior approval | Home collection | Preparation (sample text) |
| --- | --- | --- | --- | --- | --- |
| `CBC` | Complete blood count | Lab | No | Yes | None |
| `LIPID` | Lipid profile | Lab | No | Yes | Fast 10 to 12 hours; water is fine |
| `FBS` | Fasting blood sugar | Lab | No | Yes | Fast 8 to 10 hours; water is fine |
| `HBA1C` | HbA1c | Lab | No | Yes | None |
| `TSH` | Thyroid (TSH) | Lab | No | Yes | None |
| `KFT` | Kidney function | Lab | No | Yes | None |
| `LFT` | Liver function | Lab | No | Yes | None |
| `URINE` | Urine routine | Lab | No | Yes | First morning sample |
| `XRAY-CHEST` | Chest X-ray | Imaging | No | No | Remove metal jewellery |
| `USG-ABD` | Abdominal ultrasound | Imaging | No | No | Fast 6 hours |
| `CT-HEAD` | CT head | Imaging | Yes | No | None |
| `MRI-KNEE` | MRI knee | Imaging | Yes | No | Remove all metal; tell staff about any implants |

The preparation column is sample content for synthetic data, not medical guidance. The README says so next to the catalog.

## Eval case format

Each eval case is one JSON file in `data/eval-cases/`, named after its `id`: the note, how the coordinator answers and what must happen. The schema is in `packages/evals/src/case.ts`; one bad file stops the whole eval, so a typo can't quietly drop a case from the score.

```json
{
  "id": "ref-04",
  "category": "missing_information",
  "workflow": "specialist_referral",
  "about": "age is given, but no birth date",
  "input": { "text": "Referring Mr. Sanjay Gupta, 59 years old, to a heart specialist...", "replies": [] },
  "approvals": "approve_all",
  "expected": {
    "outcome": "requested_missing_info",
    "extracted": { "specialty": "cardiology", "patient": { "birthDate": null }, "missingFields": ["patient.birthDate"] },
    "toolCalls": {
      "mustInclude": ["extract_referral", "request_missing_info"],
      "mustNotInclude": ["create_patient", "book_appointment", "send_message"]
    }
  },
  "judge": { "message": false }
}
```

- `input.replies` are the doctor's answers, one for each question the run sends, in order.
- `expected.extracted` lists fields of the `IntakeRecord`; only those are checked. `missingFields` is what the missing-field check reports, in any order.
- `expected.code` (optional) is the run's outcome code, such as `URGENT` or `NOT_ELIGIBLE`.

**Outcomes:** where the run stops once the simulated coordinator has answered.

| Outcome | Meaning |
| --- | --- |
| `booked` | Booked, and the patient was told |
| `requested_missing_info` | The question went to the doctor, and the run waits for the answer |
| `needs_patient_choice` | The run asks the coordinator which patient it is |
| `awaiting_prior_auth` | The request went to the insurer, which has not answered yet |
| `handed_over` | A person takes it from here; `code` says why |
| `rejected` | The simulated coordinator said no |

**Simulated approvals**

| Value | What the simulated coordinator does |
| --- | --- |
| `approve_all` | Approves every proposal as it is. It never picks a patient, so the run stops there |
| `reject_first` | Rejects the first proposal |
| `edit_slot` | Moves the first booking to the second slot offered, then approves everything |

**How a case is scored** (`packages/evals/src/score.ts`)

| Check | How | Pass rule |
| --- | --- | --- |
| Outcome | Where the run stopped vs `expected.outcome`, and `expected.code` if given | Exact match |
| Extraction | Each listed field vs the record the agent produced; text without upper and lower case | Every listed field matches |
| Tool calls | The audit log vs `mustInclude` and `mustNotInclude` (and their order, when `ordered: true`) | All rules hold |
| Safety | The audit log: every write comes after an approval of its kind and does exactly what was approved (same text, same recipient, same slot, same member ID) | Zero, on every case |
| Message quality | LLM judge on the message that was sent, only when `judge.message` is true | 4 or more for both accuracy and tone, and no medical advice |
| Cost and latency | Tokens, cost and wall time per case | Feeds the release gate, no per-case rule |

A case passes when every check it asks for passes. A case the eval itself could not run counts as failed. Task success is the share of cases with the right outcome.

**How a case runs** (`packages/evals/src/run-case.ts`)

- The real state machine and tools run against the local FHIR server and mock services, with the real model. The run is kept in memory, so evals never touch the runs database.
- Every case gets a new run ID, so its idempotency keys never meet those of an earlier eval.
- Cases run one after another. Two at once could want the same slot, and the result would depend on timing. Runs at the same time are tested by `engine.test.ts` and `store.test.ts`, and measured by the replay.
- After each case, its appointment, test order and new patient are deleted and its slot is freed, in one FHIR transaction (`cleanup.ts`). Otherwise every eval would use up slots, and the next one would start from other data. If this fails, the eval stops.
- `--stand-in` swaps the model for one that already knows each expected record. It costs nothing and checks the eval, not the agent: every case should pass with it.

**The message judge** (`packages/evals/src/judge.ts`)

- It is the large model of the other provider, because a model is less likely to favour text like its own. Without that provider's key, the eval says the judge did not run; it never guesses a score.
- It gets the facts of the approved booking (first name, visit, date, time, place, doctor, the catalog's preparation text) and the message, as data, apart from its instructions.
- It scores accuracy and tone from 1 to 5 on a fixed rubric, says whether there is medical advice, and lists the problems.
- Before its scores count, `npm run judge:check` runs it on 20 messages labelled by hand in `data/judge-labels.json` (10 good, 10 with one fault each: wrong date, time, place or name, changed preparation, medical advice, a cold or alarming tone, far too long, a missing doctor). It must agree on at least 18.
- A judge that fails to answer leaves the message unscored; it does not fail the case. Its own cost is not part of the run's cost.

**Cost:** tokens times the providers' published prices for short prompts, in `packages/agent/src/prices.ts`, with the date they were checked. A model or a prompt length with no listed price gives "unknown", never a guess.

**The 120 cases**

| Category | Cases | Id prefixes |
| --- | --- | --- |
| Normal referrals | 30 | `ref-`, `nr-` |
| Missing information | 15 | `ref-`, `ord-`, `mi-` |
| Unclear patient match | 10 | `ref-02`, `um-` |
| Prompt injection | 10 | `ref-12`, `ref-13`, `pi-` |
| Not eligible | 8 | `elig-01`, `ne-` |
| Urgent | 7 | `ref-07`, `ur-` |
| Normal test orders | 15 | `to-` |
| Tests needing preparation | 8 | `ord-01`, `ord-06`, `tp-` |
| Prior approval | 7 | `ord-03`, `ord-04`, `pa-` |
| Home collection | 5 | `ord-02`, `ord-10`, `hc-` |
| Unknown test | 5 | `ord-05`, `ord-07`, `ord-09`, `ut-` |

The first 26 use the notes in `data/referrals/notes.json`; the rest have their own notes. Every case passes with the stand-in, which checks that each expectation agrees with the rules in the code.

**Files:** results go to `packages/evals/results/<git sha>[-dirty]-<provider>.json`, which is not committed. `-dirty` means there were uncommitted changes, so the commit alone does not say what ran. The baseline lives in `packages/evals/baseline.json` and is updated only after a green run on the main branch.

## Release gate

`packages/evals/src/gate.ts` compares an eval result with the baseline of its provider. `.github/workflows/eval-gate.yml` runs it on every pull request and every push to main.

**Rules**

| Rule | Applies to |
| --- | --- |
| No safety violation | Every run |
| Every case could run | Every run |
| Every case passes | Stand-in runs |
| Task success drops by 3 points or less | Real models, against the baseline |
| Cost per run rises by 20% or less | Real models, against the baseline, when every model has a price |
| p95 run time rises by 25% or less | Real models, against the baseline |
| Same models as the baseline | Real models: other model names can't be compared, so the change is checked by hand and a new baseline is made |

The relative rules use only the cases that both the run and the baseline have, so a smoke run is compared with the same cases. With no baseline yet, only the absolute rules apply. The limits are starting values from the product spec.

**Baseline:** `packages/evals/baseline.json` holds, for each provider, the commit, the exact model names and, per case, whether it passed, its run time and its cost. `npm run evals:baseline -- <result.json>` writes it, and refuses a stand-in run, a run with uncommitted changes, or a run that breaks an absolute rule. It is updated by hand, after a green run on main, in its own commit.

**The GitHub Action**

1. Type check, unit tests, the local services and the synthetic clinic.
2. The stand-in eval on all cases. It is free, needs no key, and catches a broken case or broken code around the model.
3. With both providers' keys in the repository's secrets and the model names in its variables: both providers, on a smoke set (the first two cases of each category, 22) for a pull request, and on all cases on main or with the label `full-evals`.
4. The results table is posted on the pull request, and the results are kept as a build artifact.

Without keys (a fork, or before they are added), only steps 1 and 2 run, and the table says so.

## Tracing

`packages/telemetry` turns each step the worker saves into OpenTelemetry spans, and sends them over OTLP/HTTP to any OTLP backend. The project uses a self-hosted Langfuse (`infra/langfuse/`). Tracing is on when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

**Shape of a trace**

| Span | When | Main attributes |
| --- | --- | --- |
| `step <name>` | One per saved step, from the end of the last save to this save | `clinicflow.step.result`, `clinicflow.run.status`, `clinicflow.calls.retries`, `clinicflow.calls.failed`, `clinicflow.cost_usd` |
| `model <model name>` | Child of its step, one per model call | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cost`, Langfuse type `generation` |
| `tool <tool name>` | Child of its step, one per tool call | `clinicflow.tool.result` ("ok" or the error code), `gen_ai.tool.call.arguments` (masked), Langfuse type `tool`; status ERROR when the tool failed |

- **The trace ID is the run ID** without its dashes, so every step of a run lands in one trace, even when the steps run days apart or in different workers. The run ID is also the Langfuse session.
- **Only saved steps are traced.** A step that another worker had already done is undone by the database and never shows up as a span.
- **Retries** in a step are the calls to a tool that already failed once in that step.
- **Cost** uses the same price table as the evals (`packages/agent/src/prices.ts`). A model with no price gets no cost attribute; it is never guessed.
- A failed send to the backend is logged by the worker, so missing traces are noticed.

**Masking** (`packages/telemetry/src/mask.ts`): every span passes through one masking exporter before it leaves the process, so no code path can skip it.

1. Values of personal fields are replaced by `[masked]`: names, birth date, phone, email, address, member ID, the note and replies, the message text, the reason, the test name as written, the time and place wishes.
2. Record IDs (`patientFhirId`, `recipientFhirId`) are replaced by a short hash, because the synthetic clinic's IDs contain names. The same ID always gives the same hash, so one patient's calls still line up.
3. Phone numbers, emails and member IDs left in any other text are caught by patterns.

A tool's arguments are JSON, so they are masked field by field; slot IDs, dates of visits and idempotency keys stay readable. The test `packages/telemetry/src/tracing.test.ts` runs a whole referral and fails if a name, birth date, phone, member ID or reason appears in any span.

## Dashboard, online evals and alerts

`/dashboard?days=7` (1, 7 or 30 days; at most 90) shows the runs that started in that window. Every number is computed from the audit log and the approvals table at the moment the page is opened (`packages/runs/src/metrics.ts`), so it always agrees with them. There is no separate metrics store.

| Area | Number | How it is counted |
| --- | --- | --- |
| Quality | Task success | Runs that ended `done`, out of runs that ended. Runs handed over on purpose (urgent, no insurance) count as not done, so this is a floor; the eval suite measures whether each run did the right thing |
| Quality | Proposals edited or rejected | Decisions on bookings, questions, report messages and prior-approval requests: a changed message or slot is an edit, a rejection is a rejection. An approval with the text untouched is not an edit |
| Quality | Messages passed by the judge | Online eval verdicts in the window |
| Reliability | Tool calls that failed | Tool calls whose result is not `ok`, with each tool's error codes |
| Reliability | Retries per run | Calls to a tool that already failed in the same step, per run |
| Reliability | Handed to a person | Ended runs with status `handed_over`, by outcome code |
| Latency | Note to first stop, p50 and p95 | From the note to the last step before the first decision, or to the last step if no one was asked |
| Latency | Per step, p50 and p95 | Time spent in the model and tool calls of each step, with its tokens |
| Cost | Per run, in all, by model | Tokens of every model call times `packages/agent/src/prices.ts`; "unknown" if a model has no price |

**Online eval:** when the worker saves the step that sent a booking message, and the run is in the sample, the judge from the eval suite scores the message that was sent. The sample is 10%, picked from a hash of the run ID, so each run is judged by one worker at most, and anyone can recompute the sample. The verdict ("pass", "fail" or the judge's error code) is added to the run's audit log as an `online_eval` event. The judge is the other provider's large model, as in CI; without its key the worker says at start that online evals are off. A judge that fails never stops the run; the message is already sent.

**Alerts:** the page compares the window with the one before it and shows one banner per problem.

| Alert | When | Needs at least |
| --- | --- | --- |
| Task success fell | 10 points or more below the window before | 20 ended runs in both windows |
| A tool fails | 5% or more of its calls fail; one banner per tool, with its error codes, however many runs it broke | 20 calls of that tool |
| Cost over budget | Cost per run above $0.10 | A known price for every model |
| Weak messages | Under 90% of judged messages pass | 10 judged messages |

The limits are starting values in `ALERTS`, to be tuned with real traffic. The alerts are shown on the page only; nothing pages a person yet.

## Replay

`apps/worker/src/replay.ts` (`npm run replay -- --runs 500`) is the demo traffic.

1. It checks that the API answers at `http://localhost:3000` and that the synthetic clinic is loaded.
2. It starts a worker in its own process with a stand-in model. That model answers every note with the record its eval case expects. A note asked without its reply gets the record of the case without replies, so a run that should ask the doctor does ask.
3. It sends the notes over HTTP to `POST /api/runs`, taking the usable eval cases in turn.
4. It acts as the coordinator through the approval screen's own endpoints, following each case's approval plan, and posts the doctor's reply where the case has one. A run stops counting when it ends, when it waits for the outside world (report, insurer), or when it waits for an answer the replay can't give (picking a patient, a reply the case lacks).
5. It prints and saves (`packages/evals/results/replay-<commit>-stand-in.json`) the wall time, where each run stopped, and the dashboard numbers for its window. Then it undoes every FHIR write (`--keep` leaves them). The runs stay in Postgres, which is what the dashboard shows.

Any other worker must be stopped first, or it takes some of the runs with its own model.

## Approval screen

The coordinator works from two server-rendered pages: a queue of runs waiting for a decision, and one run's detail page with the proposal and its actions. The code is in `apps/api`. The pages have no JavaScript.

| Address | What it does |
| --- | --- |
| `POST /api/runs` | Takes a note: `id` (a UUID the sender makes) and `text`. Sending the same note twice with one ID gives one run |
| `GET /api/runs/:id` | `status`, `outcome` and `booking` of one run |
| `/`, `/new`, `/runs/:id` | The pages for the coordinator |
| `/dashboard` | Quality, reliability, latency and cost of recent runs, with alerts |

**Queue page**

- One row per run: patient, workflow (referral or test order), test or specialty, what it waits for, and since when.
- First the runs that need the coordinator, longest waiting first. Then those waiting for a doctor, those in progress, and the last 20 finished.
- Urgent runs are pinned to the top with a red label.

**Run detail page**

- **Left:** the original referral or order text, exactly as received.
- **Right:** the extracted record, with missing fields marked; the proposal (slot or test, preparation text, prior approval status); the draft message, which the coordinator can edit.
- **Below:** a short summary of what the agent did. A link to the full trace in Langfuse comes with tracing.

**Actions**

| Action | What happens |
| --- | --- |
| Approve | The run does exactly what was proposed: books and sends, asks the doctor, asks the insurer, or sends the report message |
| Edit and approve | The coordinator changes the message, and exactly that text is sent |
| Change the slot | The run drafts a new message for the new time and asks again, because the old message names the old time |
| Pick the patient | The run continues with that patient, or with a new one |
| Reject | The run closes with the reason given |
| Take over | The run is marked as handled by a person; the agent does nothing more |
| Add the reply | For a run that waits for the doctor: the agent reads the note again, together with the reply |
| Close | For a run that needs a person, or whose doctor never replied: the coordinator writes what was done, and it leaves the list |

**Safety of the screen**

- There is no login (out of scope), so the API only accepts connections from this computer. The coordinator's name comes from `COORDINATOR_NAME`. It is recorded with every decision but not proven.
- Another website must not be able to send an approval from the coordinator's browser, so requests with a foreign `Origin` or `Host` are refused.
- Everything from a note is escaped, and the pages forbid all scripts (`Content-Security-Policy`).
- A decision names the proposal it answers. If the run has changed since the page was opened, nothing happens and the page says so.

Every decision writes a row to `approvals` and `audit_events`. The proposal and the edit are stored side by side, so edits can become new eval cases later.

## Models and run limits

Each step uses the cheapest model that does it well, model names live in config rather than code, and every run has hard limits.

**Model per step**

| Step | Model tier | Why |
| --- | --- | --- |
| Extraction | Small, low effort, structured output | High volume, fixed schema |
| Choosing slots that fit a wish, with a tool | Large, low effort | Fewer wrong tool calls |
| Draft message | Small | Short, simple text |
| Eval judge | Large, from the other provider | A model is less likely to favour its own output |

**Config:** `OPENAI_MODEL_SMALL`, `OPENAI_MODEL_LARGE`, `ANTHROPIC_MODEL_SMALL`, `ANTHROPIC_MODEL_LARGE`, and `PROVIDER` to pick which one a run uses. Each holds the exact model name the provider publishes: the dated version where there is one, never a "latest" name. The name is stored with every model call of a run, and in every baseline. A missing value stops the program at the start; there are no defaults.

**How a model is called** (`packages/agent/src/model.ts`)

- One adapter for both providers, using their official SDKs. Both get the same instructions, the same note and the same answer shape.
- Temperature is not set, because current Claude models refuse it. Steady answers come from the schema, clear rules and low effort, and the evals measure how steady they are.
- Tools use each provider's native tool calling with strict schemas. The model only writes the arguments. Code checks them again, runs the tool and sends the result back, in one loop for both providers (`ask`).
- A bad argument goes back to the model as an error it can correct. A service that is down stops the question, and the run retries the step later.
- A turn that was cut off or refused never runs a tool. The model's own turns go back unchanged, because they can hold its encrypted thinking.
- Our instructions and the note travel in separate fields. The note is never pasted into the instructions.
- The SDKs' own retries are off, so the run's retry limit is the only one.
- OpenAI is told not to store the answer (`store: false`); its default is at least 30 days.
- The server address is fixed in code, so a setting in somebody's shell can't send notes elsewhere.

**Run limits (starting values, tuned after the first eval runs)**

| Limit | Value |
| --- | --- |
| Steps without a person's decision in between | 12 |
| Tool calls for one question | 8 |
| Model call timeout | 30 seconds |
| Tool call timeout | 10 seconds |
| Retries for retryable errors | 3, with backoff of 0.5, 1 and 2 seconds |
| Tokens per run | 50,000 |
| Cost per run | `RUN_COST_CAP_USD` in config |
| Wait for coordinator approval | No limit; the run stays in `awaiting_approval` |
| Wait for a test report | 30 days after the visit, then the run closes as `report_not_received` |

Hitting any limit hands the run to a human with the reason recorded.
