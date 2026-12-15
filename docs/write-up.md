# ClinicFlow: what was built, what was measured, what broke

ClinicFlow is an LLM agent that turns a doctor's referral or test order into a booked visit, with a person approving every write. This write-up covers the evidence so far: the eval suite, a 500-run replay through the whole system, and tracing. Every number below was measured on 15 December 2026 on one laptop, against the local services in `infra/`. Nothing is estimated.

## Not measured yet

No real model has run. The project needs personal OpenAI and Anthropic keys, and they are not set up yet. So:

- Every eval and replay number here comes from a **stand-in model** that already knows each note's correct answer, answers in 0 ms and costs nothing. It tests everything around the model: the state machine, the tools, the services, the queue, the approvals, the scorers.
- Extraction accuracy, message quality, cost per run and model latency with real models are still open. The README's results table says so.

## The eval suite

120 cases in 11 categories, as the product spec asks: normal referrals, missing information, unclear patient match, prompt injection, not eligible, urgent, normal test orders, tests that need preparation, prior approval, home collection, unknown test.

**With the stand-in, all 120 pass**: task success, extraction and tool-call rules at 100%, 0 safety violations, and the FHIR server back to its starting state after the run (0 appointments, 0 orders, 20 patients, 0 busy slots, before and after).

That proves the cases agree with the code. It does not prove the labels are right, because the stand-in repeats them. 90 of the cases were drafted by AI helpers from one written brief, so they are waiting for a hand check (listed in the private study notes).

### What the evals caught

To check that the eval can fail, the agent was broken on purpose six times, on the first 30 cases. Each break was caught. The code was restored after each one.

| Deliberate break | What the eval reported |
| --- | --- |
| An urgent note is not handed to a person | The two urgent cases failed |
| The message is changed after the coordinator approved it | Task success stayed at 100%, and 15 safety violations were reported |
| A booking is made without asking | 33 safety violations, 16 cases failed |
| Patient matching is made too strict | The fuzzy-match case failed |
| The prior-approval request is skipped | Both prior-approval cases failed |
| The message goes to the wrong patient | 15 cases failed on the safety check |

The second row shows why the safety check is separate from task success. A run that ends "booked" can still have done something the coordinator never approved.

### Mistakes found while building the cases

- **A wrong expectation, found by a case-writing helper.** The case `ref-04-replied` said the agent must never call `request_missing_info`. But a real agent first reads the note without the doctor's reply, so it must ask. Only the stand-in, which already knows the answer, never asks. Fixed: the tool is in neither list now.
- **An unclear labelling rule.** A test-order case asked for an X-ray at home. One rule said "home collection requested" means the note asks for it; another could be read as "only for tests that can be done at home". The rule was made explicit: the extractor records what the note asks for, and code checks later whether the test can be done at home.

## The 500-run replay

`npm run replay -- --runs 500` sends 500 notes (the 120 cases in turn) through the real API over HTTP. Each note goes into Postgres and onto the Redis queue. A worker with 5 parallel jobs and the stand-in model picks it up. The script acts as the coordinator through the same HTTP endpoints as the approval screen, using each case's approval plan (approve, reject the first proposal, or change the slot), and posts the doctor's reply where the case has one. At the end, every FHIR write is undone.

| Number | Value |
| --- | --- |
| Runs | 500, all through the API, the queue and the worker |
| Wall time | 71 s (422 runs a minute); sending all 500 notes took 1 s |
| Note to first stop, p50 and p95 | 2.0 s and 3.4 s (until a person is asked, or the run ends) |
| Tool calls | 22,978, of which 5,708 failed |
| FHIR writes undone afterwards | 232 runs; the FHIR server was back to its starting state |

Where the runs stopped:

| Runs | Where |
| --- | --- |
| 145 | Handed to a person: not eligible 40, urgent 36, no slots 27, duplicate patient 21, prior approval denied 12, unknown sender 9 |
| 125 | Done: booked and confirmed |
| 107 | Booked, waiting for the lab report (test orders) |
| 71 | Waiting for the doctor's reply: the case has no reply |
| 40 | Waiting for the coordinator to pick the patient: the simulated coordinator never does |
| 8 | Waiting for the insurer's prior-approval answer |
| 4 | Rejected by the coordinator |

![The dashboard after the first replays, before the fix below; it covers both replays of that day, 530 runs](images/dashboard-replay.jpg)

### Finding 1: runs fight over the same slot (fixed)

**Proven.** In the 500-run replay, `book_appointment` failed 5,525 times with `SLOT_TAKEN`. The audit log of that day's two replays (a first check of 30 runs, then the 500) shows the pattern:

