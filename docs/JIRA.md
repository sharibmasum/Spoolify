# JIRA.md: Ticket brief for the Jira agent

Companion to **PRD.md** (v2.2). PRD.md is the source of truth for *what* we build. This file lists *who does what* and *how to set up*. Every ticket links back to PRD sections, written as §N.

---

## 0. Instructions for the Jira agent

1. **Connect.** Use the Atlassian connector and find the Jira site and project **`SPOOL`**. If `SPOOL` doesn't exist or you can't write to it, stop and ask the human. Don't create a project.
2. **Find the people.** Look up the account IDs of **Campbell C, Melina Fathidashtaki, Nikol Baider, Christian, Rushd AlAshqar** by display name. If a name matches more than one user, or none, stop and ask. Never guess an assignee.
3. **Avoid duplicates.** Before creating any issue, search `project = SPOOL AND summary ~ "<Ref>"` (for example `"CC-01"`). If it exists, skip it and record the existing key.
4. **Create epics first** (§3), then every ticket in §5 as a **Task** whose parent is its epic.
   - Summary: `<Ref> · <Title>`, for example `CC-01 · Scheduler state-machine tests`.
   - Assignee: the ticket's owner.
   - Priority: Phase 1 → Highest, Phase 2 → High, stretch → Medium.
   - Labels: the area label, `phase-1`/`phase-2`/`stretch`, and any `gate-*` listed.
   - Story points, if the field exists: S = 2, M = 3, L = 5.
   - Description: use the template below.
5. **Link dependencies.** After every issue exists, add an **"is blocked by"** link for each ID in a ticket's *Blocked by* list. *Soft deps* go in the description only; don't link them. Pay special attention to the tickets flagged **⚠️ cross-person** in §5 and listed in §7 — these are the only hard blockers between different people's work, and they must be linked correctly so nobody starts blocked work early by accident.
6. **Don't change workflow status.** Everything starts in **To Do**. Don't create sprints.
7. **Report back.** Finish with a table of Ref → Jira key → assignee, plus any failures.

**Description template**

```
Ref: <Ref>  ·  PRD: <sections>  ·  Size: <S|M|L>
Soft deps: <refs or "none">

<Description paragraph(s) from this file>

Acceptance criteria
- [ ] ...

Setup: see JIRA.md §2 (<subsection>) if relevant.
```

---

## 1. Team and areas

Matches PRD §13 Ownership exactly. Five people, five features, each owned end to end wherever possible, so everyone can work in parallel for the two weeks this takes. Campbell's area includes the one piece of shared foundation (organizations/environments/RBAC) that the other four features sit on top of — see §7 for exactly where that creates a cross-person dependency.

| Person | Area | Area label |
|---|---|---|
| **Campbell C** | Scheduler/chain reliability, **and** organizations/environments/RBAC (the shared multi-tenancy foundation) | `area-scheduling` |
| **Melina Fathidashtaki** | History retention, notification dispatcher | `area-notifications` |
| **Nikol Baider** | Web app (smoke tests, org/env switcher, RBAC UI, dataset browser UI) | `area-web` |
| **Christian** | API contract docs, job/auth tests, dataset/PDS API, service-account keys + CI/CD callback | `area-api` |
| **Rushd AlAshqar** | Mock-server tests + CI wiring, AI assist service | `area-ai` |

---

## 2. Setup guide

The setup tickets point here.

### 2.1 Accounts

| Account | Who | Purpose | Notes |
|---|---|---|---|
| GitHub (`Spoolify` repo) | All | Code | Already exists; everyone has push access |
| Jira `SPOOL` | All | Tasks | Already exists |
| IBM Z Xplore | All (per [docs/setup.md](setup.md)) | Shared training mainframe, z/OSMF target | Free account; see docs/setup.md §3 |
| LLM provider (for AI assist, FR-23/24) | Rushd AlAshqar | Hosted model API for "explain"/"suggest a fix" | Pick one provider and pin the model ID in `config/llm.yaml`; never hard-code it elsewhere. Starts **off by default** per org — this is a helpful-tool feature, not billed to anyone, so keep the config simple (one key, one pinned model). |
| Test webhook target | Melina Fathidashtaki | A throwaway Slack/Discord incoming-webhook URL to verify FR-21 delivery end to end | Don't point notification tests at a real team channel |
| Postgres (local, stretch only) | Whoever picks up FR-28 | Local dev database for the SQLite → Postgres migration path | `docker run postgres:16` is enough; no shared/hosted instance needed yet |

