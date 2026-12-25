# Spoolify

## Context
Spoolify is a web dashboard for IBM z/OS mainframe batch work (JES jobs), built for demonstration at the Canadian Tech Summit. It's past the initial MVP: real features exist, real people depend on them being correct, and the near-term work (Phase 1 hardening, Phase 2 team/AI features) builds directly on top of what's already shipped. Favor correctness and following the PRD's priorities over speed for its own sake.

The product requirements live in the **PRD** — read it before starting any task and when in doubt about scope. If a task isn't supported by the PRD, check with the user before building it.

PRD: [docs/PRD.md](docs/PRD.md). Read it before every task and follow its §15 (agent working rules) and §14 (which doc in `docs/` your feature needs). API contract: [docs/api.md](docs/api.md). Local setup: [docs/setup.md](docs/setup.md). Ticket briefs, owners, and setup-by-area: [docs/JIRA.md](docs/JIRA.md).

## Project Management (Jira)
- Use the **Jira MCP** for all project management. Jira project `SPOOL` is the source of truth for what needs doing; [docs/JIRA.md](docs/JIRA.md) is the brief behind those tickets, not a replacement for checking Jira itself.
- You are responsible for **your user's tasks**. Before starting work, find or create the relevant Jira ticket and move it to In Progress. Update status and add comments as you go (decisions, blockers, links to branches/PRs). Move it to Done when merged.
- Don't work on tickets assigned to other people unless asked (see Taking over a blocking ticket). If you discover new work, create a ticket for it (tag it with the right PRD section) rather than silently expanding scope.
- The `/work-ticket` and `/review-ticket` skills in `.claude/skills/` carry out the two sections below.

### Status flow and review
`To Do` → `In Progress` → `In Review` → `Done`

- Move a ticket to `In Review` once its PR is open, with the ticket key in the PR title. Comment what was met, what differs from the ticket, and what was not verified.
- Review in a separate session from the one that wrote the code. The reviewer does not edit, approve or merge; it records differences from the ticket and PRD on the PR and the ticket, and adds a short note to any ticket this one blocks if the difference affects it.
- If changes are needed, the ticket goes back to `In Progress`. Otherwise it stays `In Review` until a person merges the PR, then moves to `Done`. After two rounds of requested changes, ask the user.
- Filter by `status`, not `statusCategory`: Jira puts `In Review` in the To Do category.

### Taking over a blocking ticket
Consider it only when a teammate's ticket holds up one of your user's tickets (a blocker link or a Phase 1 gate), it is still `To Do`, it is not itself waiting on an unfinished blocker or (for Phase 2 and stretch) the Phase 1 gates, no branch or PR exists for it, and no comment shows it is started or refused.

1. With the user's yes, comment on the ticket asking the owner to hand it over. Then stop.
2. If the owner declines, leave it. If they agree, or at least one working day passes without a reply, ask the user whether to take it.
3. Only on the user's explicit yes, re-check the conditions, reassign the ticket to the user, comment the previous owner and reason, and note in the PR that it crosses into their PRD §13 area.

Never take over in an unattended run.

## Repo layout (PRD §4.1)
- `server/` Express API.
  - `index.js` — real server entry point (talks to z/OSMF via the Zowe Node SDK). `mock-server.js` — mock entry point (in-memory, no mainframe needed). Both are thin: they wire up `routes/` and `lib/` behind the same contract ([docs/api.md](docs/api.md)).
  - `routes/` — `chain-routes.js`, `history-routes.js`, `schedule-routes.js`: Express routers only.
  - `lib/` — `auth.js` (login/session), `db.js` (every query), `database.js` (runs them on SQLite, or Postgres when `DATABASE_URL` is set), `mainframe.js` (Zowe client/session), `scheduler.js`, `jobChains.js`, `job-stream.js` (SSE): the actual logic the routes call into.
  - `scripts/` — `seed-user.js`, `test-mainframe-connection.js`: one-off CLI scripts, run via `npm run seed-user` / `npm run test:mainframe`, never imported by the app.
  - `jcl/` — sample JCL fixtures (e.g. `hello.jcl`) referenced from docs/templates.