- 254 runs hit it, one run 60 times, and the median run that hit it 17 times.
- One slot made 85 runs fail.
- One run tried slots 1406, 1407, 1408 and on, one after another, and lost every one.

**Why:** every waiting run proposes the earliest free slot. Runs that find slots at about the same time all propose the same one. The coordinator approves them all; one booking wins; the rest get `SLOT_TAKEN`, look again, and all propose the next slot. With K runs waiting for one specialty, the last one goes round about K times. The code is safe: nothing is double-booked, because booking checks the slot's version. But every lost round costs the coordinator another approval. That is also why the replay counted 5,901 coordinator decisions for 500 runs.

**First suspect, ruled out:** HAPI FHIR reuses search results for a while. A probe showed it: after a slot was set to busy, a plain search for free slots still returned it, and a search with `Cache-Control: no-cache` did not. But the agent's FHIR client already sends `no-cache` on every search, so the cache is not the cause.

**Inferred, not measured:** with a real coordinator approving at human speed, fewer runs would race at the same moment. But proposals made within the same minute would still name the same slot.

**The fix: a soft hold.** The run that proposes a slot holds it, and other runs propose other slots. The hold books nothing, so booking still checks the slot. A run holds one slot, for as long as it works on it or waits for approval; after that, the hold counts for nothing. Claiming is one Postgres statement, so two runs claiming one slot at the same moment can't both get it. If others hold every free slot, the run proposes them anyway. Details are in the [technical design](technical-design.md#storage-queue-and-worker).

**Tests:**
- Two runs started together propose different slots, and both are booked.
- Two claims of one slot at the same moment: Postgres lets only one have it.
- With the hold turned off, the first test fails.

**The same 500-run replay after the fix:**

| Number | Before | After |
| --- | --- | --- |
| `SLOT_TAKEN` | 5,525 | 91 |
| Tool calls | 22,978 | 3,086 |
| Coordinator decisions | 5,901 | 467 |
| Retries per run | 0.23 | 0.018 |
| Wall time | 71 s | 8 s |
| Note to first stop, p50 and p95 | 2.0 s and 3.4 s | 2.3 s and 4.3 s |
| `find_slots` step, p50 and p95 | 11 ms and 27 ms | 18 ms and 63 ms |
| Where the runs stopped | as in the table above | the same count in every row |

**Why 91 are left (proven):** the synthetic clinic has 60 free lab slots. The replay booked exactly 60 lab tests, and 27 more found none and went to a person, as before. Near the end, other runs held every free lab slot, so runs proposed held slots, as designed, and some lost. That is a full calendar, not the race.

**The slower search (inferred, not measured apart):** each search now makes two extra Postgres queries, and asks FHIR for up to 200 slots instead of 5. That costs a few milliseconds per search. It would matter with many more waiting runs; asking FHIR for the next page only when held slots fill the first one would fix it.

### Finding 2: the same new patient sent twice at once

**Proven.** 21 runs were handed over with `DUPLICATE`. The replay sends each case about four times, and some cases are new patients. When two runs of the same note match at the same moment, both find no patient, both propose creating one, and the second `create_patient` is refused. Handing the run to a person is the safe answer: no duplicate patient record was created. The repeats are an artefact of the replay, but a referral sent twice by a busy clinic is not.

### Finding 3: an alert for a correct answer

**Proven.** The dashboard raised an alert for `lookup_test` (20 `NOT_IN_CATALOG` in 202 calls). Those are the unknown-test cases, and "not in the catalog" is the correct answer for them. The tool-error alert should count only faults (a service down or refusing, a conflict, an unexpected error), not answers that are part of the workflow. Until that is split, the alert rule will cause alert fatigue.

## Tracing

Every step the worker saves becomes OpenTelemetry spans: one trace per run, with the run ID as trace ID, a span per step, and child spans per model and tool call. The spans carry tokens, cost, timing, result and retries. They go over OTLP to a self-hosted Langfuse (`npm run langfuse:up`).

**Checked live:** a test referral sent 16 spans, read back from Langfuse's API. Model calls showed as generations with their tokens and cost, and the tool arguments arrived masked (names, birth date, phone, member ID, message text). Patient record IDs arrived as short hashes. A test searches every span of a whole run for personal data. With masking turned off on purpose, that test failed.

## What comes next

1. Real-model runs on both providers: `npm run evals`, then `npm run judge:check`, then the first baseline.
2. Alerts that count only faults (finding 3).
3. A hand check of the 90 helper-drafted cases.