### 2.2 Local machine (everyone)

- Follow [docs/setup.md](setup.md) top to bottom first — Node 22.11+, the Zowe CLI, and a working Z Xplore connection are prerequisites for anything in `server/`.
- Clone the repo, then:
  ```bash
  cd server && npm install
  cd ../web && npm install
  ```
- Copy `server/.env.example` → `server/.env` and fill in only what your area needs. The mock server (`npm run mock` in `server/`) needs none of it — use it for anything that doesn't specifically require a real mainframe round-trip (most Phase 1/2 work doesn't).
- Read [CLAUDE.md](../CLAUDE.md) for the repo layout (`server/routes` / `server/lib` / `server/scripts`, `web/src/pages` / `web/src/lib` / `web/src/components`) before adding new files.
- **Test tooling:** there's no shared test-harness ticket — whoever's test PR lands first adds `vitest` (or `jest` + `supertest`) as a dependency and the `npm test` script in `server/package.json`. It's a few lines; don't treat it as a blocker, and don't wait for someone else to do it.

### 2.3 Environment variables — additions this phase

`server/.env.example` only has mainframe settings today. As the tickets below land, add (don't invent more than listed):

```
# Phase 2 — organizations/environments (CC-04)
# Environment credentials are stored per row in the DB, encrypted with this key (docs/environments.md)
SPOOLIFY_SECRET_KEY=        # 64 hex characters
ENV_HEALTH_CHECK_MS=        # optional, default 300000

# Phase 2 — AI assist (RA-03), off by default per org
LLM_PROVIDER=
LLM_API_KEY=
LLM_MODEL=

# Phase 2 — notifications (MF-04/MF-05)
SMTP_URL=                   # optional, only if email delivery is implemented
WEBHOOK_TIMEOUT_MS=10000

# Phase 2, stretch — Postgres migration (FR-28)
DATABASE_URL=
```

### 2.4 Read before building

- **Everyone:** [docs/PRD.md](PRD.md) in full, especially §3 (locked decisions), §6 (functional requirements), §13 (ownership + dependency notes), and §14 (the doc your feature needs).
- **Everyone:** [docs/api.md](api.md) — the existing contract. Don't break it for the single-org, single-environment case (NFR-01) while Phase 2 lands.
- **Melina, Christian, Nikol:** PRD §13's "Dependency notes" before starting any Phase 2 ticket — know which of your tickets is blocked on Campbell (or, for Nikol's dataset UI, on Christian) before you start, so you don't accidentally start blocked work early.
- **Campbell:** you're the one dependency everyone else is waiting on. Land FR-17/18 (orgs + environments) before FR-19/20 — see §7.
- **Rushd:** PRD §3's AI feature framing row and FR-23/24 — the "never auto-submits" guardrail is a contract, not a suggestion. Your AI work does not need to wait on Campbell (see §7).

---

## 3. Epics

| Epic ref | Name | Owner | PRD refs |
|---|---|---|---|
| EP-0 | Test suite & CI | Campbell C, Christian, Rushd AlAshqar | FR-14, NFR-07, Gate H1 |
| EP-1 | Live-update reliability | Campbell C | FR-15, NFR-02, Gate H2 |
| EP-2 | History retention | Melina Fathidashtaki | FR-16 |
| EP-3 | Organizations, environments & RBAC (foundation) | Campbell C | FR-17, FR-18, FR-19, FR-20 (backend), Gate T1, Gate T2 |
| EP-4 | Notifications | Melina Fathidashtaki | FR-21, Gate T3 |
| EP-5 | Dataset/PDS browser | Christian, Nikol Baider | FR-22 |
| EP-6 | AI assist | Rushd AlAshqar | FR-23, FR-24, Gate T4 |
| EP-7 | API keys & CI/CD integration | Christian | FR-25, FR-26, Gate T5 |
| EP-8 | Web app: team features | Nikol Baider | FR-20 (UI), FR-19 (UI) |
| EP-9 | Deploy & storage (stretch) | Unassigned — pick up only if Phase 2 gates pass with time to spare | FR-27, FR-28 |

Epic description: "See PRD.md. Tickets under this epic: `<refs>`."

## 4. Gates

Gates are tracked as labels. A gate passes when every ticket carrying its label is Done and the check below is met (PRD §12).

