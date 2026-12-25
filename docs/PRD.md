# PRD: Spoolify — the mainframe operations console people actually want to use

Version 2.2, Nov 24, 2026. This replaces PRD v2.1 (Nov 24).

> **For agents:** read this file before every task. It is the source of truth for scope, decisions, and the contracts between components ([docs/api.md](api.md), [docs/setup.md](setup.md)). To change a contract (§8, §9), open a PR that edits this file and tags the owner of every component that reads it. **Every core function you build gets its own doc in `docs/` (see §15) — this PRD describes what to build, the per-feature docs describe how it actually works.**

---

## 1. Product

**One-liner:** *Spoolify turns JES batch work into something you can see, trust, and automate — from a browser, in minutes, without ISPF.*

**Problem.** Submitting and tracking work on IBM z/OS mainframes today means reading job state through SDSF/ISPF green-screen panels or the Zowe CLI, paging through spool output DD by DD, and manually re-running chains of dependent jobs by hand when one step fails. It is slow to learn, impossible to monitor in real time from outside a terminal session, and has no built-in idea of "tell me when this finishes" or "stop this chain the moment a step goes bad." The people who know how to do this well are retiring faster than they're being replaced, and the people replacing them grew up on web apps, not 3270 screens.

**Why this is worth building.** A few things make this moment a good one for a tool like this, not just an interesting demo:

- Gartner's 2026 guidance describes renewed growth on the IBM mainframe platform after two decades of stagnation, and separately warns that **over 70% of mainframe "exit" projects will fail**, in part from overestimating what generative AI tooling can replace. Arcati's workforce data has only ~3% of shops planning to decommission the platform in the next three years. The real need is **modernizing how people work with the mainframe that's already there**, not replacing it.
- The skills story is shifting: survey data still shows roughly 2 in 5 shops reporting a skills gap, but it's less "nobody understands COBOL" and more "the workforce coming in expects modern, browser-based tooling, not ISPF function keys." The existing heavyweight tools (BMC AMI Ops, Compuware/Topaz, Rocket's Enterprise Suite/TMON, IBM Z OMEGAMON, Broadcom's DevOps Suite) are deep but assume a dedicated admin team and a procurement process — they're built for a different kind of user than the one Spoolify is for.
- IBM's own z17 generation leans into on-chip AI and modern languages running alongside COBOL/JCL — the platform itself is being positioned as something you build *on*, not escape.

**What Spoolify is, in plain terms:** a helpful tool that makes submitting, watching, chaining, scheduling, and getting notified about mainframe batch work as easy as using any modern web dashboard — nothing more. It is not trying to replace source-control-for-mainframe-code (Endevor) or deep subsystem performance diagnostics (OMEGAMON/AMI Ops); it owns the **job lifecycle and batch-automation layer** on top of whatever a shop already has.

---

## 2. Scope

**Priorities.** P0 is Phase 1 — harden what's already built. P1 is Phase 2 — make it usable by a real team and add the AI-assisted features. Nothing in this PRD is dated; work moves to the next phase when the previous phase's gates (§12) pass, not on a calendar.

**In scope**
- Everything already shipped (§4.2) stays and gets tests, not replaced.
- Automated test suite covering all 22 existing endpoints plus the chain/scheduler state machines (P0).
- Push-based or faster-polling job status so short-lived state transitions are no longer silently dropped (P0).
- Real retention policy for job history, replacing the 500-row cap (P0).
- Role-based access control: viewer / operator / admin roles, scoped per organization (P1).
- Multi-environment support: one Spoolify deployment can register more than one z/OSMF endpoint and let a user pick which one a job/chain/schedule targets (P1).
- Notifications: email and webhook (Slack/Teams-compatible) alerts on job, chain, and schedule completion or failure, independent of an open browser tab (P1).
- Dataset and PDS member browser: list and read datasets the logged-in mainframe user can see, not just a submitted job's own spool output (P1).
- AI-assisted JCL: given a plain-language goal or a failing job's diagnostics, suggest JCL or explain the abend/condition code, using an LLM with the job's actual spool output as grounding (P1 — see §7.3).
- CI/CD hook: a CLI-friendly `POST /api/jobs` + webhook pairing that a GitHub Actions / Jenkins pipeline can call to submit a job and get a pass/fail signal back (P1).
- Containerized deployment, a CI pipeline, and durable shared storage, so the product can run somewhere other than one developer's laptop (P1, stretch within the phase — see §12).

