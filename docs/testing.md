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
| `test/api.test.js` | Job/auth endpoint coverage against the mock server (SPOOL-29): submit (valid JCL and every `400`/`413`/`415` input error), job listing filters and unknown-parameter rejection, `GET /api/jobs/:id` incl. `404`, spool file list/read for normal and failed-job diagnostics, cancel on active/finished/missing jobs, the SSE `connected`/heartbeat sequence, `createJobStream`'s rejected-mainframe-login path with an injected 401, and the production login/logout/`/api/me`/write-authorization handlers over HTTP with a temporary user (no mainframe request made) |
| `test/mock-server.test.js` | Mock-only behaviors and mock/real contract parity (RA-01): every `mockResult` value (and the `CC 0000` default) driving its job through `INPUT`→`ACTIVE`→`OUTPUT` to that `returnCode`, also in history; an unknown `mockResult` is a `400`; `?mockStreamStopped=true` sending the real server's exact `stream-stopped` event and no job updates; and the mock and real server returning the same job shape (submit, get, list; real adds only `jobName`) and history entry shape for the same JCL, failing with the field named if either side drops, renames, adds or retypes one |

### Web component tests

```bash
cd web && npm test
```

Vitest + jsdom + React Testing Library, run against component-level fixtures (no mock server):

| Suite | Covers |
|---|---|
| `web/src/components/JclEditor.test.jsx` | CodeMirror template insertion from `web/src/lib/jclTemplates.js` and JCL syntax token assignment from `web/src/lib/jclLanguage.js` for a representative sample (JOB/EXEC/DD statements, comments) (SPOOL-30) |
| `web/src/components/OutputViewer.test.jsx` | Spool output rendering (`GET /api/jobs/:id/files/:fileId` shape) for a normal `JESMSGLG`-style file and a failed job's diagnostic output (SPOOL-30) |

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
- **Fake z/OSMF (stream).** `job-stream.test.js` replaces `@zowe/zos-jobs-for-zowe-sdk` with `vi.mock`, so `GetJobs.getJobsByParameters` returns a list the test changes on a timer (`jobAt(t, status)`). It re-imports `lib/job-stream.js` per test (`vi.resetModules`) because the poll interval and the module-level `handleStream`/`publishJob` singleton are built from `createJobStream()` at import time. `api.test.js` instead calls `createJobStream({ getJobs, record, pollMs, heartbeatMs })` directly with injected dependencies, so it can drive the rejected-login path without `vi.mock` or waiting out the real poll/heartbeat interval.
- **Fake mainframe (chains).** `chains.test.js` keeps its own job map: each submitted job goes `INPUT` → `ACTIVE` → `OUTPUT` after `RUN_MS` (3 s of fake time), ending with the step's `result` (`"CC 0008"`, `"JCL ERROR"`, `"NONE"` for no return code, or `"HELD"` to never finish). Set `getJob.failWith` to an error (with a `status` to make it fatal) to fail lookups.
- **Fake time.** `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })`. node-cron uses global timers and `Date`, so cron schedules fire under fake time. Leave `setImmediate`/`nextTick` real, or supertest's requests hang. Use `vi.advanceTimersByTimeAsync` (not the sync version) so the async `fire()` settles before you assert.
- **Env read at import (history retention).** `lib/db.js` reads `HISTORY_MAX_ROWS`/`HISTORY_MAX_AGE_DAYS` once when imported, so `history-retention.test.js` sets them, calls `vi.resetModules()` and re-imports `lib/db.js` per test. Each import opens the same test database file; pass an earlier server's `source` to `startServer(env, source)` to simulate a restart with new limits.
- **Real mock server.** The "does not touch the live job" test in `history.test.js` spawns `mock-server.js` on a free port with `SPOOLIFY_DB=:memory:` and talks to it over HTTP, since history and live jobs only meet inside a real server.
- **Real server against a fake z/OSMF (parity).** `mock-server.test.js` mocks `@zowe/zos-jobs-for-zowe-sdk` (`SubmitJobs.submitJcl`, `GetJobs.getStatus`/`getJobsByParameters`) and `dotenv/config`, then imports `index.js` itself on a free `PORT`, so the real routes and `toApiJob` run with no mainframe and without reading `server/.env`. `index.js` exports nothing, so readiness is polled on `/api/health`; it logs in with a user saved through `lib/db.js`. A test finishes the real job by setting the fake job's `status`/`retcode`. The expected field lists (`JOB_FIELDS`, `REAL_ONLY_JOB_FIELDS`, `HISTORY_FIELDS`) mirror docs/api.md, so a contract change means updating them and the doc together. The real `GET` routes report the mainframe account as `owner` (docs/api.md), so value comparisons there skip `owner`; its presence and type are still checked.
- **Simulated restart.** `restartAt(server, iso)` clears every timer (the old process dies), moves the clock while nothing runs, and starts a new scheduler over the same `source` and database.

## Gotchas

- When a test passes on its first run, break the code it covers once to see it fail. The scheduler suite was checked this way against: `lastError` not cleared, no `409`, missed one-off not fired on restart, cron catching up on restart, and pause not stopping. The chain suite was checked against: a `CC 0008` pass threshold, a 60-minute or missing timeout, restart doing nothing or leaving the step `running`, cancel not stopping the next step or being overwritten by the step's result, and retrying a 401/404 lookup. The history suites were checked against: deleting past the row limit instead of archiving, `to=<date>` not covering the whole day, the `archived` filter ignored, the age limit ignored, and `name` matching exactly instead of as a substring. The mock-server suite was checked against: `returnCode` renamed on the mock only, `owner` dropped from the real `toApiJob`, an extra field added on the mock only, `mockResult` ignored (only the three non-default values fail), and the mock's `stream-stopped` text drifting from the real server's. The notifications suite was checked against: only 2 retries, equal waits, a wait before the first attempt, a non-`2xx` counted as delivered, the URL left in error messages, no per-attempt timeout, and giving up after the first failure. The email suite was checked against: no `SMTP_URL` check, no `SMTP_URL` format check, no email retries, the password left in error messages, no SMTP timeouts, `SMTP_FROM` ignored, the return code missing from the email, and the login address not used as the sender.
- **Stray `401`/`404` on macOS.** `request(app)` listens on every interface but connects to `127.0.0.1`, so a request can reach another process that holds the same port number on IPv4 (a dev server, another test worker). It shows up as roughly 1 failed run in 25 across any suite. The history suites avoid it with a `serve(app)` helper that listens on `127.0.0.1` itself; the older suites still use `request(app)`.
- Fake-timer ordering matters: a job's finish timer and the chain's poll timer can land on the same millisecond. Assert on states just *before* a boundary (`RUN_MS - 1`), not exactly on it.
- A check that isn't marked required in branch protection still shows a red ✗ on a failing PR, but GitHub lets the PR merge anyway. See CI.