| Label | Pass condition |
|---|---|
| `gate-H1` | CI runs a test suite covering all 22 existing endpoints and the chain/scheduler state machines, and it's red/green, not aspirational |
| `gate-H2` | A job lifecycle shorter than the 5-second poll interval is observed correctly in a controlled test, or the product clearly reports the gap instead of silently dropping it |
| `gate-T1` | Two distinct test organizations, each with their own environment and users, see zero cross-org visibility into jobs/history/chains/schedules |
| `gate-T2` | A `viewer`-role user is blocked server-side (not just hidden in the UI) from every write endpoint |
| `gate-T3` | A webhook notification reaches a real test endpoint within NFR-05's bounds for a real job failure |
| `gate-T4` | AI explanation demonstrated against three real abend types, each confirmed grounded in actual spool output by a human reviewer |
| `gate-T5` | A real CI pipeline submits a job via API key, gets a callback, and gates its own next step on the result, end to end |

---

## 5. Tickets

Every ticket's **Blocked by** says exactly what it waits on. Plain refs (e.g. `CC-01`) are same-person, sequencing-only — expected, not a problem. Anything marked **⚠️ cross-person** is a real dependency on someone else's work; these are also summarized in §7 so nobody has to hunt through every ticket to find them.

### EP-0 · Test suite & CI

#### CC-01 · Scheduler state-machine tests
- **Owner:** Campbell C · **Phase 1** · Size M · Labels: `area-scheduling`, `phase-1`, `gate-H1` · Blocked by: none · PRD §6 FR-14
- Cover: create (cron and runAt), list, pause/resume, delete, restart re-arming behavior, and the "missed `runAt` fires once on restart" rule from [docs/api.md](api.md).
- **Acceptance:**
  - [ ] A simulated restart test proves re-arming matches the documented behavior.

#### CC-02 · Chain state-machine tests
- **Owner:** Campbell C · **Phase 1** · Size M · Labels: `area-scheduling`, `phase-1`, `gate-H1` · Blocked by: none · PRD §6 FR-14
- Cover: start, list, cancel, step state transitions (`pending`→`running`→`succeeded`/`failed`/`skipped`), the `CC 0004` pass/fail threshold, the 30-minute step timeout, and the "restart marks running chains failed" rule.
- **Acceptance:**
  - [ ] A chain with a deliberately failing middle step ends with the correct `skipped` tail.

#### CH-01 · API contract doc upkeep + job/auth endpoint tests
- **Owner:** Christian · **Phase 1** · Size M · Labels: `area-api`, `phase-1`, `gate-H1` · Blocked by: none · PRD §6 FR-14
- Cover: job submit/list/get/cancel, spool file list/read, SSE stream connect/heartbeat, login/logout/me. Keep [docs/api.md](api.md) accurate as Phase 1 changes (retention policy, polling behavior) land.
- **Acceptance:**
  - [ ] Every job/auth endpoint in [docs/api.md](api.md) has at least one passing and one failing-input test.

#### CH-02 · JCL editor/spool viewer tests
- **Owner:** Christian · **Phase 1** · Size S · Labels: `area-api`, `phase-1`, `gate-H1` · Blocked by: none · PRD §6 FR-14
- Frontend component tests for the CodeMirror JCL editor and the spool output viewer.
- **Acceptance:**
  - [ ] Template insertion, syntax highlighting, and spool content rendering all have passing tests.

#### RA-01 · Mock-server test coverage
- **Owner:** Rushd AlAshqar · **Phase 1** · Size S · Labels: `area-ai`, `phase-1`, `gate-H1` · Blocked by: none · PRD §6 FR-14
- Cover the mock-only behaviors: `mockResult` selection, `mockStreamStopped`, and that the mock and real server agree on the shared job shape (contract parity check).
- **Acceptance:**
  - [ ] A parity test fails loudly if the mock and real server's job shape diverge.

#### RA-02 · Wire CI to run the test suite on every PR
- **Owner:** Rushd AlAshqar · **Phase 1** · Size S · Labels: `area-ai`, `phase-1`, `gate-H1` · Blocked by: none (set this up day one, even before other tests exist — it gates more as they land) · PRD §7 NFR-07
- A GitHub Actions workflow running `npm test` in `server/` (and any `web/` tests that exist) on every PR, blocking merge on failure, finishing in under 5 minutes.
- **Acceptance:**
  - [ ] A PR with a deliberately broken test is blocked from merging.