**Non-goals**
- Replacing Endevor/source-control-for-mainframe-code, or deep subsystem performance tuning (OMEGAMON/AMI Ops territory). Spoolify stays in the job-lifecycle and automation lane.
- Rewriting or compiling COBOL/PL1/Assembler. Spoolify submits and watches JCL; it does not touch the programs the JCL invokes.
- Mobile apps. Desktop browser stays the target surface.
- Building our own LLM. AI features (§7.3) call a hosted model API; Spoolify never trains or fine-tunes.
- On-premises/air-gapped deployment. Out of scope until specifically needed (flag, don't build speculatively).
- Anything resembling pricing, billing, or go-to-market. Spoolify is being built and demonstrated as a helpful tool, full stop — not a commercial product with a revenue plan.

**Stretch:** a public status page, scheduled-job cost estimation (MSU/CPU-second prediction), Spoolify's own operational metrics dashboard (submit success rate, time-to-OUTPUT, chain/schedule failure rate).

---

## 3. Locked decisions

| Topic | Decision | Why |
|---|---|---|
| Lane | Job lifecycle + batch automation, not source control or deep performance monitoring. | Tools like Endevor and OMEGAMON already do those jobs well; Spoolify's value is making the day-to-day job lifecycle visible and automatable, not re-solving problems that are already solved. |
| Multi-tenancy | Add an `organizations` layer above today's single-mainframe-account model; one Spoolify deployment can serve more than one org, each pointed at their own z/OSMF endpoint(s). | This is the change that lets more than one team use the same deployment safely, with their data kept apart. |
| RBAC | Three roles — `viewer` (read-only), `operator` (submit/cancel/manage schedules & chains), `admin` (manage users, environments, notification targets) — scoped per organization, not global. | Minimum needed before letting more than one real team share a deployment. |
| AI feature framing | AI assists (explains abends, drafts JCL, summarizes chain failures); it never submits a job or changes a schedule on its own. A human always clicks submit. | Mirrors Gartner's warning about overestimating generative AI on mainframe workflows — the risk is real work running on a live system, so a human stays in the loop. |
| Notification delivery | Email + generic webhook (one POST, JSON body) first; no proprietary Slack/Teams app. | A generic webhook already works with Slack/Teams/PagerDuty's own incoming-webhook URLs, with far less integration work. |
| Push vs. poll | Move off fixed 5-second polling toward a configurable interval plus an optional z/OSMF notification/REST-callback path where the target z/OSMF version supports it; polling stays as the universal fallback. | Not every environment's z/OSMF will support push; the product must work on the lowest common denominator while getting faster where it can. |
| Deployment target | Containerize server + worker; host the web app as a static bundle; SQLite is retired in favor of a managed relational store (Postgres) once more than one org shares a deployment. | SQLite was the right call for a 5-week MVP with one team; it is the wrong call the moment two organizations' data lives in the same file with no row-level isolation. |

---

## 4. Where the project sits today

### 4.1 Architecture, in one paragraph

A React 18 + Vite single-page dashboard talks to an Express API. The API has two interchangeable backends behind the same contract ([docs/api.md](api.md)): a **mock server** that simulates job lifecycles in memory for development without mainframe access, and a **real server** that submits and polls jobs on the mainframe through the Zowe Node SDK (`@zowe/zos-jobs-for-zowe-sdk`) against z/OSMF. Both backends persist history, schedules, chains, and users to a shared SQLite file (`better-sqlite3`). Development and testing currently target **IBM Z Xplore**, a single shared training mainframe instance, not a customer-owned or production z/OS system.

### 4.2 What is actually built

| Area | What ships today |
|---|---|
| Job submission & monitoring | Submit JCL, list/filter jobs by owner/name/status, fetch a single job, cancel a running job |
| Live updates | Server-Sent Events stream (`GET /api/stream`) pushes job state changes to the browser as they happen |
| Spool output | List a job's spool files and read file content in-browser, including simulated diagnostics for failed jobs |
| JCL editor | CodeMirror 6 editor with JCL syntax highlighting and starter templates |
| Job history | Every submitted job is persisted to SQLite with submit/finish timestamps and final return code, filterable by owner/name/status/date range |
| Authentication | Username/password login with bcrypt-hashed passwords and 24-hour HTTP-only session cookies; write actions (submit, cancel) require login |
| Scheduling | One-off (`runAt`) and recurring (`cron`, via `node-cron`) job submission, survives server restarts, pause/resume/delete |
| Job chains | Ordered sequences of up to 20 JCL steps that run one after another, stopping automatically if a step's return code is worse than `CC 0004` |
| Dual-mode backend | A fully mocked server lets the whole product be developed and demoed with zero mainframe dependency |

### 4.3 Current metrics

Measured directly from the repository, not estimates.

| Metric | Value | What it tells us |
|---|---|---|
| REST/SSE API surface | **22 documented endpoints** across 6 resource areas (jobs, files, stream, history, auth, schedules, chains) | Full lifecycle + automation API in ~5 weeks |
| Time since project start | **5 weeks** (first commit 2026-10-22, latest 2026-11-23) | Early-stage; still inside its first development sprint cycle |
| Commits | **64** total — 6 in October, **55 in November** | ~92% of all commits landed in the most recent 4 weeks |
| Merged pull requests | **14** | Work lands through review, not direct-to-main pushes |
| Active contributors | **6** distinct engineers (Sharib Masum, Campbell C, Melina Fathidashtaki, Nikol Baider, Christian, Rushd AlAshqar) | Every feature above was shipped by a 6-person group in a few weeks |
| Server code | **~2,000 lines** (`server/**/*.js`, excluding `node_modules`) | Auth, scheduling, chains, SSE, and mainframe integration in a comparatively small codebase |
| Frontend code | **~2,150 lines** (`web/src/**/*.jsx`, `**/*.js`) | 11 React components; one page each for jobs, history, chains, and login |
| Automated test coverage | **0** — no unit, integration, or end-to-end test suite exists. The only test artifact is `server/scripts/test-mainframe-connection.js`, a manual connectivity check a developer runs by hand | Largest quality gap heading into Phase 2 |
| Mainframe environments supported | **1** (IBM Z Xplore, a shared training/sandbox z/OS instance) | Multi-environment behavior is unverified |
| History retention | **500 rows per server**, oldest dropped on insert | Fine for a demo; not a defensible retention policy for even a small real workload |
| Live-update latency | Real server polls the mainframe **every ~5 seconds**; a job that moves `INPUT → ACTIVE → OUTPUT` faster than that can have its `ACTIVE` state never observed or reported | Documented limitation ([docs/api.md](api.md)), not hypothetical |

### 4.4 What's explicitly out of scope today (the gap §6–§9 close)

- No role-based access control — any logged-in user can submit/cancel any job; no teams, permissions, or per-user job isolation beyond the mainframe's own single shared account.
- No deployment pipeline — runs via `npm run dev` / `npm run build`; no CI, no hosting target, no containerization.
- No multi-mainframe or multi-tenant support — one `.env` per server process, one mainframe connection at a time.
- No alerting beyond the open SSE connection.
- No disaster-recovery story for the SQLite file (history, schedules, chains, and users all live in one unbacked-up local file).

---

## 5. User flows

**5.1 Today (single org, single mainframe) — unchanged by this PRD**
1. Log in. 2. Write or load JCL in the editor. 3. Submit; watch it move `INPUT → ACTIVE → OUTPUT` live via the job stream. 4. Read spool output in-browser. 5. Optionally chain several JCL steps, or schedule one to run later/recurringly.

**5.2 New: joining a team (P1)**
1. An admin creates an organization and connects one or more z/OSMF environments (dev/test/prod), each with its own credentials.
2. The admin invites teammates by email; each gets a role (`viewer`, `operator`, `admin`).
3. An operator logs in, picks an environment from a switcher in the header, and everything else (submit, history, chains, schedules) scopes to that environment automatically.

**5.3 New: being notified instead of watching (P1)**
1. A user (or an admin, for the whole org) configures a notification target: an email address or a webhook URL.
2. They choose what to be notified about: any job failure, a specific chain's completion, a specific schedule's failures only, etc.
3. Spoolify fires the notification the moment it observes the matching event — no open browser tab required.

**5.4 New: AI-assisted triage (P1)**
1. A job ends with `ABEND S0C7` (or any non-zero result). The job detail view shows an "Explain this" action.
2. Spoolify sends the job's JCL, return code, and relevant spool output (JESMSGLG/JESYSMSG) to the configured LLM with a fixed system prompt that forbids inventing dataset names or fixes not grounded in the provided text.
3. The response is shown as a plain-language explanation plus (optionally) a suggested JCL diff. The user reviews and submits manually — the AI never submits on its own (§3).

**5.5 New: CI/CD-triggered run (P1)**
1. A pipeline (GitHub Actions, Jenkins) calls `POST /api/jobs` with a service-account API key instead of a session cookie.
2. The pipeline polls `GET /api/jobs/:id` or registers a webhook callback and gates its own next step on the job's final return code.

---

## 6. Functional requirements

Areas: WEB = web app, API, PIPE = scheduler/chain engine, PPL = people/auth/org, AI = AI assist, OPS = deploy.

| ID | Requirement | Phase | Area |
|---|---|---|---|
| FR-01…09 | *(existing, see §4.2 / [docs/api.md](api.md))* — job submit/list/get/cancel, spool file list/read, SSE stream, history list/get/delete. | Shipped | API/WEB |
| FR-10…13 | *(existing)* — login/logout/me, schedule create/list/pause-resume/delete, chain start/list/cancel. | Shipped | API/WEB |
| FR-14 | Automated test suite covers every documented endpoint and the chain/scheduler state machines, runs in CI on every PR. | Phase 1 | OPS |
| FR-15 | Real-server status detection no longer silently misses a transition: either shorten the poll interval below the shortest observed job lifetime, or add a push/callback path where the z/OSMF version supports it, with the gap and its cause surfaced to the user when it can't be closed. | Phase 1 | API |
| FR-16 | Job history retention is a documented, configurable policy (age- and/or size-based), not a hardcoded 500-row cap; rows are archived, not silently dropped, when the policy would otherwise delete something no export has captured. | Phase 1 | API |
| FR-17 | An `organizations` resource exists. Every user, environment, schedule, chain, and job-history row belongs to exactly one organization. | Phase 2 | PPL |
| FR-18 | Each organization can register 1+ mainframe environments (z/OSMF base URL + credentials), each independently health-checked; a disabled/unreachable environment is clearly flagged, not silently retried forever. | Phase 2 | API |
| FR-19 | Users have one of `viewer`, `operator`, `admin` per organization. `viewer` cannot submit/cancel/manage; `operator` can do everything except manage users/environments/notification targets; `admin` can do everything. Every write endpoint enforces this server-side, not just in the UI. | Phase 2 | PPL |
| FR-20 | A user with access to more than one environment can switch between them from the web app; every list/submit/history view scopes to the selected environment. | Phase 2 | WEB |
| FR-21 | Notification targets (email, webhook) can be created, scoped to an org or a user, and subscribed to one or more event types (job failure, chain completion/failure, schedule failure). Delivery is retried with backoff and failures are visible to an admin. | Phase 2 | API |
| FR-22 | A dataset/PDS browser lists datasets and members the environment's mainframe user can see and renders member content read-only, reusing the existing spool-file viewer component. | Phase 2 | WEB/API |
| FR-23 | An "Explain this job" action sends a failed job's JCL + return code + spool output to a configured LLM and renders a plain-language explanation; the system prompt forbids fabricating dataset names, JCL, or fixes not grounded in the supplied text, and every AI response is visually marked as AI-generated. | Phase 2 | AI |
| FR-24 | "Suggest a fix" extends FR-23 with a proposed JCL diff the user can open directly in the editor; it is never auto-applied or auto-submitted. | Phase 2 | AI |
| FR-25 | A service-account API key type exists, scoped like a user (org + role) but without a password/session, for CI/CD callers. Keys can be created, listed (prefix only after creation), and revoked by an admin. | Phase 2 | PPL/API |
| FR-26 | `POST /api/jobs` accepts an optional `callbackUrl`; when the job reaches `OUTPUT`, Spoolify POSTs the final job object to it once, with retry — giving CI/CD a push alternative to polling. | Phase 2 | API |
| FR-27 | The server and web app run from container images with a documented CI pipeline (build, test, image push) and a scripted deploy. | Phase 2, stretch | OPS |
| FR-28 | Job/schedule/chain data moves from the single SQLite file to a managed relational store with per-organization row isolation enforced at the query layer; a migration path from existing SQLite data is provided and tested. | Phase 2, stretch | OPS |

---

## 7. Non-functional requirements

All of these are targets; measure them.

| ID | Requirement |
|---|---|
| NFR-01 | No regression in existing endpoint behavior while FR-14 through FR-21 land — the existing [docs/api.md](api.md) contract keeps working for the single-org, single-environment case throughout Phase 2. |
| NFR-02 | p95 time from a real job's actual mainframe state change to that change appearing in the browser: ≤ 5 s today, target ≤ 2 s once FR-15 lands, on whatever polling/push path the target z/OSMF supports. |
| NFR-03 | Zero cross-organization data leakage: a query bug that returns another org's job, schedule, or chain is treated as a security incident, not a normal bug, from the moment FR-17 ships. |
| NFR-04 | AI responses (FR-23/24) return within 5 s for the common case (single job, under ~2,000 lines of spool output) or clearly show a loading/streaming state; a timeout or model error degrades to "no AI suggestion available," never to a fabricated-looking blank. |
| NFR-05 | Webhook/email notification delivery (FR-21): first attempt within 10 s of the triggering event; delivery failures are retried at least 3 times with backoff before being marked failed and surfaced to an admin. |
| NFR-06 | Secrets (mainframe credentials, API keys, LLM API keys) are never logged, never returned in any API response body, and never committed to git — carried forward from the current project's own rule. |
| NFR-07 | Test suite (FR-14) runs in CI in under 5 minutes and blocks merge on failure. |

---

## 8. Architecture (target, end of Phase 2)

```mermaid
flowchart LR
  subgraph Client
    WEB["Web app (React + Vite)<br/>org/env switcher, JCL editor,<br/>jobs/history/chains/schedules,<br/>dataset browser, AI panel"]
  end
  subgraph Spoolify Platform
    API["API (Express)<br/>auth, RBAC, orgs, environments,<br/>notifications, API keys"]
    DB[("Postgres<br/>orgs, users, environments,<br/>history, schedules, chains, keys")]
    SCHED["Scheduler / chain engine<br/>(per-environment workers)"]
    NOTIF["Notification dispatcher<br/>email + webhook, retry/backoff"]
    AIS["AI assist service<br/>prompt construction + grounding"]
  end
  subgraph External
    ZOSMF1["z/OSMF — Env A (dev)"]
    ZOSMF2["z/OSMF — Env B (prod)"]
    LLM["Hosted LLM API"]
    HOOK["Slack/Teams/PagerDuty<br/>via generic webhook"]
    CI["CI/CD (GitHub Actions, Jenkins)"]
  end
  WEB <--> API
  API --> DB
  API --> SCHED
  SCHED --> ZOSMF1
  SCHED --> ZOSMF2
  API -->|job/chain/schedule events| NOTIF
  NOTIF --> HOOK
  AIS --> LLM
  WEB --> AIS
  CI -->|"POST /api/jobs + API key"| API
  API -->|callbackUrl| CI
```

Compared to today: **Scheduler/chain engine** becomes environment-aware instead of assuming one mainframe; **Postgres** replaces the single SQLite file once more than one org shares a deployment; **Notification dispatcher** and **AI assist service** are new, isolated services so a slow LLM call or a flaky webhook endpoint can never block job submission or the SSE stream.

---

## 9. Data contract deltas

Builds on the existing shapes in [docs/api.md](api.md); only additions/changes are shown.

### 9.1 Organization

```json
{
  "id": "org_8f2c",
  "name": "Acme Insurance",
  "createdAt": "2026-11-24T00:00:00Z",
  "aiEnabled": false
}
```

`aiEnabled` turns AI assist (FR-23/24) on for the organization. It is off by default, and an org admin changes it (SPOOL-77).

### 9.2 Environment

```json
{
  "id": "env_2a91",
  "orgId": "org_8f2c",
  "name": "prod",
  "zosmfBaseUrl": "https://zosmf.acme.example:443",
  "status": "healthy",
  "lastCheckedAt": "2026-11-24T00:00:00Z"
}
```
- `status`: `healthy | unreachable | auth_failed`. Credentials are never returned by any `GET`.

### 9.3 User (extends existing shape)

```json
{
  "username": "RUSHD",
  "orgId": "org_8f2c",
  "role": "operator"
}
```
- `role`: `viewer | operator | admin`, enforced server-side on every write route (FR-19).

### 9.4 Notification target

```json
{
  "id": "nt_551",
  "orgId": "org_8f2c",
  "kind": "webhook",
  "target": "https://hooks.slack.com/services/…",
  "events": ["job.failed", "chain.failed", "schedule.failed"],
  "createdBy": "RUSHD"
}
```

### 9.5 Job/history/chain/schedule shapes

Unchanged field-for-field from [docs/api.md](api.md), with one new required field on each: `environmentId`, replacing the implicit "the one mainframe this server talks to." `orgId` is derived server-side from the environment the request acts in (which the authenticated user/API key must be allowed to use) and is never client-supplied.

Phase 1 (FR-15) adds one optional field to job updates on `GET /api/stream` only: `missedStates`, the statuses a job passed through between two real-server polls without being seen (e.g. `["ACTIVE"]`). The mock never sets it, and `GET /api/jobs` never returns it. See [docs/api.md](api.md) §7.

### 9.6 AI explanation (ephemeral, not persisted by default)

```json
{
  "jobId": "HELLOJOB-JOB00015",
  "summary": "This job abended with S0C7 (data exception) in STEP1...",
  "suggestedJcl": null,
  "model": "provider/model-id",
  "generatedAt": "2026-11-24T00:00:00Z"
}
```

---

## 10. API contract additions (summary)

Full detail goes in [docs/api.md](api.md) as each ships; this is the shape of what's coming.

| Method + path | Purpose | Requires |
|---|---|---|
| `POST /api/orgs` / `GET /api/orgs/:id` | Create/read an organization | admin (platform) to create; org member or platform admin to read |
| `GET /api/orgs` | List visible organizations with the caller's role in each | signed in |
| `PATCH /api/orgs/:id` | Turn AI assist on or off for the organization | org admin |
| `POST /api/orgs/:id/environments` | Register a z/OSMF environment | org admin |
| `GET /api/orgs/:id/environments` | List an organization's environments (§9.2 shape, never credentials) | org member |
| `POST /api/orgs/:id/invites` | Invite a user with a role | org admin |
| `PATCH /api/users/:username` | Change a user's role | org admin |
| `POST /api/notifications` / `GET /api/notifications` | Create/list notification targets | org admin (create), operator+ (list own) |
| `GET /api/datasets?environmentId=` | List datasets visible to the environment's mainframe user | operator+ |
| `GET /api/datasets/:name/members?environmentId=` | List members of a partitioned dataset | operator+ |
| `GET /api/datasets/:name/members/:member` | Read a member's content | operator+ |
| `POST /api/jobs/:id/explain` | Run FR-23 AI explanation on a finished job | operator+ |
| `POST /api/jobs/:id/suggest-fix` | Run FR-24 AI fix suggestion | operator+ |
| `POST /api/keys` / `GET /api/keys` / `DELETE /api/keys/:id` | Create/list/revoke a service-account API key | org admin, logged in (not with a key) |
| `POST /api/jobs` (extended) | Accepts `environmentId` and optional `callbackUrl`. `environmentId` is required when the caller's organization has more than one environment, and may be left out when it has exactly one (NFR-01). The same holds for `POST /api/schedules` and `POST /api/chains`, and, as a query parameter, for every job/schedule/chain/history read and `GET /api/stream` (SPOOL-40; [docs/api.md](api.md) "Environment routing") | operator+ in the environment's organization, or valid API key |

Every existing endpoint in [docs/api.md](api.md) keeps working unchanged for a single-org, single-environment deployment through the end of Phase 2 (NFR-01).

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Multi-tenant migration (SQLite → Postgres, single-env → multi-env) breaks the existing single-org deployment mid-flight. | NFR-01 holds the existing contract fixed through Phase 2; migration is scripted and tested against a copy of real data before any shared deployment is moved. |
| AI assist hallucinates a fix that gets submitted against a real mainframe. | AI never submits (§3, FR-23/24); every response is marked as AI-generated; the grounding prompt is explicitly constrained to the supplied spool output. |
| Zero automated tests today means Phase 2 work is built on an unverified foundation. | Phase 1 (tests) is a hard prerequisite gate before Phase 2 RBAC/multi-tenancy work begins — correctness bugs in access control are far more expensive once two real orgs share a deployment. |
| No second mainframe environment has ever been tested against. | FR-18's environment health check and FR-17/20's environment-scoping are explicitly designed and tested against at least two independent z/OSMF endpoints before Phase 2 is called done. |

---

## 12. Roadmap and gates

Two phases. Phase 2 starts once Phase 1's gates pass — not on a fixed date.

### Phase 1 — Harden what exists
- FR-14 (tests), FR-15 (fix the polling blind spot), FR-16 (real retention policy).
- **Gate H1:** CI runs a test suite covering all 22 existing endpoints and the chain/scheduler state machines, and it's red/green, not aspirational.
- **Gate H2:** A job lifecycle shorter than today's 5-second poll interval is observed correctly in a controlled test, or the product clearly reports "state may have been missed" instead of silently dropping it.

### Phase 2 — Team-ready and AI-assisted
- FR-17–26 (organizations, environments, RBAC, notifications, dataset browser, AI assist, API keys/CI callback), plus FR-27/28 as stretch if time allows.
- **Gate T1:** Two distinct test organizations, each with their own environment and users, can use the same deployment with zero visibility into each other's jobs/history/chains/schedules (verified by an explicit cross-org access test, not just code review).
- **Gate T2:** A `viewer`-role user is blocked server-side (not just hidden in the UI) from every write endpoint.
- **Gate T3:** A webhook notification reaches a real endpoint (e.g., a test Slack channel) within NFR-05's bounds for a real job failure.
- **Gate T4:** FR-23's AI explanation is demonstrated against three real abend types (e.g., S0C7, JCL ERROR, CC 0008 user abend) and a human reviewer confirms each explanation is grounded in the actual spool output, not generic/fabricated.
- **Gate T5:** A CI pipeline (a real GitHub Actions workflow) submits a job via API key, receives a callback, and gates its own next step on the result, end to end.

---

## 13. Ownership

Five people, five different features, built end to end by one owner each wherever possible — that's the fastest way to let everyone work in parallel for the two weeks this takes. Campbell's organizations/environments/RBAC work is the one piece that's inherently a shared foundation rather than a standalone feature, so it's called out explicitly below rather than quietly creating a blocker.

| Person | Phase 1 | Phase 2 |
|---|---|---|
| **Campbell C** | Scheduler/chain state-machine tests, polling/push fix (FR-14 scheduler+chain tests, FR-15) | **Foundation:** organizations + environments backend (FR-17, FR-18), RBAC roles + server-side enforcement (FR-19), environment-scoped job/schedule/chain routing (FR-20 backend). Land FR-17/18 first — three other people's Phase 2 work depends on it (see Dependency notes below). |
| **Melina Fathidashtaki** | History retention policy + history endpoint tests (FR-16) | Notification targets + dispatcher: email + webhook delivery, retry, event wiring (FR-21) |
| **Nikol Baider** | Web app smoke tests; backfills docs for already-shipped features (jobs, chains, schedules, auth) | Org/environment switcher UI, RBAC-aware UI, dataset browser UI (FR-20 UI, FR-22 UI) |
| **Christian** | API contract doc upkeep ([docs/api.md](api.md)), job/auth endpoint tests; JCL editor/spool viewer tests | Dataset/PDS browser API, service-account API keys + CI/CD callback (FR-22 API, FR-25, FR-26) |
| **Rushd AlAshqar** | Mock-server tests; wires up CI so the test suite gates merges from day one | AI assist service: prompt construction, grounding, and the "never auto-submits" guardrail (FR-23, FR-24) |

**Dependency notes (minimize cross-person blocking).** Almost everything above runs in parallel because each person owns a different feature outright. Multi-tenancy is the one exception — organizations/environments/RBAC is infrastructure three other features sit on top of, not something any one of them can own alone. The unavoidable cross-person blockers, stated explicitly so nobody discovers them mid-sprint:

- **Campbell's FR-17/18 (orgs + environments) blocks:** Melina's notification targets (FR-21 data model), Christian's dataset API (FR-22 API), and Nikol's org/environment switcher UI (FR-20 UI). Campbell should land this before FR-19/20 for exactly this reason.
- **Campbell's FR-19 (RBAC roles + enforcement) blocks:** Christian's service-account API keys (FR-25, which are scoped like a user's role) and Nikol's RBAC-aware UI.
- **Campbell's FR-20 backend (environment-scoped routing) blocks:** Melina's event wiring (notifications fire off the now environment-aware scheduler/chain engine) and Nikol's switcher UI.
- **Christian's FR-22 API (dataset/PDS browser) blocks:** Nikol's dataset browser UI (the other half of FR-22).
- **Rushd's AI assist does *not* hard-depend on Campbell's work:** build and test the explain/suggest-fix flow against today's single-tenant model first; wire the per-org enable/disable toggle as a fast follow once FR-17 lands.

Every other Phase 1 and Phase 2 item has **no cross-person blocker** — each person's remaining tickets only ever depend on their own earlier ones.

---

## 14. Documentation that must exist alongside the code

This PRD says *what* to build. It is not where "how a feature actually works" belongs — that goes in its own doc in `docs/`, next to [docs/api.md](api.md) and [docs/setup.md](setup.md), so the next person (or agent) working on that area doesn't have to re-read the code to understand it. Every Phase 1/2 feature area gets its own file, written by the person who builds it, in the same PR as the code:

| Doc | Covers | Written when |
|---|---|---|
| `docs/testing.md` | Test suite structure, how to run it locally and in CI, what each suite covers | FR-14 |
| `docs/auth.md` | How login/sessions work today, then how RBAC roles are enforced | FR-19 (extends existing auth) |
| `docs/scheduling.md` | How one-off and cron schedules fire, survive restarts, and are now environment-scoped | FR-15/FR-20 |
| `docs/chains.md` | The chain state machine, how failures stop a chain, how it's now environment-scoped | FR-20 |
| `docs/environments.md` | How organizations and environments are modeled, health-checked, and switched between | FR-17/18 |
| `docs/datasets.md` | Read-only dataset and member browsing | FR-22 |
| `docs/notifications.md` | Event types, delivery, retry/backoff behavior | FR-21 |
| `docs/ai-assist.md` | Exactly what gets sent to the LLM, the grounding/guardrail prompt, and why it never auto-submits | FR-23/24 |
| `docs/ci-integration.md` | How a pipeline authenticates with an API key and consumes the job callback | FR-25/26 |
| `docs/deploy.md` | How the container images are built, configured and deployed | FR-27 |
| `docs/database.md` | SQLite and Postgres, how queries keep organizations apart, and moving an install to Postgres | FR-28 |

If a new feature area isn't on this list by the time it ships, that's a gap in the PR, not something to leave for later.

---

## 15. Agent working rules

- Stay inside your area's folder; changes to §8/§9/§10 (contracts) need a PR that edits this file and tags every owner whose area reads that contract.
- **Be self-documenting.** Every PR that adds or changes a core function creates or updates the matching doc in §14 in the same PR — not a follow-up ticket. A feature isn't "done" until its doc exists and a reader unfamiliar with the code could explain how it works from the doc alone.
- The existing single-org, single-environment behavior in [docs/api.md](api.md) must keep working unchanged until Phase 2's organization/environment work explicitly supersedes a given endpoint (NFR-01). Don't break the mock-server demo path while building multi-tenancy.
- No automated tests exist yet (§4.3) — Phase 1 work (FR-14) is a prerequisite for everything in Phase 2, not a parallel track. Don't build RBAC or multi-tenancy on an untested foundation.
- Never commit `.env`, mainframe credentials, API keys, LLM API keys, or the SQLite file's contents. Pin dependency versions.
- AI assist code (FR-23/24, owned by Rushd AlAshqar) must never call a mainframe write endpoint (`POST`/`DELETE`) on its own — the guardrail in §3 is a contract, not a suggestion.

---

## 16. References

- [BMC: Mainframe DevOps Tools Guide](https://www.bmc.com/it-solutions/mainframe-devops-tools.html) · [BMC AMI Ops](https://www.bmc.com/it-solutions/bmc-ami-ops.html)
- [Broadcom DevOps Suite (Endevor + Zowe tooling)](https://docs.broadcom.com/doc/devops-suite)
- [The New Stack: Zowe as the open mainframe keystone](https://thenewstack.io/open-mainframe-keystone-enterprise/)
- [Octopus Deploy: mainframe automation tools, 2026](https://octopus.com/devops/mainframe-modernization/mainframe-automation-tools/)
- [IBM: mainframe and the cloud with open source](https://ibm.com/think/insights/mainframe-and-the-cloud-its-easy-with-open-source)
- [Gartner, June 2026: mainframe exit projects and generative AI overestimation](https://www.gartner.com/en/newsroom/press-releases/2026-06-18-gartner-predicts-more-than-70-percent-of-mainframe-exit-projects-will-fail-due-to-overestimation-of-generative-ais-capabilities)
- [Ensono: 5 Talent Strategies for a Changing Mainframe Reality](https://www.ensono.com/wp-content/uploads/2026/04/5-Talent-Strategies-for-a-Changing-Mainframe-Reality.pdf)
- [Kyndryl: Bridging the mainframe skills gap / 2025 modernization report](https://www.kyndryl.com/au/en/perspectives/articles/2025/03/mainframe-skills-gap)
- [CIO Dive: mainframe modernization, workforce, generative AI](https://www.ciodive.com/news/mainframe-modernization-workforce-generative-ai-bmc/760175/)
- Project's own repository history and [docs/api.md](api.md) / [docs/setup.md](setup.md) for all "today" figures in §4.
