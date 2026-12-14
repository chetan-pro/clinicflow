# ClinicFlow: Business Requirements Document (BRD)

Dec 14, 2026 · Chetan Sable

## Executive summary

ClinicFlow is an AI front-desk assistant that prepares every incoming referral and test order for booking, while a coordinator approves each action. It aims to cut manual handling time, stop referrals from being lost, and close the loop on test results, without letting the AI act alone.

This BRD models the business case of a mid-size outpatient clinic that would use ClinicFlow. The product itself is built as an open-source reference project on synthetic data. The figures below are targets to be measured, not results.

|  |  |
| --- | --- |
| **Who it serves** | Clinic front-desk coordinators, referring doctors, patients |
| **What it handles** | Specialist referrals and lab or imaging orders (blood tests, X-ray, MRI) |
| **Core promise** | The AI prepares, a person approves, every action is recorded |
| **Business outcome** | Faster bookings, fewer lost referrals, results that reach the right doctor |

## Business problem

Referrals and test orders reach the clinic as unstructured text, and staff turn each one into a booking by hand. This is slow, uneven and easy to lose track of.

**How it works today**

1. A referral or test order arrives by fax, email, PDF or a portal message.
2. A coordinator reads it and types the details into the clinic system.
3. They search for the patient, check insurance and, for costly tests, request prior approval.
4. They find a slot, call or message the patient, and explain any test preparation.
5. For tests, someone has to notice when the report arrives and send it to the ordering doctor.

**What this costs the clinic**

- **Staff time:** every referral is several minutes of manual reading, typing and checking.
- **Lost referrals:** a referral with missing details can sit unanswered, and the patient never gets booked.
- **Errors:** wrong patient matches, missed insurance checks and wrong preparation instructions lead to rework and cancelled visits.
- **Open loops:** test reports that don't reach the ordering doctor delay care.
- **No visibility:** managers can't see how long referrals wait or where they get stuck.

The size of each cost varies by clinic and should be measured in a pilot before any savings are claimed.

## Business objectives and success measures

The clinic's goal is faster, safer handling of every referral and test order, measured against its own baseline before launch.

| Objective | Success measure | Target |
| --- | --- | --- |
| Cut manual handling time | Coordinator minutes per referral, before vs after | Clear reduction against the measured baseline |
| No lost referrals | Share of referrals that end booked, rejected or with information requested | 100% reach one of these states |
| Safe automation | Actions taken without coordinator approval | Zero |
| Fewer errors | Coordinator edits or rejections per proposal | Falls release over release |
| Close the results loop | Test reports sent to the ordering doctor | 100% of final reports routed |
| Known cost | AI cost per referral, tracked on the dashboard | Within the budget set in config |

**Project objective (portfolio):** show, with real measured numbers, the ability to build, evaluate and run a production-style LLM agent.

## Stakeholders

The coordinator is the main user; the clinic manager owns the outcome; doctors and patients feel the result.

| Stakeholder | What they need | Role |
| --- | --- | --- |
| Front-desk coordinator | Less typing and checking, full control over every action | Main user and approver |
| Clinic operations manager | Faster bookings, fewer lost referrals, visibility of queues | Business owner |
| Referring or ordering doctor | Patient booked quickly, results returned to them | Sends referrals, receives reports |
| Patient | A quick, clear confirmation with the right preparation | Receives messages |
| Compliance and privacy lead | Audit trail, data protection, no unapproved actions | Approves go-live |
| IT and engineering | A system that is reliable, observable and easy to run | Builds and operates it |
| Insurance payer | Correct eligibility checks and prior-approval requests | External system |

## Business scope

ClinicFlow covers the front-desk work from an incoming referral or test order to a confirmed booking and, for tests, the report reaching the ordering doctor.

**In scope**

- Specialist referrals for cardiology, dermatology and orthopedics
- Lab and imaging orders from a fixed catalog of 12 tests
- Patient matching, insurance eligibility and prior approval
- Booking, patient confirmation and preparation instructions
- Routing finished test reports back to the ordering doctor
- Coordinator approval for every action that changes data or contacts someone

**Out of scope**

- Clinical decisions, triage, diagnosis or explaining results
- Billing and claims
- Connection to a real EHR or real patient data in this project
- Patient-facing chat or voice

## Business requirements

Eight business requirements define what the clinic needs; the [PRD](PRD.md) traces each product requirement back to one of them.

| ID | Requirement |
| --- | --- |
| BR-1 | Reduce the coordinator's manual work per referral and test order |
| BR-2 | No booking, patient record change or message happens without a coordinator's approval |
| BR-3 | Every referral and test order ends in a clear state: booked, rejected, information requested, or handed to a person |
| BR-4 | Urgent cases always go straight to a person |
| BR-5 | Insurance eligibility and prior approval are checked before a booking is proposed |
| BR-6 | Finished test reports reach the ordering doctor |
| BR-7 | A complete, unchangeable record exists of everything the system did and who approved it |
| BR-8 | The clinic can see quality, speed and cost, and is warned when they get worse |

## Assumptions, constraints and dependencies

**Assumptions**

- Referrals and orders arrive as text the system can read (typed, email or text extracted from a PDF).
- The clinic's scheduling and patient data can be reached through a FHIR R4 interface.
- Coordinators are willing to review AI proposals rather than do the work from scratch.

**Constraints**

- Synthetic data only in this project; no real patient information.
- The AI never gives clinical advice; test preparation text comes only from the approved catalog.
- Built and run by one developer, outside working hours, on personal equipment.

**Dependencies**

- LLM providers: OpenAI and Anthropic
- A FHIR server (HAPI FHIR) with Synthea synthetic patients
- Mock insurance payer and messaging services
- Langfuse for tracing and dashboards

## Business risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The AI books or messages the wrong patient | Patient harm, loss of trust | Coordinator approval on every action; patient match checks; zero-violation release gate |
| Staff stop reviewing carefully and approve everything | Errors slip through | Show what the agent was unsure about; track edit and rejection rates |
| Patient data exposed | Legal and reputational damage | Synthetic data only; personal data masked in logs and traces |
| AI quality drops after a model update | More errors | Pinned model versions; every release blocked if eval scores fall |
| AI cost grows with volume | Budget overrun | Cost per referral on the dashboard; per-run cost cap; small models where possible |
| Wrong preparation instructions for a test | Cancelled tests, patient harm | Text only from the approved catalog, never written by the AI |

Engineering risks (setup, data quality, leaked keys, the IP agreement) are covered in the product spec.
