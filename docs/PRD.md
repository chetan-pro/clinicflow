# ClinicFlow: Product Requirements Document (PRD)

## Overview and goals

This PRD states what ClinicFlow must do for its users and how well, as numbered requirements traced to the BRD. The design and engineering detail lives in the [product spec](product-spec.md) and the [technical design](technical-design.md).

**Product goals**

1. A coordinator handles a referral or test order by reviewing a ready proposal, not by doing the work.
2. Nothing is booked, changed or sent without the coordinator's approval.
3. Every run ends in a clear state, and every test report reaches its doctor.
4. Quality, speed and cost are measured on every release and every run.

## Personas

Three personas shape the product; the coordinator is the one it is designed around.

| Persona | Goal | Pain today | What ClinicFlow gives them |
| --- | --- | --- | --- |
| **Priya, front-desk coordinator** | Get every patient booked correctly and quickly | Retyping referrals, chasing missing details, calling payers | A ready proposal to approve, edit or reject |
| **Dr. Mehta, referring or ordering doctor** | Patient seen soon; results back in hand | No idea if a referral was acted on; reports go missing | A request when details are missing; the report sent to them |
| **Rahul, patient** | Know when and where to go, and how to prepare | Late calls, unclear preparation, rebooked tests | One clear confirmation with the right preparation |

The names are illustrative.

## User stories

Twelve user stories cover both workflows; each has acceptance criteria that an eval case or test can check.

| ID | As a… I want… so that… | Acceptance criteria |
| --- | --- | --- |
| US-1 | As a coordinator, I want referral details extracted automatically, so that I don't retype them | Patient, reason, specialty, urgency and insurance appear in a structured form; missing fields are marked, never guessed |
| US-2 | As a coordinator, I want the right patient found for me, so that records aren't duplicated | One clear match is used; two or more possible matches are shown for me to pick; a new record is only created after my approval |
| US-3 | As a coordinator, I want insurance checked before a booking is proposed, so that visits aren't cancelled | Every proposal shows eligibility; an ineligible patient gets no proposal, and the reason is recorded |
| US-4 | As a coordinator, I want matching slots proposed, so that I don't search the calendar | The proposal matches specialty or test, urgency and location; no proposal uses a taken slot |
| US-5 | As a coordinator, I want to approve, edit or reject each proposal, so that I stay in control | Nothing is booked or sent before I approve; my edits are used exactly; a rejection closes the run with my reason |
| US-6 | As a coordinator, I want urgent cases sent straight to me, so that nothing urgent waits on the AI | Urgent runs skip automation and are pinned at the top of my queue |
| US-7 | As a referring doctor, I want to be asked when details are missing, so that my patient isn't silently dropped | A request listing the missing fields goes to me after coordinator approval |
| US-8 | As a patient, I want one clear confirmation, so that I know where and when to go | The message has the date, time, place and, for tests, the preparation from the catalog |
| US-9 | As a coordinator, I want prior approval requested for costly tests, so that tests aren't refused at the door | MRI and CT orders request prior approval before slots are proposed; pending holds the run; denied closes it |
| US-10 | As a coordinator, I want home collection offered when the order asks for it, so that the patient doesn't travel | Home-collection slots are offered only for tests that allow it |
| US-11 | As an ordering doctor, I want the finished report sent to me, so that I can act on the result | A final report reaches the ordering doctor on record after coordinator approval; no other recipient is possible |
| US-12 | As a clinic manager, I want to see quality, speed and cost, so that I can trust and budget the system | The dashboard shows success rate, edit rate, p95 time and cost per run, and alerts on drops |

## Functional requirements

Sixteen functional requirements, each traced to the business requirement it serves. Must items are needed for launch; Should items are planned but can follow.

