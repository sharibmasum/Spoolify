# Scheduling

Run saved JCL once at a set time, or repeatedly on a cron timetable, without a human resubmitting it. Full endpoint/field reference: [api.md](api.md#schedules).

## Pieces

- `server/lib/scheduler.js` — the engine. Holds one in-process timer per enabled schedule, fires it through the same submit path as `POST /api/jobs` (so a scheduled run looks identical to a manual one in History), and re-arms every enabled schedule on server start.
- `server/routes/schedule-routes.js` — Express router for `/api/schedules` (create/list/pause/resume/delete) and `/api/schedules/:id/history`. Mounted in both `server/index.js` (behind `requireAuth`) and `server/mock-server.js` (open, since the mock has no login).
- `web/src/pages/Scheduler.jsx` — the page: a create form (reuses `JclEditor`) and a table of existing schedules with Pause/Resume, Details and Delete.
- `web/src/lib/scheduleApi.js` — thin client for the above, following the same `request()` pattern as `api.js`.
- `server/test/scheduler.test.js` — tests for all of the above behavior, including restart re-arming (see [testing.md](testing.md)).

## Gotchas

- **No SSE.** Unlike the job list, schedules aren't pushed live — the page re-fetches after every action, on manual Refresh, and every 10s (`POLL_MS` in `Scheduler.jsx`) so a repeating schedule's next/last-run columns visibly advance.
- **Cron runs in the server's time zone**, not the viewer's browser. The create form only takes a cron string (a visual builder was called out as scope creep on SPOOL-13); a one-off `runAt` is an absolute instant and unaffected by time zone.
- **A missed recurring run is not replayed.** If the server was down when a cron fire was due, it waits for the next scheduled time. A one-off whose time already passed fires once, immediately, on restart.
- **Mock vs real ownership:** the real server requires login and stamps `owner` with the creator; the mock has no login, so `owner` is always `null` and fired jobs get the mock's default owner — same split as job submission.
- A finished one-off (`runAt` set, already fired) can't be resumed; the UI only shows Pause/Resume for schedules that can still fire again.
- **A one-off fires once even if that fire fails.** It records `lastError` and is disabled like a successful one-off; resuming it returns `409`, so create a new schedule to retry. Only recurring schedules "stay armed" after a failed fire.
- **Chains poll at the live-update interval.** On the real server a running chain step checks its job every `JOB_POLL_MS` (default 1.5s, the same setting as `GET /api/stream`; see [api.md](api.md#running-the-real-server)). The mock checks every second.