### EP-1 · Live-update reliability

#### CC-03 · Fix the polling blind spot
- **Owner:** Campbell C · **Phase 1** · Size M · Labels: `area-scheduling`, `phase-1`, `gate-H2` · Blocked by: none · PRD §6 FR-15, §7 NFR-02
- Either shorten the real-server poll interval below the shortest observed job lifetime, or add a push/callback path where the target z/OSMF version supports it. Where the gap can't be closed, surface it to the user (don't silently drop the state).
- **Acceptance:**
  - [ ] A job lifecycle shorter than the old 5-second interval is observed correctly in a controlled test, or the UI clearly says state may have been missed.

### EP-2 · History retention

#### MF-01 · Real history retention policy
- **Owner:** Melina Fathidashtaki · **Phase 1** · Size M · Labels: `area-notifications`, `phase-1` · Blocked by: none · PRD §6 FR-16
- Replace the hardcoded 500-row cap with a documented, configurable policy (age and/or size based). Rows that would otherwise be dropped are archived, not deleted, unless no export has captured them.
- **Acceptance:**
  - [ ] The policy is documented in [docs/api.md](api.md) and configurable without a code change.

#### MF-02 · History endpoint tests
- **Owner:** Melina Fathidashtaki · **Phase 1** · Size S · Labels: `area-notifications`, `phase-1`, `gate-H1` · Blocked by: MF-01 · PRD §6 FR-14
- Cover list/get/delete, every filter combination (`owner`, `name`, `status`, `from`/`to`), and the new retention policy's archival behavior.
- **Acceptance:**
  - [ ] A retention-policy test proves archived rows are retrievable, not gone.

### EP-3 · Organizations, environments & RBAC (foundation)

This epic is the one shared foundation in the whole roadmap — three other people's Phase 2 tickets wait on parts of it (full map in §7). Do FR-17/18 first.

#### CC-04 · Organizations + environments data model + API
- **Owner:** Campbell C · **Phase 2** · Size L · Labels: `area-scheduling`, `phase-2`, `gate-T1` · Blocked by: none (Phase 1 gates must pass first) · PRD §6 FR-17, FR-18, §9.1, §9.2, §10
- `organizations` and `environments` resources. Every user, environment, schedule, chain, and job-history row gets an `orgId` (derived from the authenticated user/API key, never client-supplied). Each environment is a z/OSMF base URL + credentials, independently health-checked (`healthy | unreachable | auth_failed`); credentials never returned by any `GET`.
- **Do this first** — MF-03, CH-03, and NB-03 (below) are all ⚠️ blocked on this ticket specifically.
- **Acceptance:**
  - [ ] `POST /api/orgs` / `GET /api/orgs/:id` and `POST /api/orgs/:id/environments` work per §10.
  - [ ] A disabled/unreachable environment is clearly flagged, not silently retried forever.
  - [ ] Tested against at least two independent z/OSMF endpoints (PRD §11 risk).
  - [ ] Existing single-org, single-environment installs migrate to one default org/environment with zero data loss (NFR-01).

#### CC-05 · RBAC roles + server-side enforcement
- **Owner:** Campbell C · **Phase 2** · Size L · Labels: `area-scheduling`, `phase-2`, `gate-T2` · Blocked by: CC-04 · PRD §6 FR-19, §9.3
- Add `role` (`viewer | operator | admin`) per org per user. Every write endpoint enforces it server-side — not just hidden in the UI.
- **CH-04 and NB-04 (below) are ⚠️ blocked on this ticket.**
- **Acceptance:**
  - [ ] A `viewer` hitting any write endpoint directly (curl, not the UI) gets `403`.

#### CC-06 · Environment-scoped job/schedule/chain routing
- **Owner:** Campbell C · **Phase 2** · Size L · Labels: `area-scheduling`, `phase-2`, `gate-T1` · Blocked by: CC-04 · PRD §6 FR-20, §9.5
- Scheduler and chain engine become environment-aware: `environmentId` required on submit; every list/history view scopes to the selected environment.
- **MF-06 and NB-03 (below) are ⚠️ blocked on this ticket.**
- **Acceptance:**
  - [ ] A schedule/chain created against environment A never fires against environment B.

