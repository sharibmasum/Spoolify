# Testing

Automated tests for FR-14 (PRD §6). They run with no mainframe, no `.env` and no network.

## Running

```bash
cd server && npm install && npm test
cd web && npm install && npm test
```

`npm test` runs `vitest run` once in each package. `npx vitest` (no `run`) watches files and re-runs on change.

## CI

`.github/workflows/unit-tests.yml` (RA-02, PRD NFR-07) runs on every pull
request, as two parallel jobs:

- `server-tests`: `npm ci` and `npm test` in `server/`.
- `web-tests`: `npm ci` and `npm test` in `web/`.

Each job times out after 5 minutes, so a run that breaks NFR-07's limit fails
instead of passing slowly. A new push to the same PR cancels the older run.
New test files are picked up automatically: anything `npm test` runs, CI runs.
Browser e2e is not part of this workflow; it runs as `web-smoke` in
`test.yml` (see Browser smoke tests).

**Blocking merges needs branch protection, set by a repository admin** (the
workflow can't do it itself). In GitHub: Settings → Branches → add a rule for
`main` → turn on "Require status checks to pass before merging" → search for
and add `server-tests` and `web-tests` (and `web-smoke` if the browser suite
should block too). A check only shows up in that search after it has run once
on a PR.

## Layout

- `server/vitest.config.js` — picks up `server/test/**/*.test.js` and loads `test/setup.js` first.
- `server/test/setup.js` — points `SPOOLIFY_DB` at a fresh temp file before `lib/db.js` is imported, so tests never touch `server/spoolify.db`. Each test file gets its own database.
- Tests drive the real Express routers with [supertest](https://github.com/ladjs/supertest) (no port is opened) and call `lib/` modules directly where a route can't reach the behavior.

| Suite | Covers |
|---|---|
| `test/scheduler.test.js` | `/api/schedules` (create/list/get/pause/resume/delete/history, every documented `400`/`404`/`409`/`415`), firing of cron and one-off schedules, `lastError` set/clear, and restart re-arming (SPOOL-27) |
| `test/chains.test.js` | `/api/chains` (start/list/get/cancel/history, every documented `400`/`404`/`409`/`415`), step transitions `pending`→`running`→`succeeded`/`failed`→`skipped` tail, the `CC 0004` pass threshold for every return-code kind, submit and lookup failures (401/404 stop without retry), the 30-minute step timeout, cancel leaving the running job to finish, and restart marking running chains failed (SPOOL-28) |
| `test/job-stream.test.js` | Gate H2 controlled test for the real server's `GET /api/stream` (SPOOL-33): a 4-second `INPUT`→`ACTIVE`→`OUTPUT` job is seen status by status, each within 2s, at every start offset in the poll cycle; at the old 5s interval the skipped `ACTIVE` is reported as `missedStates`; JCL errors and canceled jobs (not flagged), changes the server published itself, and failed polls; `JOB_POLL_MS` parsing; the 401 stream stop |
| `test/history.test.js` | `/api/history` list/get/delete (docs/api.md §§8–10): every query parameter (`owner`/`status` exact, `name` substring, all case-insensitive; `from`/`to` as a whole UTC day vs. an exact date-time, with offsets and milliseconds; `archived`), all of them AND-combined, newest-first order, unknown/repeated/invalid parameters `400`, `jcl` only on get, `404`s including another server's rows, and delete leaving the live job alone (end to end on the real mock server) (SPOOL-35) |
| `test/history-retention.test.js` | The retention policy (SPOOL-34): the default 500-row limit archives instead of deleting, archived rows stay listable/readable/deletable, `HISTORY_MAX_ROWS` and `HISTORY_MAX_AGE_DAYS` (alone, together, `0` = off), per-server limits, changing a limit across a restart, and invalid values stopping startup (SPOOL-35) |
| `test/notifications.test.js` | Webhook delivery (SPOOL-43, docs/notifications.md): one JSON `POST` sent straight away, any `2xx` delivered, `500`/`4xx`/timeout/refused connection retried 3 times then marked failed, growing waits (5 s, 30 s, 2 min under fake time), the caller never kept waiting, the webhook URL never in a log line or result, and the message text for each event type |
| `test/email-notifications.test.js` | Email delivery (SPOOL-44, docs/notifications.md): one readable plain-text email sent straight away over a real local SMTP server, login and sender from `SMTP_URL`/`SMTP_FROM`, temporary and permanent rejections and a silent server retried 3 times then marked failed, no or invalid `SMTP_URL` failing at once with a clear error, the mail password never in a log line or result, and the email text |
| `test/notification-targets.test.js` | Notification targets (SPOOL-42, docs/api.md §§31–32): `POST`/`GET /api/notifications` saving and listing per organization, `org` targets created and seen only by admins (and platform admins), `user` targets only by their creator, viewers `403` and logged-out callers `401` on both routes with nothing saved, every documented `400`/`415`, a `500` with nothing saved without `SPOOLIFY_SECRET_KEY`, webhook URLs encrypted at rest and shown only as `https://host/…`, `recordDelivery` showing a failed delivery to admins, `targetsForEvent` per organization and event, migration 9's constraints, and mock parity |
| `test/api.test.js` | Job/auth endpoint coverage against the mock server (SPOOL-29): submit (valid JCL and every `400`/`413`/`415` input error), job listing filters and unknown-parameter rejection, `GET /api/jobs/:id` incl. `404`, spool file list/read for normal and failed-job diagnostics, cancel on active/finished/missing jobs, the SSE `connected`/heartbeat sequence, `createJobStream`'s rejected-mainframe-login path with an injected 401, and the production login/logout/`/api/me`/write-authorization handlers over HTTP with a temporary user (no mainframe request made) |
| `test/orgs.test.js` | Organizations and environments (SPOOL-38): `/api/orgs` create/get and `/api/orgs/:id/environments` register/list with every documented `400`/`401`/`403`/`404`/`409`/`415`/`500`, `404` for another org's IDs, no credentials in any response, AES-GCM credentials bound to their environment, `org_id` and `environment_id` taken from the environment on history/schedule/chain rows, migration of a version-5 database with a row in every table, `ensureDefaultEnvironment` (with the ID `env_default`), `probeZosmf` against two fake z/OSMF servers, the health-check retry rules, and mock parity |
| `test/rbac.test.js` | Roles (SPOOL-39, Gate T2): the real server (`index.js`, its own process) over HTTP. A `viewer` gets `403` from each of the 11 write routes one by one (and nothing changed); an `operator` gets past the check on every job/schedule/chain/history route but `403` on environment registration, `PATCH /api/users` and `POST /api/orgs`; an `admin` registers environments and changes roles (applies on the next request, `404` outside the org, `409` for the last admin, `400` for bad bodies); every write is `401` without a login; one user as `admin` in org A and `viewer` in org B is enforced in both; migration 7 makes existing users operators |
| `test/environment-routing.test.js` | Environment routing (SPOOL-40, FR-20): the real server (`index.js`, in this process) against a fake z/OSMF that keeps each host's jobs apart. A job, schedule and chain created in environment A runs only on A's host and is `404`/absent in B (get, list, files, cancel, history, pause, delete, chain cancel); the role is checked in the environment's organization (operator in one org, viewer in another); `400` when `environmentId` is missing with two environments, `409` with none, `404` for environments of other orgs or without a login; the job stream sends A's jobs only to A's listeners; single-environment calls with no `environmentId` work as before (NFR-01); restart re-arms each schedule in its own environment; migration 8's default and `NULL` rules |
| `test/mock-server.test.js` | Mock-only behaviors and mock/real contract parity (RA-01): every `mockResult` value (and the `CC 0000` default) driving its job through `INPUT`→`ACTIVE`→`OUTPUT` to that `returnCode`, also in history; an unknown `mockResult` is a `400`; `?mockStreamStopped=true` sending the real server's exact `stream-stopped` event and no job updates; and the mock and real server returning the same job shape (submit, get, list; real adds only `jobName`) and history entry shape for the same JCL, failing with the field named if either side drops, renames, adds or retypes one; and the same `GET /api/me` and `PATCH /api/users/:username` responses and errors (SPOOL-39); the same `404`/`400` for unknown or repeated `environmentId`, and the mock keeping each environment's jobs, history, schedules and chains apart (SPOOL-40) |
| `test/llm.test.js` | The LLM scaffolding (RA-03, docs/ai-assist.md): `config/llm.yaml` values, `LLM_PROVIDER`/`LLM_MODEL` overrides and every bad-setting message; that only `lib/llm.js` reads the file and no other server or web code names a model; the anthropic provider through the real SDK against a fake Anthropic API on localhost (model, settings, system prompt, key and fallbacks sent; API error after one retry, refusal, `max_tokens` cut-off, empty answer and timeout all becoming "No AI suggestion available."); the key never in `status()` or logs (NFR-06); off without `LLM_API_KEY`; the mock provider with no key; and `GET /api/ai/status` on a spawned mock server |
| `test/explain.test.js` | "Explain this job" (RA-04, FR-23): the fixed grounding prompt's rules; only `JESMSGLG`/`JESJCL`/`JESYSMSG` sent, in order; job text unable to close the `<job>`/`<spool>` tags; long files trimmed with the omitted count; on a spawned mock server, an S0C7, JCL ERROR and CC 0008 job each explained (PRD §9.6 shape) and left unchanged, `409` unfinished, `404` unknown; on the real server (`index.js` against a fake z/OSMF and a fake Anthropic API), the system prompt and spool text actually sent, no submit or cancel even when the answer says to resubmit, `503` "No AI suggestion available." when the model fails, `401`/`403` for no login or a viewer, and no model call for `409`/`404`. "Suggest a fix" (RA-05, FR-24): the fix rules and JSON schema; the submitted JCL sent in `<submitted_jcl>` (and not with an explanation) and unable to close its tags; on the mock server, the mock's one-comment suggestion with the job, job list and history JCL unchanged, and `409` for a seed job with no JCL; on the real server, a job submitted through `POST /api/jobs` getting the structured-output request with its history JCL, no submit or cancel with a fix in hand, `null` for no fix, an unchanged copy or text without a JOB statement, `503` for a model failure, non-JSON or empty answer, and `401`/`403`/`409` with no model call |
| `test/ai-guardrails.test.js` | AI guardrails (RA-06, PRD §3/§15; docs/ai-assist.md "Guardrail tests"): hallucinated and adversarial LLM answers to explain and suggest-fix (orders to call write routes, a `tool_use` submit, extra `autoSubmit`/`actions`/`callbackUrl` fields, a `SYS1.PARMLIB` delete as a "fix", false "already resubmitted" claims, script/markup, spool output that gives orders) are inert on the real server (`index.js` against a recording fake z/OSMF and a fake Anthropic API): no `SubmitJobs`/`CancelJobs`/`DeleteJobs` call, no request received but the test's own, no outbound request but the LLM, no new history/chain/schedule rows, only the five §9.6 fields returned; and on a spawned mock server, jobs, history, chains and schedules identical before and after |

### Web component tests

```bash
cd web && npm test
```

Vitest + jsdom + React Testing Library, run against component-level fixtures (no mock server):

| Suite | Covers |
|---|---|
| `web/src/components/JclEditor.test.jsx` | CodeMirror template insertion from `web/src/lib/jclTemplates.js` and JCL syntax token assignment from `web/src/lib/jclLanguage.js` for a representative sample (JOB/EXEC/DD statements, comments) (SPOOL-30) |
| `web/src/components/OutputViewer.test.jsx` | Spool output rendering (`GET /api/jobs/:id/files/:fileId` shape) for a normal `JESMSGLG`-style file and a failed job's diagnostic output (SPOOL-30) |
| `web/src/components/AiExplain.test.jsx` | The AI assist panel. Explain (RA-04): hidden when AI assist is off; a disabled "Explaining…" button and loading note while waiting (NFR-04); the answer labeled AI-generated with its model; "No AI suggestion available." on a `503`, never a blank; other errors' own message. Suggest a fix (RA-05): the JCL shown as "not submitted"; "Open in editor" calling `onOpenJcl` only on a click, with no submit or cancel; Dismiss clearing the answer and opening nothing; no "Open in editor" without a fix or an editor; `503` and `409` messages |
| `web/src/components/SubmitForm.test.jsx` | An AI-suggested fix loaded into the submit form (RA-05): the JCL in the editor and the AI note shown, `submitJob` not called until the Submit click, then called once with that JCL |
| `web/src/components/AiGuardrails.test.jsx` | AI guardrails in the browser (RA-06): the real `lib/api.js` with `fetch` replaced, so every request the page sends is recorded. Hostile explain and suggest-fix answers (orders, a destructive "fix", `autoSubmit`/`actions` extras, `<script>`/`<img onerror>`) shown, opened in the editor and dismissed send only `GET /api/ai/status` and the AI request; markup renders as text with no elements; `POST /api/jobs` only after the Submit click |

### Browser smoke tests

From the repository root, install both packages and Playwright's Chromium browser:

```bash
npm ci --prefix server
npm ci --prefix web
npm exec --prefix web -- playwright install chromium
npm run test:e2e --prefix web
```

Playwright starts `npm run mock` on port 4001 with an in-memory SQLite
database and starts Vite on port 5174. No mainframe credentials are needed.

The suite covers login and logout, live SSE job transitions, a two-step
chain, and cron schedule creation. The `web-smoke` job in
`.github/workflows/test.yml` runs all four tests on pull requests.

## Patterns

- **One "server" per test.** `startServer()` in `scheduler.test.js` builds a scheduler + router over a unique `source` string. Rows are filtered by `source` (the same way the mock and real servers keep apart), so tests share one database file without seeing each other's data.
- **Fake submit.** `submit` is a `vi.fn` that records the job in history like the servers' real submit path and returns a job in the shared shape. Set `submit.failWith = "message"` to make fires reject.
- **Fake z/OSMF (stream).** `job-stream.test.js` replaces `@zowe/zos-jobs-for-zowe-sdk` with `vi.mock`, so `GetJobs.getJobsByParameters` returns a list the test changes on a timer (`jobAt(t, status)`). It re-imports `lib/job-stream.js` per test (`vi.resetModules`) because the poll interval is read at import time, then builds one environment's stream with `createJobStream({ getJobs, mapJob })` (since SPOOL-40 there is no module-level singleton; `index.js` uses `createEnvironmentStreams()`, one stream per environment). `api.test.js` instead calls `createJobStream({ getJobs, record, pollMs, heartbeatMs })` directly with injected dependencies, so it can drive the rejected-login path without `vi.mock` or waiting out the real poll/heartbeat interval.
- **Fake mainframe (chains).** `chains.test.js` keeps its own job map: each submitted job goes `INPUT` → `ACTIVE` → `OUTPUT` after `RUN_MS` (3 s of fake time), ending with the step's `result` (`"CC 0008"`, `"JCL ERROR"`, `"NONE"` for no return code, or `"HELD"` to never finish). Set `getJob.failWith` to an error (with a `status` to make it fatal) to fail lookups.
- **Fake time.** `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })`. node-cron uses global timers and `Date`, so cron schedules fire under fake time. Leave `setImmediate`/`nextTick` real, or supertest's requests hang. Use `vi.advanceTimersByTimeAsync` (not the sync version) so the async `fire()` settles before you assert.
- **Env read at import (history retention).** `lib/db.js` reads `HISTORY_MAX_ROWS`/`HISTORY_MAX_AGE_DAYS` once when imported, so `history-retention.test.js` sets them, calls `vi.resetModules()` and re-imports `lib/db.js` per test. Each import opens the same test database file; pass an earlier server's `source` to `startServer(env, source)` to simulate a restart with new limits.
- **Real mock server.** The "does not touch the live job" test in `history.test.js` spawns `mock-server.js` on a free port with `SPOOLIFY_DB=:memory:` and talks to it over HTTP, since history and live jobs only meet inside a real server.
- **Real server with no mainframe (roles).** `rbac.test.js` spawns `index.js` from an empty temporary directory (so dotenv finds no `.env`) with every `MAINFRAME_*` variable removed. Role checks run before any mainframe call, so a permitted job request in the default organization ends in `500` ("Mainframe connection is not configured": its `env_default` was never registered) and a refused one in `403`. Organizations whose environments point at a closed port answer `502` instead. Users are written straight into the shared test database file with `saveUser`.
- **Real server against a fake z/OSMF (parity).** `mock-server.test.js` mocks `@zowe/zos-jobs-for-zowe-sdk` (`SubmitJobs.submitJcl`, `GetJobs.getStatus`/`getJobsByParameters`) and `dotenv/config`, then imports `index.js` itself on a free `PORT`, so the real routes and `toApiJob` run with no mainframe and without reading `server/.env`. `index.js` exports nothing, so readiness is polled on `/api/health`; it logs in with a user saved through `lib/db.js`. A test finishes the real job by setting the fake job's `status`/`retcode`. The expected field lists (`JOB_FIELDS`, `REAL_ONLY_JOB_FIELDS`, `HISTORY_FIELDS`) mirror docs/api.md, so a contract change means updating them and the doc together. The real `GET` routes report the mainframe account as `owner` (docs/api.md), so value comparisons there skip `owner`; its presence and type are still checked.
- **Several fake mainframes (environment routing).** `environment-routing.test.js` mocks the Zowe SDK like the parity test, but keys the fake's jobs by `session.ISession.hostname`, and records every call with its host. Environments are inserted with `insertEnvironment` and `encryptCredentials` (with `SPOOLIFY_SECRET_KEY` set), each with its own host, so `hostsCalled("submit")` shows which environment a submit really reached. The parity test also sets `SPOOLIFY_SECRET_KEY` and waits for `env_default` to exist before logging in, since the real server only runs jobs through registered environments.
- **Simulated restart.** `restartAt(server, iso)` clears every timer (the old process dies), moves the clock while nothing runs, and starts a new scheduler over the same `source` and database.

## Gotchas

- When a test passes on its first run, break the code it covers once to see it fail. The scheduler suite was checked this way against: `lastError` not cleared, no `409`, missed one-off not fired on restart, cron catching up on restart, and pause not stopping. The chain suite was checked against: a `CC 0008` pass threshold, a 60-minute or missing timeout, restart doing nothing or leaving the step `running`, cancel not stopping the next step or being overwritten by the step's result, and retrying a 401/404 lookup. The history suites were checked against: deleting past the row limit instead of archiving, `to=<date>` not covering the whole day, the `archived` filter ignored, the age limit ignored, and `name` matching exactly instead of as a substring. The mock-server suite was checked against: `returnCode` renamed on the mock only, `owner` dropped from the real `toApiJob`, an extra field added on the mock only, `mockResult` ignored (only the three non-default values fail), and the mock's `stream-stopped` text drifting from the real server's. The orgs suite was checked against: no platform-admin check, ciphertext in the environment shape, retrying `auth_failed`, retrying `unreachable` forever, ignoring the owner's organization, and reading another organization. The environment-routing suite was checked against: a schedule firing in the default environment, a chain following its job in the default environment, schedule and chain lookups ignoring the environment, history listing every environment, anonymous callers seeing every environment, the role checked in the user's active organization, the stream publishing to every environment, and every submit going to the default environment. The notifications suite was checked against: only 2 retries, equal waits, a wait before the first attempt, a non-`2xx` counted as delivered, the URL left in error messages, no per-attempt timeout, and giving up after the first failure. The email suite was checked against: no `SMTP_URL` check, no `SMTP_URL` format check, no email retries, the password left in error messages, no SMTP timeouts, `SMTP_FROM` ignored, the return code missing from the email, and the login address not used as the sender.
- **Stray `401`/`404` on macOS.** `request(app)` listens on every interface but connects to `127.0.0.1`, so a request can reach another process that holds the same port number on IPv4 (a dev server, another test worker). It shows up as roughly 1 failed run in 25 across any suite. The history suites avoid it with a `serve(app)` helper that listens on `127.0.0.1` itself; the older suites still use `request(app)`.
- Fake-timer ordering matters: a job's finish timer and the chain's poll timer can land on the same millisecond. Assert on states just *before* a boundary (`RUN_MS - 1`), not exactly on it.
- A check that isn't marked required in branch protection still shows a red ✗ on a failing PR, but GitHub lets the PR merge anyway. See CI.
