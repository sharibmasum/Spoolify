# Testing

Automated tests for FR-14 (PRD §6). They run with no mainframe, no `.env` and no network.

## Running

```bash
cd server && npm install && npm test
```

`npm test` runs `vitest run` once. `npx vitest` (no `run`) watches files and re-runs on change.

## Layout

- `server/vitest.config.js` — picks up `server/test/**/*.test.js` and loads `test/setup.js` first.
- `server/test/setup.js` — points `SPOOLIFY_DB` at a fresh temp file before `lib/db.js` is imported, so tests never touch `server/spoolify.db`. Each test file gets its own database.
- Tests drive the real Express routers with [supertest](https://github.com/ladjs/supertest) (no port is opened) and call `lib/` modules directly where a route can't reach the behavior.

| Suite | Covers |
|---|---|
| `test/scheduler.test.js` | `/api/schedules` (create/list/get/pause/resume/delete/history, every documented `400`/`404`/`409`/`415`), firing of cron and one-off schedules, `lastError` set/clear, and restart re-arming (SPOOL-27) |

## Patterns

- **One "server" per test.** `startServer()` in `scheduler.test.js` builds a scheduler + router over a unique `source` string. Rows are filtered by `source` (the same way the mock and real servers keep apart), so tests share one database file without seeing each other's data.
- **Fake submit.** `submit` is a `vi.fn` that records the job in history like the servers' real submit path and returns a job in the shared shape. Set `submit.failWith = "message"` to make fires reject.
- **Fake time.** `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })`. node-cron uses global timers and `Date`, so cron schedules fire under fake time. Leave `setImmediate`/`nextTick` real, or supertest's requests hang. Use `vi.advanceTimersByTimeAsync` (not the sync version) so the async `fire()` settles before you assert.
- **Simulated restart.** `restartAt(server, iso)` clears every timer (the old process dies), moves the clock while nothing runs, and starts a new scheduler over the same `source` and database.

## Gotchas

- When a test passes on its first run, break the code it covers once to see it fail. The scheduler suite was checked this way against: `lastError` not cleared, no `409`, missed one-off not fired on restart, cron catching up on restart, and pause not stopping.
- CI wiring (running `npm test` on every PR) is RA-02, not in place yet.