#### CC-07 · Cross-org isolation test suite
- **Owner:** Campbell C · **Phase 2** · Size M · Labels: `area-scheduling`, `phase-2`, `gate-T1`, `gate-T2` · Blocked by: CC-05, CC-06 · PRD §7 NFR-03, §12 Gate T1/T2
- An explicit automated test (not just code review) proving two orgs sharing a deployment have zero visibility into each other's jobs/history/chains/schedules, and that role enforcement holds on every write route.
- **Acceptance:**
  - [ ] Gate T1 and Gate T2 both pass from this suite alone.

### EP-4 · Notifications

#### MF-03 · Notification targets data model + API
- **Owner:** Melina Fathidashtaki · **Phase 2** · Size M · Labels: `area-notifications`, `phase-2` · **Blocked by: CC-04 ⚠️ cross-person (needs the organizations resource to scope `orgId`)** · PRD §6 FR-21, §9.4, §10
- `POST /api/notifications` / `GET /api/notifications`: email or webhook target, scoped to an org or a user, subscribed to one or more event types.
- **Acceptance:**
  - [ ] Targets and their event subscriptions persist and list correctly.

#### MF-04 · Webhook delivery + retry/backoff
- **Owner:** Melina Fathidashtaki · **Phase 2** · Size M · Labels: `area-notifications`, `phase-2`, `gate-T3` · Blocked by: MF-03 · PRD §6 FR-21, §7 NFR-05
- Generic single-POST JSON webhook delivery (works with Slack/Teams/PagerDuty's own incoming-webhook URLs). First attempt within 10 s; at least 3 retries with backoff before marking failed.
- **Acceptance:**
  - [ ] A real test webhook (see §2.1) receives a job-failure notification within NFR-05's bounds — this is Gate T3.

#### MF-05 · Email delivery
- **Owner:** Melina Fathidashtaki · **Phase 2** · Size S · Labels: `area-notifications`, `phase-2` · Blocked by: MF-03 · PRD §6 FR-21
- Same event wiring as MF-04, email transport instead of webhook.
- **Acceptance:**
  - [ ] A job failure triggers a readable email to the configured address.

#### MF-06 · Event wiring into the dispatcher
- **Owner:** Melina Fathidashtaki · **Phase 2** · Size S · Labels: `area-notifications`, `phase-2` · **Blocked by: MF-04, and CC-06 ⚠️ cross-person (events come from the now environment-aware scheduler/chain engine)** · PRD §6 FR-21
- Wire `job.failed`, `chain.failed`/`chain.completed`, `schedule.failed` events from the scheduler/chain engine into the dispatcher, without blocking job submission or the SSE stream if the dispatcher is slow.
- **Acceptance:**
  - [ ] A deliberately slow/broken webhook endpoint never delays a job's own status update to the browser.

### EP-5 · Dataset/PDS browser

#### CH-03 · Dataset/PDS browser API
- **Owner:** Christian · **Phase 2** · Size M · Labels: `area-api`, `phase-2` · **Blocked by: CC-04 ⚠️ cross-person (needs the environments resource to scope by `environmentId`)** · PRD §6 FR-22, §10
- `GET /api/datasets?environmentId=` and `GET /api/datasets/:name/members/:member`, listing/reading what the environment's mainframe user can see.
- **NB-05 (below) is ⚠️ blocked on this ticket.**
- **Acceptance:**
  - [ ] Read-only; reuses the existing spool-file content-reading code path rather than duplicating it.

#### NB-05 · Dataset/PDS browser UI
- **Owner:** Nikol Baider · **Phase 2** · Size M · Labels: `area-web`, `phase-2` · **Blocked by: CH-03 ⚠️ cross-person** · PRD §6 FR-22
- Reuses the existing spool-file viewer component (per CLAUDE.md's "reuse what exists" rule) to render dataset/member content read-only.
- **Acceptance:**
  - [ ] Visually and behaviorally consistent with the existing spool output viewer.

### EP-6 · AI assist

#### RA-03 · LLM integration scaffolding
- **Owner:** Rushd AlAshqar · **Phase 2** · Size M · Labels: `area-ai`, `phase-2` · Blocked by: none · PRD §6, config in §2.1
- Provider/key config (`config/llm.yaml`, pinned model ID — never hard-coded elsewhere). Build against today's single-tenant model; the per-org on/off switch comes later (see RA-04's soft dep).
- **Acceptance:**
  - [ ] AI assist calls work end to end against the mock server with no org/environment model required yet.

#### RA-04 · "Explain this job" (FR-23)
- **Owner:** Rushd AlAshqar · **Phase 2** · Size M · Labels: `area-ai`, `phase-2`, `gate-T4` · Blocked by: RA-03 · Soft dep: CC-04 (only for the per-org enable/disable toggle — build and ship the explain flow itself without waiting) · PRD §6 FR-23, §9.6, §10
- `POST /api/jobs/:id/explain`: sends JCL + return code + spool output to the LLM with a grounding system prompt that forbids inventing dataset names/fixes. Every response is visually marked AI-generated. Once CC-04 lands, add the "off by default per org" toggle as a small follow-up — don't block the core feature on it.
- **Acceptance:**
  - [ ] Demonstrated against three real abend types (S0C7, JCL ERROR, CC 0008), each confirmed grounded by a human reviewer — this is Gate T4.
  - [ ] A timeout/model error degrades to "no AI suggestion available," never a fabricated-looking blank (NFR-04).

#### RA-05 · "Suggest a fix" (FR-24)
- **Owner:** Rushd AlAshqar · **Phase 2** · Size M · Labels: `area-ai`, `phase-2` · Blocked by: RA-04 · PRD §6 FR-24
- `POST /api/jobs/:id/suggest-fix`: extends RA-04 with a proposed JCL diff the user can open in the editor. Never auto-applied or auto-submitted.
- **Acceptance:**
  - [ ] The diff opens in the existing JCL editor component; nothing submits without an explicit user click.

#### RA-06 · AI guardrail tests
- **Owner:** Rushd AlAshqar · **Phase 2** · Size S · Labels: `area-ai`, `phase-2`, `gate-T4` · Blocked by: RA-04, RA-05 · PRD §3 (AI feature framing), §15
- An automated test proving the AI-assist code path never calls a mainframe write endpoint (`POST`/`DELETE`) on its own, under any response from the LLM (including a deliberately malicious/fabricated one).
- **Acceptance:**
  - [ ] A mocked LLM response that tries to trigger a submit is provably inert.

### EP-7 · API keys & CI/CD integration

#### CH-04 · Service-account API keys
- **Owner:** Christian · **Phase 2** · Size M · Labels: `area-api`, `phase-2`, `gate-T5` · **Blocked by: CC-05 ⚠️ cross-person (keys are scoped like a user, with a role)** · PRD §6 FR-25, §10
- `POST /api/keys` / `DELETE /api/keys/:id`: scoped like a user (org + role), no password/session. Keys are shown once on creation; only a prefix is listable afterward.
- **Acceptance:**
  - [ ] A revoked key is rejected immediately, not on next restart.

#### CH-05 · Job callback URL
- **Owner:** Christian · **Phase 2** · Size S · Labels: `area-api`, `phase-2`, `gate-T5` · Blocked by: CH-04 · PRD §6 FR-26
- `POST /api/jobs` accepts optional `callbackUrl`; on reaching `OUTPUT`, Spoolify POSTs the final job object once, with retry.
- **Acceptance:**
  - [ ] A real GitHub Actions workflow submits a job via API key, receives the callback, and gates its next step on the result — this is Gate T5.

### EP-8 · Web app: team features

#### NB-01 · Web app smoke tests
- **Owner:** Nikol Baider · **Phase 1** · Size S · Labels: `area-web`, `phase-1` · Blocked by: none · PRD §6 FR-14
- Smoke-test the critical flows end to end against the mock server: login, submit a job, build and run a chain, create a schedule.
- **Acceptance:**
  - [ ] Each flow has one passing test that exercises the real UI, not just the API.

#### NB-02 · Backfill docs for shipped features
- **Owner:** Nikol Baider · **Phase 1** · Size M · Labels: `area-web`, `phase-1` · Blocked by: none · PRD §14
- Write the initial versions of `docs/auth.md`, `docs/scheduling.md`, `docs/chains.md` describing how today's (pre-RBAC, pre-multi-env) login/scheduling/chain behavior actually works, so Phase 2 tickets extend a real doc instead of starting from nothing.
- **Acceptance:**
  - [ ] All three docs exist and match current (Phase 1) behavior exactly.

#### NB-03 · Org/environment switcher UI
- **Owner:** Nikol Baider · **Phase 2** · Size M · Labels: `area-web`, `phase-2`, `gate-T1` · **Blocked by: CC-04 and CC-06 ⚠️ cross-person (needs the org/environment API and environment-scoped routing both working)** · PRD §6 FR-20
- A switcher in the header; every list/submit/history view scopes to the selected environment automatically.
- **Acceptance:**
  - [ ] Switching environments never shows stale data from the previous one (no flash of wrong-environment jobs).

#### NB-04 · RBAC-aware UI
- **Owner:** Nikol Baider · **Phase 2** · Size M · Labels: `area-web`, `phase-2`, `gate-T2` · **Blocked by: CC-05 ⚠️ cross-person** · PRD §6 FR-19
- Hide/disable write actions (submit, cancel, manage schedules/chains, manage users/environments/notifications) based on the logged-in user's role. UI hiding is a convenience; CC-05's server-side check is the real guardrail.
- **Acceptance:**
  - [ ] A `viewer` sees no submit/cancel/manage controls at all.

### EP-9 · Deploy & storage (stretch — pick up only with time to spare)

#### TBD-01 · Containerize server + web
- **Owner:** Unassigned · **Stretch** · Size M · Labels: `phase-2`, `stretch` · Blocked by: CC-07 · PRD §6 FR-27
- Container images for `server/` and `web/`, with a CI pipeline (build, test, image push) and a scripted deploy.
- **Acceptance:**
  - [ ] A fresh environment runs both images with no manual `npm install`/`npm run dev` steps.

#### TBD-02 · SQLite → Postgres migration
- **Owner:** Unassigned · **Stretch** · Size L · Labels: `phase-2`, `stretch` · Blocked by: CC-07 · PRD §6 FR-28
- Move job/schedule/chain data to a managed relational store with per-organization row isolation enforced at the query layer. Migration path from existing SQLite data, tested against a copy of real data.
- **Acceptance:**
  - [ ] Zero data loss, verified by row-count and spot-check comparison, against a copy of real accumulated data.

---

## 6. Summary by owner

| Owner | Phase 1 | Phase 2 | Stretch |
|---|---|---|---|
| Campbell C | CC-01, CC-02, CC-03 | CC-04, CC-05, CC-06, CC-07 | — |
| Melina Fathidashtaki | MF-01, MF-02 | MF-03, MF-04, MF-05, MF-06 | — |
| Nikol Baider | NB-01, NB-02 | NB-03, NB-04, NB-05 | — |
| Christian | CH-01, CH-02 | CH-03, CH-04, CH-05 | — |
| Rushd AlAshqar | RA-01, RA-02 | RA-03, RA-04, RA-05, RA-06 | — |
| Unassigned | — | — | TBD-01, TBD-02 |

**Critical path to Phase 2 start:** every Phase 1 ticket above runs fully in parallel (no shared Phase 1 blockers) → Gate H1/H2 pass once they're all Done → **CC-04 is the one ticket the rest of Phase 2 waits on**, so Campbell should start it immediately once Phase 2 opens.

---

## 7. Cross-person dependency map (read this before starting Phase 2)

This is the complete list of places one person's ticket is blocked by a *different* person's ticket. Everything not listed here has no cross-person blocker — start it whenever its own phase is open.

| Blocked ticket | Owner | Waits on | Owner | Why |
|---|---|---|---|---|
| MF-03 (notification targets) | Melina | CC-04 (orgs + environments) | Campbell | Notification targets are scoped to an `orgId` |
| CH-03 (dataset API) | Christian | CC-04 (orgs + environments) | Campbell | Dataset API is scoped by `environmentId` |
| NB-03 (org/env switcher UI) | Nikol | CC-04 **and** CC-06 | Campbell | Needs both the org/environment API and environment-scoped routing live |
| CH-04 (API keys) | Christian | CC-05 (RBAC roles) | Campbell | Keys are scoped like a user, with a role |
| NB-04 (RBAC UI) | Nikol | CC-05 (RBAC roles) | Campbell | Needs real roles to hide/disable controls by |
| MF-06 (event wiring) | Melina | CC-06 (env-scoped routing) | Campbell | Events come from the now environment-aware scheduler/chain engine |
| NB-05 (dataset browser UI) | Nikol | CH-03 (dataset API) | Christian | Needs the API before there's anything to render |

**Not a hard blocker:** Rushd's AI assist (RA-03/04/05/06) only *soft*-depends on CC-04, for the per-org on/off toggle. Build and demo the explain/suggest-fix flow first; wire the toggle in once CC-04 ships.

**Practical takeaway:** Campbell's CC-04 is the single highest-leverage ticket in Phase 2 — it unblocks three different people. Everything else is either fully independent or a same-person sequencing step.