- `web/` React 18 + Vite dashboard.
  - `src/App.jsx` — root shell/router. `src/main.jsx` — entry point.
  - `src/pages/` — `Chains.jsx`, `History.jsx`: one file per page.
  - `src/components/` — shared UI (editor, forms, job list, status badges, etc.).
  - `src/lib/` — `api.js` (API client), `useJobStream.js` (SSE/poll hook), `jclLanguage.js`/`jclTemplates.js` (CodeMirror JCL support), `mockJobs.js` (seed data imported by `server/mock-server.js` across packages — keep that cross-package import in mind if you move it again).
- `docs/` the PRD, the API contract, setup instructions, and (per PRD §14) one short doc per core feature area as it's built — write these, don't skip them.
- Never commit `.env`, mainframe credentials, API keys, or `server/spoolify.db*` (already gitignored). Copy `server/.env.example` → `server/.env` and fill in only what your area needs; the mock server needs none of it.
- When adding a new server module, put routes in `server/routes/`, logic in `server/lib/`, one-off scripts in `server/scripts/`. On the web side, pages go in `web/src/pages/`, shared non-component logic in `web/src/lib/`, UI in `web/src/components/`. Don't scatter new files at the top level of `server/` or `web/src/`.

## Coding Rules
- **Do not bloat the codebase.** Build what the current PRD phase (§6, §12) calls for — no speculative features, abstractions, or "nice to have" helpers ahead of their phase.
- Keep error handling proportional to what's real: mainframe calls, auth, and anything touching money-equivalent state (job submission, schedules, chains) get real handling; don't invent retries/fallbacks for paths that can't realistically fail.
- Prefer simple, readable code over clever or generic code. Reuse what exists (the shared job shape, the existing spool-file viewer, the mock/real backend split) before adding something new.
- The mock server and the real server must keep returning the **same contract** ([docs/api.md](docs/api.md)). If you change one, check whether the other needs the matching change — the whole point of the dual-mode backend is that the UI can't tell them apart.
- **Suggest pivots** when something is genuinely blocked (a Zowe SDK limitation, a z/OSMF version gap, an unworkable library) rather than grinding on it — flag it to the user with a concrete alternative.
- AI-assist code (PRD §3, FR-23/24) is special: it must never call a mainframe write endpoint (`POST`/`DELETE`) on its own. It explains and suggests; a human always clicks submit.

## Git & Collaboration
- Never commit directly to `main`. Create a feature branch per piece of work (e.g. `rushd/scheduler-tests`, `fr-19-rbac`); keep PRs scoped to one feature-requirement or one clear fix.
- Keep commits small and focused with clear messages. Pull/rebase from `main` frequently — several people are working in parallel areas (see PRD §13 Ownership).
- **Commit as the user, not Claude.** Do not add Claude as author or co-author unless the user specifically asks.
- Stay inside your area from PRD §13 unless asked to cross into someone else's; if you spot work outside your area, mention it rather than silently expanding scope.

## Documentation (`docs/`)
- Write and maintain documentation in `docs/`, and **read what's there before diving into the code**.
- PRD §14 lists which doc each feature area needs (`docs/testing.md`, `docs/auth.md`, `docs/scheduling.md`, `docs/chains.md`, `docs/environments.md`, `docs/notifications.md`, `docs/ai-assist.md`, `docs/ci-integration.md`). A feature isn't done until its doc exists.
- Focus on what helps the next agent: architecture decisions, how components fit together, key files/endpoints, data shapes, env/setup, gotchas (e.g. the 5-second poll limitation, SQLite's single-file sharing between mock/real servers). The goal is understanding the system **without reading all the code**.
- Update docs in the same PR as the change they describe. Keep them short and factual — no filler.
