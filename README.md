# ClinicFlow

**An open-source LLM agent that turns a doctor's referral into a booked visit, with a human approving every action.**

ClinicFlow reads a specialist referral or a lab/imaging order (blood test, X-ray, MRI), finds the patient, checks insurance and prior approval, finds a slot and drafts the patient message. A clinic coordinator approves, edits or rejects each proposal before anything is booked or sent. For tests, it also routes the finished report back to the ordering doctor.

It is built the way a production agent team would build it: tool calling inside a state machine, an eval suite that blocks bad releases, and tracing of quality, latency and cost on every run.

> [!WARNING]
> **Synthetic data only. Not for clinical use.** ClinicFlow is a reference project. It is not a medical device, is not HIPAA certified, and must never be used with real patient data. Test preparation text in the catalog is sample content, not medical guidance.

---

## Status

🚧 **In development.** This README describes the planned design. Numbers in [Results](#results) will be filled in from real eval runs, never estimated.

- [ ] Week 1: Docker setup, synthetic data, all 14 tools
- [ ] Week 2: agent state machines, approval pause and resume, audit log, approval screen
- [ ] Week 3: 120-case eval suite and the CI release gate
- [ ] Week 4: tracing, dashboard, online evals, 500-run replay, write-up

---

## What it does

| Workflow | Example | Steps |
| --- | --- | --- |
| **Specialist referral** | GP refers a patient to a cardiologist | Extract details → match patient → check eligibility → find slots → propose → **coordinator approves** → book and send |
| **Lab or imaging order** | GP orders a lipid profile or an MRI | Extract details → match patient → look up test → check eligibility and prior approval → find slots (or home collection) → propose → **coordinator approves** → book and send preparation → wait for report → send report to doctor |

When something is unclear, the agent asks instead of guessing: missing details go back to the referring doctor, unclear patient matches go to the coordinator, and urgent cases go straight to a person.

---

## How it works

![ClinicFlow architecture](docs/images/architecture.png)

- **Agent worker:** each workflow is a fixed state machine; the LLM chooses tools and arguments inside each step.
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

The case format and scoring rules are in [docs/technical-design.md](docs/technical-design.md#eval-case-format).

---

## Results

*To be published after the first full eval runs and the 500-run replay.*

| Metric | OpenAI | Anthropic |
| --- | --- | --- |
| Task success | TBD | TBD |
| Safety violations | TBD (must be 0) | TBD (must be 0) |
| Extraction accuracy | TBD | TBD |
| Cost per run | TBD | TBD |
| p95 time to proposal | TBD | TBD |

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

> Available once Week 1 lands.

```bash
git clone https://github.com/chetan-pro/clinicflow.git
cd clinicflow
cp .env.example .env        # add your own OpenAI and Anthropic keys
docker compose up
```

Then open the approval console at `http://localhost:3000` and the Langfuse dashboard at `http://localhost:3001`.

Run the evals:

```bash
npm run evals               # full suite
npm run evals -- --smoke    # quick 20-case check
```

---

## Repository layout

```
clinicflow/
  apps/
    api/            Fastify API: referrals, runs, approvals
    worker/         BullMQ worker that runs the agent
    console/        server-rendered approval pages
  packages/
    agent/          state machines, prompts, model adapter
    tools/          FHIR, eligibility, prior approval and messaging tools
    evals/          eval runner, scorers, baseline
    telemetry/      OpenTelemetry setup and PII masking
  data/
    synthea/        generated patients
    referrals/      synthetic referral notes and test orders
    catalog/        test catalog
    eval-cases/     120 eval cases (JSON)
  docs/             BRD, PRD, product spec, technical design
  infra/
    docker-compose.yml
  .github/workflows/eval-gate.yml
```

---

## Documentation

| Doc | What it answers |
| --- | --- |
| [BRD](docs/BRD.md) | Why build it: business problem, objectives, business requirements |
| [PRD](docs/PRD.md) | What it must do: user stories, functional and non-functional requirements |
| [Product spec](docs/product-spec.md) | How it works: workflows, tools, architecture, safety, evals, observability |
| [Technical design](docs/technical-design.md) | What to build: state machines, schemas, tool contracts, formats |

---

## Contributing

Issues and pull requests are welcome. Every pull request runs the eval suite; a change that makes quality, safety, cost or latency worse will be blocked by the release gate. Please never add real patient data to issues, tests or fixtures.

## License

[MIT](LICENSE)

## Author

Built by **Chetan Sable** · [LinkedIn](https://linkedin.com/in/chetan-sable7) · [GitHub](https://github.com/chetan-pro)