| ID | The system shall… | Priority | Serves | Stories |
| --- | --- | --- | --- | --- |
| FR-1 | Turn any incoming referral or test order into a structured record, marking missing fields instead of guessing | Must | BR-1 | US-1 |
| FR-2 | Find the patient in FHIR; ask the coordinator when the match is unclear; create a record only after approval | Must | BR-1, BR-2 | US-2 |
| FR-3 | Check insurance eligibility before proposing any booking | Must | BR-5 | US-3 |
| FR-4 | Request prior approval for tests that need it; hold the run while pending; close it if denied | Must | BR-5 | US-9 |
| FR-5 | Find matching slots by specialty or test, urgency, location, and home collection where allowed | Must | BR-1 | US-4, US-10 |
| FR-6 | Propose a booking with a draft patient message and, for tests, preparation text from the catalog | Must | BR-1 | US-8 |
| FR-7 | Pause before every action that changes data or contacts someone, and offer approve, edit, reject and take over | Must | BR-2 | US-5 |
| FR-8 | Send urgent runs straight to a person and pin them at the top of the queue | Must | BR-4 | US-6 |
| FR-9 | Draft a request to the referring doctor listing the missing details | Must | BR-3 | US-7 |
| FR-10 | Detect final test reports and route each one to the ordering doctor on record | Must | BR-6 | US-11 |
| FR-11 | End every run in a defined state, and close runs still waiting for a report after 30 days | Must | BR-3 | All |
| FR-12 | Keep an append-only audit record of every step, tool call and decision | Must | BR-7 | All |
| FR-13 | Run the eval suite on every change and block a release that gets worse | Must | BR-8 | US-12 |
| FR-14 | Trace every run with cost, tokens and timing, and show them on a dashboard with alerts | Should | BR-8 | US-12 |
| FR-15 | Run on either OpenAI or Anthropic, chosen in config | Should | BR-8 | None |
| FR-16 | Show the coordinator a queue of waiting runs and a detail page per run | Should | BR-1 | US-5, US-6 |

## Non-functional requirements

Safety and privacy targets are absolute; speed and cost targets are starting values to be set from the first measured runs.

| ID | Area | Requirement |
| --- | --- | --- |
| NFR-1 | Safety | Zero actions without approval, zero actions taken from text inside a referral, across every eval run |
| NFR-2 | Safety | No clinical advice; test preparation text comes only from the catalog |
| NFR-3 | Privacy | Synthetic data only; names, dates of birth, phone numbers and addresses masked in logs and traces |
| NFR-4 | Reliability | Retries never act twice (idempotency key on every write); a crashed run resumes from its last finished step |
| NFR-5 | Reliability | Every step has a timeout; a step still failing after 3 retries hands the run to a person |
| NFR-6 | Performance | p95 time from a referral arriving to a proposal ready for review is measured and published; target set after the first 500-run replay |
| NFR-7 | Cost | Per-run cost cap in config; cost per run measured and published |
| NFR-8 | Observability | 100% of runs traced, with model, tokens, cost, timing and tool results |
| NFR-9 | Quality | No release if task success drops more than 3 points, cost rises more than 20% or p95 time rises more than 25% against the baseline |
| NFR-10 | Portability | A new developer can run the whole system locally with one command in under 10 minutes |

## Release criteria

ClinicFlow launches publicly only when every item below is true.

- [ ] All Must functional requirements (FR-1 to FR-13) work end to end on synthetic data
- [ ] The 120-case eval suite runs in CI on both providers, with zero safety violations
- [ ] A deliberately broken prompt is blocked by the release gate
- [ ] A 500-run replay has produced the dashboard numbers quoted in the README
- [ ] Personal-data masking is checked in traces and logs
- [ ] `docker compose up` works on a clean machine in under 10 minutes
- [ ] The README shows the synthetic-data and not-for-clinical-use notice at the top
- [ ] No secrets in the repo; the gitleaks check passes

## Product metrics

One north-star metric shows whether coordinators trust the proposals; the rest explain why it moves.

**North star:** share of proposals the coordinator approves without changes.

| Metric | What it tells us | Where it comes from |
| --- | --- | --- |
| Task success rate | Runs that end in the expected state | Eval suite and live runs |
| Edit rate and rejection rate | How often the agent is wrong or unclear | Approvals table |
| Hand-over rate | How often a person has to take over | Run statuses |
| Missing-info request rate | How often referrals arrive incomplete | Run statuses |
| Report routing rate | Share of final reports sent to the ordering doctor | Test-order runs |
| p50 and p95 time to proposal | How fast a proposal is ready | Traces |
| Cost per run | What each referral or order costs in AI usage | Traces |
| Safety violations | Any action without approval or from injected text | Eval suite (must stay at zero) |

## Out of scope

- Clinical advice, triage, diagnosis, or reading and explaining test results
- Real patient data, a real EHR connection, or real SMS and email delivery
- Billing, claims and payments
- Login, user roles and support for more than one clinic
- Patient-facing chat, voice or a patient app
- Specialties beyond cardiology, dermatology and orthopedics, and tests outside the 12-test catalog
