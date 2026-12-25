# Scheduling

A schedule submits saved JCL once at a future time (`runAt`) or repeatedly
on a five-field cron timetable (`cron`). Creating a schedule requires exactly
one of those fields and JCL containing a valid JOB statement. The schedule
name defaults to the job name in that statement.

Cron runs in the server's local time zone. A `runAt` value must be a future
ISO date-time with a time zone. The server stores it as a UTC instant.

## Schedule fields

| Field | Meaning |
| --- | --- |
| `id` | Numeric schedule ID. |
| `owner` | Creator's Spoolify username on the real server. Always `null` on the mock. |
| `name` | Display name. A supplied name can be up to 100 characters. |
| `jcl` | Saved JCL submitted on each run. |
| `cron` | Five-field cron expression, or `null` for a one-off. |
| `runAt` | Scheduled instant, or `null` for a recurring schedule. |
| `enabled` | Whether the schedule is enabled. New schedules start enabled. A one-off becomes disabled after its first attempt. |
| `timezone` | Server's local time zone, which determines when cron expressions fire. |
| `createdAt` | When the schedule was created. |
| `lastRunAt` | Start time of the latest submission attempt, including a failed attempt. `null` before the first attempt. |
| `nextRunAt` | Next scheduled time. `null` while paused or after a one-off has fired. |
| `lastJobId` | API `id` of the last successfully submitted job. A failed attempt leaves this field unchanged. |
| `lastError` | Error message from the latest submission attempt if it failed. A successful submission clears it. |

The API returns timestamps as UTC ISO strings.

## Runs and restarts

Both servers store schedules in the database ([database.md](database.md)) alongside job history. The real
server and mock each load only their own schedules.

At startup, the scheduler re-arms enabled schedules. An overdue enabled
one-off fires as soon as the server starts. Recurring schedules wait for
their next scheduled time and skip runs missed during downtime. Paused
schedules stay paused.

Each run uses the same submission path as `POST /api/jobs`. Successfully
submitted jobs appear in job history. A recurring schedule stays armed after
a failed submission. A one-off disables itself after its first attempt,
whether the submission succeeds or fails. Resuming a one-off whose `runAt`
has passed returns `409`. Deleting a schedule leaves its existing job
history intact.

## Environments

Every schedule belongs to one environment (SPOOL-40, see
[environments.md](environments.md)): the one `POST /api/schedules` was scoped
to, through `environmentId` or the caller's only environment. It always fires
there: `fire()` passes the row's own `environment_id`, so the person looking at
it, a restart, or later changes to the organization never move it. Listing,
reading, pausing, resuming and deleting only see the request's environment; a
schedule from another environment is `404`. Its jobs and history rows are in
the same environment.

## Login and ownership

On the real server, creating, pausing, resuming, and deleting a schedule
require a Spoolify session and the `operator` role in the environment's
organization. The creator becomes the owner of the schedule
and of every job it submits.

The mock schedule routes work without a session. Mock schedules have
`owner: null`, and their jobs use the mock's default job owner. Listing
schedules, viewing details, and reading schedule history are open on both
servers.

## Implementation

- `server/lib/scheduler.js` arms schedules, submits jobs, and records results.
- `server/routes/schedule-routes.js` validates requests and exposes the API.
- `web/src/pages/Scheduler.jsx` provides the scheduling UI. It refreshes
  after actions, on manual refresh, and every 10 seconds.
- `server/test/scheduler.test.js` covers schedule routes, firing, and restarts.

See the [schedule API reference](api.md#schedules) for request and response examples.