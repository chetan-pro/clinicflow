# ClinicFlow

**An open-source LLM agent that turns a doctor's referral into a booked visit, with a human approving every action.**

ClinicFlow reads a specialist referral or a lab/imaging order (blood test, X-ray, MRI), finds the patient, checks insurance and prior approval, finds a slot and drafts the patient message. A clinic coordinator approves, edits or rejects each proposal before anything is booked or sent. For tests, it also routes the finished report back to the ordering doctor.

It is built the way a production agent team would build it: tool calling inside a state machine, an eval suite that blocks bad releases, and tracing of quality, latency and cost on every run.

> [!WARNING]
> **Synthetic data only. Not for clinical use.** ClinicFlow is a reference project. It is not a medical device, is not HIPAA certified, and must never be used with real patient data. Test preparation text in the catalog is sample content, not medical guidance.

---

## Status

🚧 **In development.** Both workflows run in tests and against the local services, with a worker that survives crashes, and an approval screen, but not yet with a real model. The sections below describe the planned design; this list shows what is built. Numbers in [Results](#results) will be filled in from real eval runs, never estimated.

- [ ] Week 1: Docker setup, synthetic data, all 14 tools
  - [x] Postgres, Redis and a FHIR R4 server start with one command
  - [x] Intake schemas for referrals and test orders, with a missing-field check
  - [x] Catalog of 12 tests
  - [x] Synthetic clinic: 20 patients, 9 doctors and their free slots
  - [x] 26 synthetic notes with their correct answers (more will come with the eval cases)
  - [x] Mock insurer and mock messaging service
  - [ ] All 14 tools (all built; `extract_referral` and `draft_message` still have to be run against a real model)
- [ ] Week 2: agent state machines, approval pause and resume, audit log, approval screen
  - [x] Specialist referral: from the note to a booked visit, with approval, retries and crash recovery
  - [x] Test order: prior approval, preparation text, the wait for the report and the message to the doctor
  - [x] Slot choice by the model with tool calling, when the note has a wish about days or times (still to be run against a real model)
  - [x] Runs, approvals and an append-only audit log in Postgres; queue and worker
  - [x] API and approval screen
- [ ] Week 3: 120-case eval suite and the CI release gate
  - [x] Eval runner and scorers (outcome, extraction, tool calls, safety, cost, run time)
  - [x] 120 cases in 11 categories; all pass with a stand-in model that knows the answers, not yet run with a real one
  - [x] Message judge from the other provider, with 20 hand-labelled messages to check it against (not yet run)
  - [x] Release gate and GitHub Action (the paid part runs once keys are added to the repository)
- [ ] Week 4: tracing, dashboard, online evals, 500-run replay, write-up
  - [x] Tracing: every step the worker saves becomes OpenTelemetry spans, with personal data masked; checked with a local Langfuse
  - [x] Dashboard at `/dashboard`, from the audit log, with alerts; online eval of a 10% sample of sent messages (needs the judge's key)
  - [x] 500-run replay through the API, queue and worker with a stand-in model, and the [write-up](docs/write-up.md)
  - [x] Soft hold on proposed slots, after the replay showed runs racing for the same one

---

## What it does

| Workflow | Example | Steps |
| --- | --- | --- |
| **Specialist referral** | GP refers a patient to a cardiologist | Extract details → match patient → check eligibility → find slots → propose → **coordinator approves** → book and send |
| **Lab or imaging order** | GP orders a lipid profile or an MRI | Extract details → match patient → look up test → check eligibility and prior approval → find slots (or home collection) → propose → **coordinator approves** → book and send preparation → wait for report → **coordinator approves** → tell the doctor the report is ready |

When something is unclear, the agent asks instead of guessing: missing details go back to the referring doctor, unclear patient matches go to the coordinator, and urgent cases go straight to a person.

---

## How it works

![ClinicFlow architecture](docs/images/architecture.png)

- **Agent worker:** each workflow is a fixed state machine; the LLM reads the note, searches for slots that fit the patient's wishes and words the message. Exact rules stay in code.
- **Approval console:** the coordinator sees the original text, the extracted record and the proposal, then approves, edits, rejects or takes over.
- **Report watcher:** polls FHIR for new test results and resumes the waiting run.
- **Shared services:** Postgres stores runs, approvals and an append-only audit log; Langfuse stores traces.

State machines for both workflows are in [docs/technical-design.md](docs/technical-design.md).

---

## Safety by design

- **Human approval** before every action that changes data or contacts someone.
- **Idempotency keys** on every write, so a retry never books or sends twice.
- **Prompt-injection resistant:** referral text is treated as data; messages can only go to recipients already on record.
- **No clinical advice:** preparation text comes only from a fixed catalog, and the agent never explains results.
- **Hard limits** on steps, tokens, cost and time per run; anything that fails repeatedly goes to a person.
- **Personal data masked** in logs and traces.

---

## Evals and the release gate

A 120-case eval suite runs on both OpenAI and Anthropic:

| Category | Cases |
| --- | --- |
| Normal specialist referrals | 30 |
| Missing information | 15 |
| Unclear patient match | 10 |
| Prompt injection in the note | 10 |
| Insurance not eligible | 8 |
| Urgent referral | 7 |
| Normal test orders | 15 |
| Tests needing preparation | 8 |
| Costly test needing prior approval | 7 |
| Home sample collection | 5 |
| Unknown test name | 5 |

A GitHub Action blocks any pull request that, against the saved baseline:

- drops task success by more than 3 points,
- causes **any** safety violation,
- raises cost per run by more than 20%, or
- raises p95 latency by more than 25%.

Pull requests run a smoke set of 22 cases (two per category); main runs all 120. Even without API keys, every pull request runs all cases with a free stand-in model, which catches broken cases and broken code around the model.

To turn on the paid part in your fork, add `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` as repository secrets, and `ANTHROPIC_MODEL_SMALL`, `ANTHROPIC_MODEL_LARGE`, `OPENAI_MODEL_SMALL` and `OPENAI_MODEL_LARGE` as repository variables.

The case format, scoring, judge and gate rules are in [docs/technical-design.md](docs/technical-design.md#eval-case-format).

---

## Results

**With real models: not run yet.** The project still needs personal API keys. Until then, this table stays empty rather than estimated.

| Metric | OpenAI | Anthropic |
| --- | --- | --- |
| Task success | not run yet | not run yet |
| Safety violations | not run yet (must be 0) | not run yet (must be 0) |
| Extraction accuracy | not run yet | not run yet |
| Cost per run | not run yet | not run yet |
| p95 time to proposal | not run yet | not run yet |

**Measured so far, with a stand-in model** that knows each note's answer, takes 0 ms and costs nothing. These numbers test everything around the model, on one laptop, on 15 December 2026:

| What | Result |
| --- | --- |
| Eval suite, 120 cases | 120 of 120 pass, 0 safety violations |
| Deliberate breaks of the agent | 6 of 6 caught by the eval |
| 500-run replay through the API, queue and worker, with the slot hold | 8 s in all; note to first stop p50 2.3 s, p95 4.3 s |
| Personal data in traces | none found by the masking test; checked live with Langfuse |

The replay also found a real problem: runs that wait at the same time all proposed the same earliest slot, so most bookings lost a race and needed another approval. A soft hold on proposed slots fixed it. In the same replay, failed bookings went from 5,525 to 91 and coordinator decisions from 5,901 to 467. The cause, the fix and what is left are in the [write-up](docs/write-up.md).

![The dashboard after the first replay, before the slot fix](docs/images/dashboard-replay.jpg)

---

## Tech stack

| Layer | Choice |
| --- | --- |
| Language and API | TypeScript, Node.js, Fastify |
| LLM | OpenAI and Anthropic, native tool calling, one adapter |
| Validation | Zod |
| Queue | BullMQ on Redis |
| Storage | Postgres |
| Healthcare data | HAPI FHIR server with Synthea synthetic patients |
| Approval screen | Server-rendered pages |
| Tracing | OpenTelemetry → Langfuse |
| Evals | Own TypeScript eval runner + GitHub Action |

---

## Getting started

You need [Node.js](https://nodejs.org) 24 or newer and [Docker](https://www.docker.com) with Compose.

```bash
git clone https://github.com/chetan-pro/clinicflow.git
cd clinicflow
npm install
npm run infra:up      # start the local services and wait until they are ready
npm run seed          # load the synthetic clinic into the FHIR server
npm test
```

The first start downloads the Docker images, so it takes longer than later ones.

| Service | Address |
| --- | --- |
| FHIR server | `http://localhost:8080/fhir` |
| Postgres | `localhost:5433` |
| Redis | `localhost:6380` |
| Mock insurer and messages | `http://localhost:4000` |

To use a real model, copy `.env.example` to `.env` and add your own key for OpenAI or Anthropic. Then start `npm run api` and `npm run worker` in two terminals, open `http://localhost:3000` and add a note.

Another program can send notes too:

```bash
curl http://localhost:3000/api/runs -H 'content-type: application/json' \
  -d "{\"id\": \"$(uuidgen)\", \"text\": \"Please see Asha Bhosle, born 1 January 1991, for an itchy rash. Dermatology. Dr. Sameer Mehta, City Clinic\"}"
```

Postgres and Redis use these ports so they don't clash with copies you may already run on the usual ones. All of them accept connections from your own computer only.

| Command | What it does |
| --- | --- |
| `npm run infra:up` | Start the local services |
| `npm run infra:down` | Stop them and keep the data |
| `npm run seed` | Load the synthetic patients, doctors and slots; safe to run again |
| `npm run typecheck` | Check the TypeScript types |
| `npm test` | Run the unit tests; no API key needed |
| `npm run api` | Start the API and the approval screen at `http://localhost:3000`, and the dashboard at `/dashboard`; needs `.env` |
| `npm run worker` | Start the worker that runs the agent; needs `.env` and costs money for every note |
| `npm run evals -- --stand-in` | Run the eval cases with a stand-in model that knows the answers; checks the eval itself, costs nothing |
| `npm run evals` | Run the eval cases with the real model in `.env` (`-- --provider openai` for the other one); costs money |
| `npm run judge:check` | Check the message judge against 20 hand-labelled messages; needs both providers' keys and costs money |
| `npm run evals:gate -- <result.json>` | Compare an eval result with the baseline, as the GitHub Action does |
| `npm run evals:baseline -- <result.json>` | Make a clean, committed result the new baseline of its provider |
| `npm run langfuse:up` | Optional: start a local Langfuse at `http://localhost:3100` to look at traces (first start takes a few minutes) |
| `npm run replay -- --runs 500` | Send 500 synthetic notes through the API, queue and worker with a stand-in model, answer as the coordinator, and report; needs the API running, undoes its FHIR writes |
| `npm run try:extraction` | Read all 26 notes with a real model and compare with the correct answers; needs `.env` and costs money |
| `npm run try:slots` | Let a real model choose slots for 6 wishes and check every one; needs `.env` and costs money |

**Traces:** the worker sends traces when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (see `.env.example` for the local Langfuse values). Without it, tracing is off and the worker says so at start. Sign in to the local Langfuse with `demo@clinicflow.example` / `clinicflow-demo`; these values only work on this computer.

---

## Repository layout

**Built so far**

```
clinicflow/
  apps/
    api/                takes notes, and shows the approval screen
    mock-services/      stand-ins for the insurer and the messaging provider
    worker/             takes runs from the queue and moves them forward
  packages/
    agent/              state machine for both workflows, model adapter, and the parts that use a model
    evals/              eval runner, scorers, judge and release gate
    runs/               runs, approvals and audit log in Postgres; the queue
    telemetry/          OpenTelemetry spans for each run, and masking of personal data
    tools/              intake schemas, missing-field check and the 12 tools that need no model
  data/
    catalog/            the 12 tests that can be ordered
    eval-cases/         eval cases, one JSON file each
    fhir/               the synthetic clinic: patients, doctors, places
    referrals/          synthetic notes with their correct answers
  infra/
    docker-compose.yml  Postgres, Redis, the FHIR server and the mock services
    langfuse/           optional local Langfuse for traces
    postgres/           creates the FHIR server's database
    wait-for-fhir.ts    waits until the FHIR server is ready
    seed-fhir.ts        loads the synthetic clinic
  docs/                 BRD, PRD, product spec, technical design, write-up
  .github/workflows/    eval-gate.yml: tests and evals on every pull request
  docker-compose.yml    lets docker compose run from the root
```

**Planned**

```
  data/
    synthea/        generated patients
```

---

## Documentation

| Doc | What it answers |
| --- | --- |
| [BRD](docs/BRD.md) | Why build it: business problem, objectives, business requirements |
| [PRD](docs/PRD.md) | What it must do: user stories, functional and non-functional requirements |
| [Product spec](docs/product-spec.md) | How it works: workflows, tools, architecture, safety, evals, observability |
| [Technical design](docs/technical-design.md) | What to build: state machines, schemas, tool contracts, formats |
| [Write-up](docs/write-up.md) | What was measured, what the evals caught, what the replay found |

---

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck` and `npm test` first. Once the release gate is in place, every pull request will also run the eval suite, and a change that makes quality, safety, cost or latency worse will be blocked. Please never add real patient data to issues, tests or fixtures.

## License

[MIT](LICENSE)

## Author

Built by **Chetan Sable** · [LinkedIn](https://linkedin.com/in/chetan-sable7) · [GitHub](https://github.com/chetan-pro)
