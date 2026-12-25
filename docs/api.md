# Spoolify API contract

The dashboard and servers use this contract.

## Running the mock server

From the `server` directory:

```sh
npm run mock
```

Base URL: `http://localhost:4000`

The mock server uses in-memory data seeded from `web/src/lib/mockJobs.js`.
Restarting the server resets the live job list. No mainframe connection is required.
Job history (sections 8–10) is stored in `server/spoolify.db` and survives restarts.

## Running the real server

From the `server` directory, with `server/.env` filled in:

```sh
npm run dev
```

It uses the same base URL and the same responses as the mock, with these differences:

- Every route that changes something needs a logged-in session (see "Login"
  below) and returns `401` without one. Jobs, schedules, chains and history
  also need the `operator` or `admin` role in the organization of the
  environment they act in, and return `403` for a `viewer` (see "Roles"). `GET`
  routes need no login for the default organization's environment (see
  "Environment routing").
- Jobs run on the environment's own z/OSMF with its own stored credentials.
  `server/.env`'s mainframe is used only once, at startup, to register the
  default environment, which needs `SPOOLIFY_SECRET_KEY`. Without it, job
  routes return `500` saying the environment is not registered.
- `POST /api/jobs` ignores `owner` and `mockResult`. The owner is the logged-in
  Spoolify user. `GET /api/jobs` still reports the mainframe account as the owner,
  because every job runs under that one account; history keeps the Spoolify user.
- `GET /api/jobs` without `owner` returns only the jobs of the environment's
  mainframe user.
- `:id` can also be a bare job ID such as `JOB00015`.
- Job objects also include `jobName`, which has the same value as `name`.
- `GET /api/stream` checks the mainframe every 1.5 seconds by default (z/OSMF
  cannot push status changes), so an update arrives about 1.5 seconds after the
  change plus the time z/OSMF takes to answer. Set `JOB_POLL_MS` in
  `server/.env` to change the interval (whole milliseconds, at least 500).
  Running chains check their step's job at the same interval.
- A status that lasts less than one interval can fall between two checks. When
  the stream sees a job skip a status (for example `INPUT` straight to
  `OUTPUT`), that update carries `missedStates` (see "Subscribe to job
  changes"), so the gap is shown instead of silently dropped. Jobs ending in
  `JCL ERROR` or `SEC ERROR` never run, and a `CANCELED` job may have been
  canceled before it ran (for example from Spoolify while still `INPUT`), so
  none of these are flagged.
- If the mainframe rejects the login, the stream sends `stream-stopped` and stops
  checking that environment until the server restarts, so that retries cannot
  lock the account. Other environments' streams keep running.
- Job history only learns a job's new status when the server sees that job:
  through the stream, `GET /api/jobs`, `GET /api/jobs/:id`, or
  `GET /api/jobs/:id/files`. A job that finishes while nothing is watching keeps
  its last known status in history until one of those requests sees it.

## Requests and responses

JSON requests must use `Content-Type: application/json`.
All responses are JSON except the SSE stream and successful DELETE responses.

## Shared job shape

```json
{
  "id": "HELLOJOB-JOB00015",
  "jobId": "JOB00015",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "INPUT",
  "returnCode": null,
  "environmentId": "env_default"
}
```

- `id`: unique API identifier; use this value in `:id` paths.
- `jobId`: simulated JES job identifier.
- `name`: job name from the JCL JOB statement.
- `owner`: uppercase owner name.
- `status`: `INPUT`, `ACTIVE`, or `OUTPUT`.
- `returnCode`: null until completion, then a string such as `CC 0000`,
  `CC 0008`, `JCL ERROR`, `ABEND S0C7`, or `CANCELED`.
- `environmentId`: the environment the job runs in (see "Environment routing").

Submitted jobs progress from INPUT to ACTIVE after about 3 seconds,
then to OUTPUT after about another 3 seconds. Timer delays are approximate.
Incomplete seed jobs also progress automatically.

## Errors

Errors use this shape:

```json
{
  "error": "Job not found"
}
```

Common status codes:

- `400 Bad Request`: invalid JSON (`Invalid JSON body`), request fields, or query
  parameters.
- `400 Bad Request` also: `environmentId` is missing while the caller's
  organization has more than one environment, or is not a string.
- `401 Unauthorized`: an unknown or revoked API key; or, on the real server only,
  not logged in (or wrong username or password on `POST /api/login`), or the mainframe rejected the environment's
  stored login.
- `403 Forbidden`: logged in, but the user's role doesn't allow this (see "Roles").
- `404 Not Found`: unknown job, spool file, or route, or an environment that
  doesn't exist or that the caller can't see. A job, schedule, chain or history
  entry in a different environment is also `404`.
- `409 Conflict`: the job has already finished, so it cannot be canceled; or
  the caller's organization has no environment yet.
- `413 Payload Too Large`: the body is over 1 MiB (`Request body exceeds 1 MiB`).
- `415 Unsupported Media Type`: POST request is not application/json.
- `500 Internal Server Error`: unexpected server failure, or the environment
  has no usable mainframe connection (for example, the default environment was
  never registered because `SPOOLIFY_SECRET_KEY` is missing).
- `502 Bad Gateway`: real server only; the mainframe is unreachable or returned an error.

## 1. Submit a job

`POST /api/jobs`

Body:

- `jcl` (required): JCL string containing a valid JOB statement. See "The JOB
  statement check".
- `owner` (optional, mock only): 1–8 characters, starting with a letter, `@`, `#`,
  or `$`, followed by letters, digits, `@`, `#`, or `$`. Defaults to SHARIB.
- `mockResult` (optional, mock only): `CC 0000`, `CC 0008`, `JCL ERROR`,
  or `ABEND S0C7`. Defaults to `CC 0000`.
- `environmentId` (optional while the caller's organization has one
  environment): where the job runs. See "Environment routing".
- `callbackUrl` (optional): where to send the job's result when it ends. An
  `https` URL of at most 2048 characters, with no user name or password in it.
  Anything else is a `400` and the job is not submitted. See "Job callback".

Owners are normalized to uppercase.

### The JOB statement check

Every route that takes JCL (jobs, schedules, chains) checks it the same way on
both servers (`server/lib/jcl.js`, SPOOL-65). One line must be
`//NAME JOB`, followed by a space or the end of the line:

- `NAME` is 1–8 characters, starting with a letter, `@`, `#` or `$`, followed by
  letters, digits, `@`, `#` or `$`.
- It must be uppercase, as z/OS requires. Spoolify doesn't uppercase it for you,
  because that would also change the job's in-stream data.

Anything else is a `400` when the job, schedule or chain is created, and nothing
is submitted. Neither server checks the rest of the JCL. JES does that on the
real one, and the mock runs whatever it is given.

Example request:

```json
{
  "jcl": "//HELLOJOB JOB (ACCT),'HELLO'\n//STEP1 EXEC PGM=IEFBR14",
  "owner": "SHARIB",
  "mockResult": "CC 0000"
}
```

Response: `201 Created`, with a Location header pointing to the job.

```json
{
  "id": "HELLOJOB-JOB00015",
  "jobId": "JOB00015",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "INPUT",
  "returnCode": null
}
```

Errors: `400`, `413`, `415`, and `401` on the real server when not logged in.

### Job callback

Since SPOOL-53 (FR-26), when a job submitted with a `callbackUrl` reaches
`OUTPUT`, Spoolify sends its final job object there as
`POST` with `Content-Type: application/json`:

```json
{
  "id": "HELLOJOB-JOB00015",
  "jobId": "JOB00015",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "OUTPUT",
  "returnCode": "CC 0000",
  "environmentId": "env_default"
}
```

- Any `2xx` answer within 10 seconds counts as delivered, and nothing more is
  sent. Otherwise it is tried up to 3 more times, after 5 s, 30 s and 2 min.
- It is sent for every ending, `CANCELED` and failures included. Check
  `returnCode`.
- The real server looks for finished jobs every 5 seconds (`JOB_WATCH_MS`), for
  a day after they were submitted. The callback survives a server restart. A
  restart in the middle of sending can repeat it, so treat a second one for the
  same `id` as the same event.
- The URL is a secret: no response ever contains it, and it isn't logged.

[ci-integration.md](ci-integration.md) shows a pipeline using it.

## 2. List jobs

`GET /api/jobs`

Optional query parameters:

- `owner`: case-insensitive exact match.
- `name`: case-insensitive substring match.
- `status`: case-insensitive INPUT, ACTIVE, or OUTPUT.

Filters combine with AND. Each parameter may appear only once.
Unknown query parameters are rejected.

Example request:

```http
GET /api/jobs?owner=SHARIB&name=HELLO&status=OUTPUT
```

Response: `200 OK`, with a JSON array. No matches returns `[]`. The order isn't
guaranteed, so sort by the number in `jobId` for newest first, as the web app does.

```json
[
  {
    "id": "HELLOJOB-JOB00001",
    "jobId": "JOB00001",
    "name": "HELLOJOB",
    "owner": "SHARIB",
    "status": "OUTPUT",
    "returnCode": "CC 0000"
  }
]
```

Errors: `400`.

## 3. Get a job

`GET /api/jobs/:id`

Path parameter `id`: the job's complete API identifier. Upper or lower case
both work, on this and every other `/api/jobs/:id` route.

Example request:

```http
GET /api/jobs/HELLOJOB-JOB00001
```

Response: `200 OK`.

```json
{
  "id": "HELLOJOB-JOB00001",
  "jobId": "JOB00001",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "OUTPUT",
  "returnCode": "CC 0000"
}
```

Errors: `404`.

## 4. List spool files

`GET /api/jobs/:id/files`

Path parameter `id`: the job's complete API identifier.

Example request:

```http
GET /api/jobs/HELLOJOB-JOB00001/files
```

Response: `200 OK`.

```json
[
  {
    "id": "1",
    "ddName": "JESMSGLG",
    "stepName": "JES2",
    "procStep": null
  },
  {
    "id": "2",
    "ddName": "JESJCL",
    "stepName": "JES2",
    "procStep": null
  },
  {
    "id": "3",
    "ddName": "JESYSMSG",
    "stepName": "JES2",
    "procStep": null
  }
]
```

File IDs are strings and are scoped to their job.
INPUT and ACTIVE jobs return `[]`; files become available at OUTPUT.
Failed jobs also provide spool files containing simulated diagnostics.

Errors: `404`.

## 5. Get spool file content

`GET /api/jobs/:id/files/:fileId`

Path parameters:

- `id`: the job's complete API identifier.
- `fileId`: an ID returned by the spool file listing.

Example request:

```http
GET /api/jobs/HELLOJOB-JOB00001/files/1
```

Response: `200 OK`. Content is a string with newline-separated text.

```json
{
  "id": "1",
  "ddName": "JESMSGLG",
  "stepName": "JES2",
  "procStep": null,
  "content": "$HASP373 HELLOJOB STARTED\n$HASP395 HELLOJOB ENDED - CC 0000\n"
}
```

Errors: `404`, including when a job has no available spool files yet.

## 6. Cancel a job

`DELETE /api/jobs/:id`

Path parameter `id`: the job's complete API identifier.
No request body.

Example request:

```http
DELETE /api/jobs/HELLOJOB-JOB00015
```

Response: `204 No Content`, with no response body.

This cancels an INPUT or ACTIVE job. It does not remove the job.
The job and its spool files stay available, and the job ends with status
`OUTPUT` and return code `CANCELED`. The stream sends a normal job update.

The mock cancels immediately. On the real server the job can take a moment
to stop, so clients should keep watching it until it reaches `OUTPUT`.

Errors: `404`, `409` if the job has already finished, and `401` on the real
server when not logged in.

## 7. Subscribe to job changes

`GET /api/stream`

No request body. Optional `environmentId` query parameter (see "Environment
routing"): the stream sends only that environment's jobs.

Example request:

```sh
curl -N http://localhost:4000/api/stream
```

Response: `200 OK`, with `Content-Type: text/event-stream`.

The connection stays open. An initial comment confirms the connection:

```text
: connected

```

Job creation and every status change send an unnamed SSE message.
The data is the complete shared job object, plus `missedStates` when needed:

```text
data: {"id":"HELLOJOB-JOB00015","jobId":"JOB00015","name":"HELLOJOB","owner":"SHARIB","status":"ACTIVE","returnCode":null}

data: {"id":"HELLOJOB-JOB00015","jobId":"JOB00015","name":"HELLOJOB","owner":"SHARIB","status":"OUTPUT","returnCode":"CC 0000"}

```

`missedStates` (optional, real server only): the statuses the job must have
passed through without the server seeing them, in order, for example
`["ACTIVE"]` when a job went from `INPUT` to `OUTPUT` between two checks. It
appears only on the message that reported the jump, never in `GET /api/jobs`.
The mock sends every status change as it happens, so it never sets it.

```text
data: {"id":"HELLOJOB-JOB00015","jobId":"JOB00015","name":"HELLOJOB","owner":"SHARIB","status":"OUTPUT","returnCode":"CC 0000","missedStates":["ACTIVE"]}

```

If live updates stop because the mainframe rejected the login, a named event
is sent to connected clients, and to any client that connects afterwards:

```text
event: stream-stopped
data: {"error":"Mainframe login failed. Live updates are stopped until the server restarts."}

```

The connection stays open but no more job updates arrive, so clients should
tell the user. Reconnecting does not help until the server restarts. Don't poll
`GET /api/jobs` instead: each call sends the rejected login again, which can lock
the mainframe account. The web app keeps the connection open, shows the message,
and recovers when a restart drops the connection.

To simulate this on the mock, connect with `GET /api/stream?mockStreamStopped=true`.

Each message ends with a blank line.
A heartbeat comment is sent about every 15 seconds.
Disconnected clients are removed and their heartbeat timers are cleared.

The stream only delivers new events; it does not replay missed events.
Clients should fetch GET /api/jobs when connecting or reconnecting
to obtain the current state.

## Job history

Every job submitted through `POST /api/jobs` is saved in the
database: the SQLite file `server/spoolify.db`, which is created on first run and is
gitignored, or Postgres ([database.md](database.md)).
A row is written as soon as the job is submitted, and is updated as the job
changes status, until it reaches `OUTPUT` with its final return code.

Restarting a server does not lose history. Only jobs submitted through
Spoolify are recorded: the mock's seed jobs and jobs submitted by other tools
are not.

The mock and real servers share the file but keep separate history: each server
only lists, reads, and deletes its own rows, and applies the retention policy
below to its own rows only.

History rows cannot be created or edited through the API.

### Retention policy

Old history rows are **archived, never deleted**. Nothing exports history yet,
so a deleted row would be gone for good. An archived row keeps all its data; it
is only left out of the default `GET /api/history` list.

Two limits decide when a row is archived. Both are environment variables, so
they can change without a code change. Each must be a whole number, and `0`
turns that limit off:

| Variable | Default | Archives |
|---|---|---|
| `HISTORY_MAX_ROWS` | `500` | Every row past the server's newest N unarchived rows |
| `HISTORY_MAX_AGE_DAYS` | `0` (off) | Every row submitted more than N days ago |

With neither variable set, the policy matches the old fixed cap: the newest 500
rows are listed, and older ones are archived instead of removed.

- The policy runs each time a job is submitted, so changing a limit takes
  effect on the next submit after a restart.
- The real server reads these from `server/.env`. The mock server does not
  load `server/.env`; set them in the shell instead, e.g.
  `HISTORY_MAX_ROWS=50 npm run mock`.
- An invalid value (not a whole number) stops the server at startup with an
  error naming the variable.
- Raising a limit does not unarchive rows that were already archived.

To see archived rows, use `GET /api/history?archived=true`.
`GET /api/history/:id` and `DELETE /api/history/:id` work on archived rows the
same as on current ones, and a schedule's or chain's job list (sections 18 and
22) still includes its archived rows.

Limitation: if the mock restarts while a job is still running, that job's
history row keeps its last status (`INPUT` or `ACTIVE`), because the mock no
longer knows about the job. The real server's limitation is listed under
"Running the real server".

### History entry shape

```json
{
  "historyId": 42,
  "id": "HELLOJOB-JOB00015",
  "jobId": "JOB00015",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "OUTPUT",
  "returnCode": "CC 0000",
  "submittedAt": "2026-11-14T18:02:11.482Z",
  "finishedAt": "2026-11-14T18:02:17.519Z",
  "chainId": null,
  "chainStep": null,
  "archivedAt": null,
  "environmentId": "env_default",
  "idReused": false
}
```

- `historyId`: integer that identifies the history row; use this value in
  `/api/history/:id` paths.
- `id`, `jobId`, `name`, `owner`, `status`, `returnCode`: the shared job shape,
  as last seen. `id` can be passed to `/api/jobs/:id` only while the server still
  has the job, and is not unique in history: the mock reuses job numbers after
  a restart, and JES eventually reuses job IDs.
- `submittedAt`: UTC ISO timestamp of the submit.
- `finishedAt`: UTC ISO timestamp of when the server saw the job reach `OUTPUT`,
  or `null` before then.
- `chainId`, `chainStep`: set when a job chain submitted the job (see Job
  chains): the chain's `id`, and the step's 0-based position in it. `null`
  otherwise.
- `archivedAt`: UTC ISO timestamp of when the retention policy archived the
  row, or `null` if it is current.
- `idReused`: `true` once a later job in the same environment got the same `id`.
  `/api/jobs/:id` is then that newer job, so don't show its output or status for
  this entry, which also stops changing. Only jobs submitted through Spoolify are
  noticed. A job submitted some other way that reuses an ID is not.
- `environmentId`: the environment the job ran in. `null` only for rows of an
  organization that had no environment when SPOOL-40's migration ran; no
  environment lists those.

## 8. List job history

`GET /api/history`

Optional query parameters:

- `owner`, `name`, `status`: same matching as `GET /api/jobs`.
- `from`: only jobs submitted at or after this time.
- `to`: only jobs submitted at or before this time.
- `archived`: `true` lists only archived rows (see Retention policy); `false`,
  the default, lists only current ones. Any other value is a `400`.

`from` and `to` accept a date (`2026-11-14`) or an ISO date-time with a time zone
(`2026-11-14T09:30:00Z`, `2026-11-14T09:30:00-05:00`). A date means a UTC day
and includes the whole day, so `from=2026-11-14&to=2026-11-14` returns all of
that day's jobs. To filter by a day in another time zone, send its first and last
moments as date-times, as the web app does.

Filters combine with AND. Each parameter may appear only once.
Unknown query parameters are rejected. Results are newest first.

Example request:

```http
GET /api/history?owner=SHARIB&status=OUTPUT&from=2026-11-01&to=2026-11-14
```

Response: `200 OK`, with a JSON array of history entries (without `jcl`).
No matches returns `[]`.

Errors: `400`, including for an invalid date.

## 9. Get a history entry

`GET /api/history/:id`

Path parameter `id`: the entry's `historyId`.

Example request:

```http
GET /api/history/42
```

Response: `200 OK`, with the history entry plus `jcl`, the exact JCL that was
submitted, so the job can be submitted again.

```json
{
  "historyId": 42,
  "id": "HELLOJOB-JOB00015",
  "jobId": "JOB00015",
  "name": "HELLOJOB",
  "owner": "SHARIB",
  "status": "OUTPUT",
  "returnCode": "CC 0000",
  "submittedAt": "2026-11-14T18:02:11.482Z",
  "finishedAt": "2026-11-14T18:02:17.519Z",
  "jcl": "//HELLOJOB JOB (ACCT),'HELLO'\n//STEP1 EXEC PGM=IEFBR14"
}
```

Errors: `404`.

## 10. Delete a history entry

`DELETE /api/history/:id`

Path parameter `id`: the entry's `historyId`. No request body.

Response: `204 No Content`. This removes the history row only; it does not
cancel or change the job.

Errors: `404`. On the real server, also `401` without a session and `403` for a
`viewer` (since SPOOL-39; before that it needed no login). The mock needs neither.

## Login

Logging in sets an HTTP-only cookie, `spoolify_session`, which the browser
then sends with every request. On the real server it is required for every
route that changes something; the mock gates only the organization and user
routes on it, so a browser session works through the Login screen either way.

On the real server, sessions last 24 hours and are kept in memory, so
restarting the server logs everyone out. Users are stored in
`server/spoolify.db` and survive restarts. There is no signup. To create a
user, or reset a user's password, run this from the `server` directory and
type the password when asked:

```sh
npm run seed-user -- <username> [--role viewer|operator|admin]
```

Usernames follow the same rules as job owners (1–8 characters) and are not case
sensitive; they are stored and returned in uppercase. Passwords need at least
8 characters.

The mock has no real user database: it accepts any username in that format
with any non-empty password (no `npm run seed-user` needed), just so the
Login UI and session cookie behave the same way they do against the real
server.

## 11. Log in

`POST /api/login`

Body:

```json
{
  "username": "rushd",
  "password": "your-password"
}
```

Response: `200 OK`, with a `Set-Cookie` header for `spoolify_session`.

```json
{
  "username": "RUSHD"
}
```

Errors: `401` for a wrong username or password. The message is the same for
both, and no cookie is set.

## 12. Log out

`POST /api/logout`

No request body. Ends the session and clears the cookie.

Response: `204 No Content`. Logging out without a session also returns `204`.

## 13. Get the logged-in user

`GET /api/me`

Response: `200 OK`, the PRD §9.3 user shape. `orgId` is the organization the
user acts in, and `role` is their role there (`null` if they have none).

```json
{
  "username": "RUSHD",
  "orgId": "org_default",
  "role": "operator"
}
```

Errors: `401` if not logged in or the session has expired.

## Schedules

Both servers can submit saved JCL on their own: once at a set time (`runAt`)
or repeatedly on a cron timetable (`cron`). Schedules are stored in the same
database as job history, so they survive a restart. Like history, the mock
and the real server each see only their own schedules.

Each fire goes through the same submit path as `POST /api/jobs` and is recorded
in job history.

On the real server, creating, pausing, resuming, and deleting a schedule
require a Spoolify session and the `operator` or `admin` role. These actions
return `401` without a session and `403` for a `viewer`. The
creator becomes the schedule's `owner` and the owner of every job it
submits. Listing schedules stays open. The mock allows schedule actions
without a session. Its schedules have `owner: null`, and their jobs use
the mock's default owner.

If submission fails, the server logs the error and stores it in `lastError`.
A recurring schedule stays armed after a failed submission. A one-off
schedule becomes disabled after its first submission attempt, whether that
attempt succeeds or fails.

**Time zone:** cron expressions run in the server's local time zone, reported
in each schedule's `timezone` field. Users cannot pick another zone. `runAt` is
an absolute instant, so time zones do not affect it.

**After a restart:** every enabled schedule is armed again. A recurring
schedule does not catch up on runs it missed while the server was down. It
waits for its next time. A one-off whose `runAt` passed while the server was
down fires once, as soon as the server starts.

### Schedule shape

```json
{
  "id": 3,
  "owner": "SHARIB",
  "name": "NIGHTLY",
  "jcl": "//NIGHTLY JOB (ACCT)\n//S1 EXEC PGM=IEFBR14",
  "cron": "0 2 * * *",
  "runAt": null,
  "enabled": true,
  "timezone": "America/Toronto",
  "createdAt": "2026-11-16T23:41:47.357Z",
  "lastRunAt": "2026-11-16T07:00:00.004Z",
  "nextRunAt": "2026-11-17T07:00:00.000Z",
  "lastJobId": "NIGHTLY-JOB00021",
  "lastError": null,
  "environmentId": "env_default"
}
```

- `owner`: the logged-in user who created the schedule; `null` on the mock.
- Exactly one of `cron` and `runAt` is set.
- `nextRunAt`: `null` while paused, and after a one-off has fired.
- `lastJobId`: API `id` of the job most recently submitted by this schedule.
- `lastError`: message from the most recent failed fire, cleared by the next
  successful one.
- `environmentId`: the environment the schedule was created in. It always
  fires there.
- All times are UTC ISO timestamps.

## 14. Create a schedule

`POST /api/schedules` with `Content-Type: application/json`.

```json
{ "name": "Nightly cleanup", "jcl": "//NIGHTLY JOB ...", "cron": "0 2 * * *" }
```

```json
{ "jcl": "//NIGHTLY JOB ...", "runAt": "2026-11-17T09:30:00-05:00" }
```

- `jcl` (required): must contain a JOB statement.
- `cron`: standard 5-field cron expression (minute, hour, day of month,
  month, day of week). A seconds field is not accepted.
- `runAt`: ISO date-time with a time zone, in the future.
- `name` (optional): up to 100 characters. Defaults to the JCL job name.
- `environmentId` (optional while the caller's organization has one
  environment): where the schedule fires. See "Environment routing".

Send exactly one of `cron` and `runAt`.

Response: `201 Created`, with the schedule and a `Location` header.
Invalid input returns `400`.

## 15. List schedules

`GET /api/schedules` returns `200 OK` with all schedules, oldest first.
`GET /api/schedules/:id` returns one schedule, or `404`.

## 16. Pause or resume a schedule

`PATCH /api/schedules/:id` with `{ "enabled": false }` or `{ "enabled": true }`.

Pausing stops the schedule immediately. Resuming re-arms it from its next
time. Resuming a one-off whose `runAt` has passed returns `409`; create a new
schedule instead.

Response: `200 OK`, with the updated schedule.

## 17. Delete a schedule

`DELETE /api/schedules/:id` stops the schedule and removes it permanently.
Jobs it already submitted stay in job history.

Response: `204 No Content`, or `404`.

## 18. List a schedule's jobs

`GET /api/schedules/:id/history` returns `200 OK` with the history entries of
the jobs this schedule submitted, newest first, or `404`.

## Job chains

A chain is an ordered list of JCL steps. The server submits the first step,
waits for its job to reach `OUTPUT`, and submits the next step only if the job
ended with `CC 0000` through `CC 0004`. Any other result stops the chain, and
the steps after it are never submitted. This includes a higher condition code,
`JCL ERROR`, an `ABEND`, `CANCELED`, or no return code at all.

A chain runs in the background, so starting one returns straight away. Poll
`GET /api/chains/:id` for progress. The real server checks a running step's job
at the `JOB_POLL_MS` interval (1,500 ms by default), the same interval used by
the job stream. The mock checks every second. A step whose job has not reached
`OUTPUT` within 30 minutes (for example, a job held on the mainframe) fails the
chain.

Every step goes through the same submit path as `POST /api/jobs` and is
recorded in job history, tagged with the chain's `id` and the step's position.
Chains are stored in the same database as history, and the mock and the real
server each see only their own.

On the real server, starting and canceling a chain require a Spoolify
session and the `operator` or `admin` role. These actions return `401` without
a session and `403` for a `viewer`. The user who starts the
chain becomes its `owner` and the owner of every job it submits. Reading
chains stays open. The mock allows starting and canceling chains without a
session. Its chains have `owner: null`, and their jobs use the mock's
default owner.

**After a restart:** a chain cannot pick up where it left off. When a server
starts, any of its chains still marked `running` become `failed`. A step whose
job was still running becomes `failed`, and steps not yet submitted become
`skipped`. A job that was already submitted keeps running on the mainframe.

### Chain shape

```json
{
  "id": "4b1f0c3e-8d2a-4f6b-9c1e-2a7d5e8f9b10",
  "owner": "RUSHD",
  "status": "failed",
  "error": "Step 2 ended with CC 0008",
  "createdAt": "2026-11-22T18:02:11.482Z",
  "finishedAt": "2026-11-22T18:02:29.519Z",
  "environmentId": "env_default",
  "steps": [
    {
      "step": 0,
      "name": "EXTRACT",
      "state": "succeeded",
      "job": { "id": "EXTRACT-JOB00031", "jobId": "JOB00031", "status": "OUTPUT", "returnCode": "CC 0000" },
      "error": null
    },
    {
      "step": 1,
      "name": "SORT",
      "state": "failed",
      "job": { "id": "SORT-JOB00032", "jobId": "JOB00032", "status": "OUTPUT", "returnCode": "CC 0008" },
      "error": null
    },
    {
      "step": 2,
      "name": "REPORT",
      "state": "skipped",
      "job": null,
      "error": null
    }
  ]
}
```

- `id`: the chain ID, a UUID.
- `owner`: the logged-in user who started the chain; `null` on the mock.
- `status`: `running`, `succeeded` (every step passed), `failed` (a step did
  not pass), or `canceled`.
- `error`: why the chain failed, or `null`.
- `finishedAt`: when the chain stopped, or `null` while it is running. A
  canceled chain gets `finishedAt` when it is canceled, even if its last job is
  still running.
- `environmentId`: the environment the chain was started in. Every step is
  submitted and followed there.
- `steps`: every step, in run order, including steps that were never submitted.
  - `step`: 0-based position. `name`: the step's JCL job name.
  - `state`:
    - `pending`: not submitted yet, and will be if the steps before it pass.
    - `running`: submitted, and its job has not finished.
    - `succeeded`: its job ended with `CC 0000` through `CC 0004`.
    - `failed`: its job ended with anything else, or the step could not be
      submitted or followed.
    - `skipped`: never submitted, and never will be, because an earlier step
      failed or the chain was canceled.
  - `job`: the submitted job's API `id`, `jobId`, `status` and `returnCode` as
    last seen, or `null` if the step was never submitted.
  - `error`: why the step failed when its job did not decide it. Examples: the
    submit was rejected, the job could not be found, or it timed out. `null`
    otherwise.

## 19. Start a chain

`POST /api/chains` with `Content-Type: application/json`.

```json
{ "steps": ["//EXTRACT JOB ...", "//SORT JOB ...", "//REPORT JOB ..."] }
```

- `steps` (required): 1 to 20 JCL strings, in run order. Each must contain a
  JOB statement.
- Mock only: a step can instead be an object with `jcl` and `mockResult`
  (same values as `POST /api/jobs`), to choose how that step ends:
  `{ "jcl": "//SORT JOB ...", "mockResult": "CC 0008" }`.
- `environmentId` (optional while the caller's organization has one
  environment): where every step runs. See "Environment routing".

Response: `202 Accepted`, with the chain and a `Location` header. The first
step is already `running`. Invalid input returns `400`, and no step is
submitted.

## 20. List chains

`GET /api/chains` returns `200 OK` with all chains, newest first.
`GET /api/chains/:id` returns one chain, or `404`.

## 21. Cancel a chain

`POST /api/chains/:id/cancel` stops the chain before its next step is
submitted. It does not cancel a job that is already running. That job keeps
running, and its step still updates when it finishes. To stop the job too,
cancel it with `DELETE /api/jobs/:id`.

Response: `200 OK`, with the chain (`status: "canceled"`). A chain that has
already finished returns `409`. An unknown chain returns `404`.

## 22. List a chain's jobs

`GET /api/chains/:id/history` returns `200 OK` with the history entries of the
jobs this chain submitted, in step order, or `404`.

## Organizations and environments

An organization is a team sharing this deployment. An environment is one z/OSMF
endpoint the organization uses. [environments.md](environments.md) explains the
model, the health checks and the migration. How the job, schedule, chain and
history routes pick an environment is under "Environment routing" below.

All of these routes need a login (`401` without one). Creating needs a platform
admin (`403` otherwise). Registering an environment needs the `admin` role in
that organization, or a platform admin (`403` otherwise), and so does changing
an organization's settings. Reading needs
membership of that organization, with any role, or a platform admin. Any other
organization, or an unknown ID, is `404`, so organization IDs can't be probed.
`orgId` is never taken from the request.

On the mock, every login is a platform admin and an `admin` in `org_default`. That
organization starts with one environment, `env_default`, and every mock
environment is `healthy`.

### Organization shape

```json
{
  "id": "org_8f2c1a0b",
  "name": "Acme Insurance",
  "createdAt": "2026-12-03T15:00:00.000Z",
  "aiEnabled": false
}
```

- `aiEnabled`: whether its admin has turned AI assist on (section 36). `false`
  for every organization until then. On the mock, `org_default` starts with
  `true`.

Existing installs get one organization, `org_default`, named `Default`.

### Environment shape

```json
{
  "id": "env_2a91c3d4",
  "orgId": "org_8f2c1a0b",
  "name": "prod",
  "zosmfBaseUrl": "https://zosmf.acme.example:10443",
  "status": "healthy",
  "lastCheckedAt": "2026-12-03T15:00:00.000Z"
}
```

- `status`: `healthy`, `unreachable` (no answer, a timeout, or an HTTP error),
  or `auth_failed` (z/OSMF rejected the user or password). Anything other than
  `healthy` means the environment can't be used.
- `lastCheckedAt`: when the last health check ran. A non-`healthy` environment
  whose `lastCheckedAt` stops moving is no longer being checked automatically:
  `auth_failed` is never retried, and `unreachable` stops after 5 failed
  checks in a row. A server restart checks it again.
- The mainframe user and password are never returned, by any route.

## 23. Create an organization

`POST /api/orgs` with `Content-Type: application/json`. Platform admins only.

```json
{ "name": "Acme Insurance" }
```

- `name` (required): 1–100 characters, trimmed.

Response: `201 Created`, with the organization and a `Location` header.
Errors: `400` (bad or unknown field), `401`, `403`, `415`.

## 24. Get an organization

`GET /api/orgs/:id` returns `200 OK` with the organization. Errors: `401`,
`404`.

`GET /api/orgs` returns `200 OK` with the organizations the signed-in user
can access. It lists the user's memberships, or all organizations for a
platform admin. Each entry includes the organization fields and the caller's
`role` in that organization, or `null` for access through platform admin
status alone. Signed-out requests return `401`.

## 25. Register an environment

`POST /api/orgs/:id/environments` with `Content-Type: application/json`.
Needs the `admin` role in the organization, or a platform admin.

```json
{
  "name": "prod",
  "zosmfBaseUrl": "https://zosmf.acme.example:10443",
  "username": "Z12345",
  "password": "mainframe-password"
}
```

- `name` (required): 1–50 characters, trimmed. Unique within the organization.
- `zosmfBaseUrl` (required): an `https` URL with only a host and an optional
  port. It is returned as its origin (a default `:443` is dropped).
- `username` (required): the mainframe user ID, 1–8 characters. It is stored
  in uppercase.
- `password` (required): 1–100 characters.

The server checks the endpoint with these credentials before saving, which
takes up to 10 seconds. The environment is saved whatever the result, and the
response's `status` shows it.

Response: `201 Created`, with the environment. Errors: `400`, `401`, `403`,
`404` (unknown organization), `409` (the name is taken in this organization),
`415`. A real server without `SPOOLIFY_SECRET_KEY` returns `500` and saves
nothing.

## 26. List an organization's environments

`GET /api/orgs/:id/environments` returns `200 OK` with the organization's
environments, oldest first. Errors: `401`, `404`.

## Roles

Since SPOOL-39 (FR-19), each user has a role in each organization they belong
to. One user can have different roles in different organizations.
[auth.md](auth.md) explains how roles are stored and checked.

| Role | Can |
| --- | --- |
| `viewer` | Read only |
| `operator` | Also submit and cancel jobs, manage schedules and chains, delete history |
| `admin` | Also change roles, register environments, turn AI assist on or off, and manage the organization's notification targets |

On the real server, a `viewer` gets `403` from every route that changes
something. Jobs, schedules, chains and history are checked against the role in
the organization of the environment the request acts in (see "Environment
routing"), so a user can be an operator in one organization's environments and
a viewer in another's. Organization routes are checked against the role in the
organization in the path.

The mock's job, schedule, chain and history routes stay open to everyone.
Every mock login is an `admin` (and a platform admin) of `org_default`, so the
mock's organization routes never return `403`. `PATCH /api/users/:username`
works on the mock and returns the same shapes and errors as the real server.

## 27. Change a user's role

`PATCH /api/users/:username` with `Content-Type: application/json`. Needs the
`admin` role in the caller's organization, or a platform admin.

```json
{
  "role": "viewer"
}
```

The role changes in the caller's own organization, never one named in the
request. `role` is the only allowed field. The change applies to the user's
next request; they don't need to log in again.

Response: `200 OK`.

```json
{
  "username": "RUSHD",
  "orgId": "org_default",
  "role": "viewer"
}
```

Errors: `400` (missing, unknown or extra field), `401`, `403`, `404` (the user
isn't a member of the caller's organization), `409` (the change would leave
the organization with no admin), `415`.

## Dataset browser

Dataset routes require an operator or admin in the selected environment's
organization. The server uses that environment's stored mainframe account
for the catalog query and for member access. Pass `environmentId` in the
query string when selecting an environment explicitly or when the organization
has more than one environment.

### 28. List datasets

`GET /api/datasets?environmentId=env_default`

Returns `200 OK` with the z/OSMF catalog results for that account, or
`[]` if there are no results. The `type` field is the data set
organization reported by z/OSMF (for example, `PO` for partitioned or
`PS` for sequential), or `null` when unavailable. The mainframe
checks access to the member separately when it is read.

```json
[
  { "name": "DEMO.JCL", "type": "PO" }
]
```

### 29. Read a PDS member

`GET /api/datasets/DEMO.JCL/members/HELLO?environmentId=env_default`

Returns `200 OK` with the member's newline-separated text in `content`.
Dataset and member names are case-insensitive. URL-encode special
characters in path parameters, such as `#` as `%23`.

```json
{
  "name": "DEMO.JCL",
  "member": "HELLO",
  "content": "//HELLO JOB (ACCT),'DEMO'\n//STEP1 EXEC PGM=IEFBR14\n"
}
```

### 30. List PDS members

`GET /api/datasets/DEMO.JCL/members?environmentId=env_default`

Returns `200 OK` with a list of member names, or `[]` for an empty PDS.

```json
[
  { "name": "HELLO" }
]
```

Dataset routes use the environment routing errors below. Invalid names return
`400`. When z/OSMF reports a missing member with `404`, the API returns
`404` with `Dataset member not found`. A missing dataset reported with
`404` during member listing returns `Dataset not found`. Mainframe access denials return
`403`, and connection failures return `502`.

In mock mode, sign in with a valid username and any nonempty password.
`env_default` contains the example dataset and member. Other mock
environments start with empty catalogs.

## Environment routing

Since SPOOL-40 (FR-20, PRD §9.5), every job, schedule, chain and history route,
and the job stream, works in one environment. A request sees only that
environment's jobs, schedules, chains and history, and anything it creates runs
there. [environments.md](environments.md) explains the rules in more detail.

**Choosing the environment.** Send `environmentId`:

- in the JSON body of `POST /api/jobs`, `POST /api/schedules` and
  `POST /api/chains`, next to the other fields;
- as a query parameter everywhere else, for example
  `GET /api/history?environmentId=env_2a91c3d4` or
  `PATCH /api/schedules/3?environmentId=env_2a91c3d4`.

Either place works on any route. When it is left out:

| Caller's organization has | The request uses |
| --- | --- |
| One environment | That environment |
| More than one | Nothing: `400` (`environmentId is required`) |
| None | Nothing: `409` |

The caller's organization is the logged-in user's `orgId` (`GET /api/me`), or
`org_default` without a login. So a deployment with one environment works
exactly as before, with no `environmentId` anywhere (NFR-01). On a real server
whose default organization has no environment yet, reads still work (old rows
are in `env_default`), and job routes return `500`.

**Who can use an environment.** Members of its organization (any role) and
platform admins can read it. Without a login, only the default organization's
environments can be read. Any other environment, or an unknown ID, is `404`.
Writes also need the `operator` role in the environment's organization (see
"Roles").

**Things in another environment are not found.** `GET`, `PATCH`, `DELETE` and
cancel on a job, schedule, chain or history entry from a different environment
return `404`, as if it didn't exist.

**Schedules and chains keep their environment.** A schedule fires in the
environment it was created in, and a chain runs every step in the environment
it was started in, whoever looks at them and whatever their organization later
has.

The mock follows the same rules with its own in-memory environments. Each mock
environment is a separate simulated mainframe. Its writes need no login, and a
mock login is a platform admin, so it can use every mock environment.

## AI assist

AI assist sends a job's own text to a hosted LLM (FR-23/24).
[ai-assist.md](ai-assist.md) covers the configuration, the mock provider and
how failures are handled. The provider and model are pinned in
`config/llm.yaml`. It is off on the real server until `LLM_API_KEY` is set and
an admin turns it on for the organization (section 36). The mock server uses a
built-in mock LLM and starts with it on in `org_default`, so it works with no
setup.

## 28. AI assist status

`GET /api/ai/status`, optionally with `?environmentId=` (see "Environment
routing", which also gives its `400`, `404` and `409` errors). No login needed for
the default organization.

```json
{ "enabled": true, "provider": "anthropic", "model": "anthropic/claude-opus-5-5" }
```

- `enabled`: whether AI actions can be used in this environment. `false` on the
  real server until `LLM_API_KEY` is set, and on both servers while the
  environment's organization has `aiEnabled: false`.
- `provider`: `anthropic`, or `mock` on the mock server (unless it has a key).
- `model`: what answers, as `provider/model-id`, or `mock`. The same value is
  returned with each AI answer.

Never includes the API key (NFR-06).

## 29. Explain a job

`POST /api/jobs/:id/explain` (FR-23). No body. Needs the `operator` role in the
job's environment's organization, like submitting a job. On the mock, no login
is needed.

Sends the finished job's return code and its `JESMSGLG`, `JESJCL` and
`JESYSMSG` spool files to the configured LLM, with a fixed prompt that only
allows answers grounded in that text ([ai-assist.md](ai-assist.md)). Nothing is
stored, and the job is not changed.

Response: `200 OK` (PRD §9.6):

```json
{
  "jobId": "PAYROLL-JOB00042",
  "summary": "STEP1 ended with ABEND S0C7 (a data exception)...",
  "suggestedJcl": null,
  "model": "anthropic/claude-opus-5-5",
  "generatedAt": "2026-12-04T15:00:00.000Z"
}
```

- `summary`: the explanation, in plain text. The UI must show it as
  AI-generated.
- `suggestedJcl`: always `null` here. "Suggest a fix" (RA-05) fills it.
- `model`: as in section 28.

Errors:

- `401`, `403`: not logged in, or not an operator.
- `403` with `{ "error": "AI assist is off for this organization. An admin can turn it on." }`:
  on both servers. Nothing is read or sent.
- `404`: the job doesn't exist in this environment.
- `409`: the job hasn't finished yet.
- `503` with `{ "error": "No AI suggestion available." }`: `LLM_API_KEY` isn't
  set, or the model failed, timed out, declined or gave an empty or cut-off answer.
  Show that message rather than a blank (NFR-04).

## 30. Suggest a fix for a job

`POST /api/jobs/:id/suggest-fix` (FR-24). No body. Same access as section 29:
the `operator` role on the real server, no login on the mock.

Like section 29, plus the JCL the job was submitted with (from job history), so
the model can draft corrected JCL ([ai-assist.md](ai-assist.md)). Nothing is
stored, applied or submitted: the client shows the suggestion, and a person
decides whether to submit it with `POST /api/jobs`.

Response: `200 OK`, the same shape as section 29:

```json
{
  "jobId": "PAYROLL-JOB00042",
  "summary": "IEF212I shows PAY.INPUT wasn't found by STEP1...",
  "suggestedJcl": "//PAYROLL JOB (ACCT)\n//STEP1 EXEC PGM=PAYCALC\n...",
  "model": "anthropic/claude-opus-5-5",
  "generatedAt": "2026-12-05T15:00:00.000Z"
}
```

- `suggestedJcl`: the complete corrected JCL, ending in a newline, or `null`
  when the model can't ground a fix in the job's output (`summary` then says
  why). JCL with no JOB statement, or identical to the submitted JCL, is
  returned as `null`.
- The UI must show the answer as AI-generated and never submit it without the
  user's own click.

Errors: as in section 29, plus `409` when Spoolify doesn't have the JCL the job
was submitted with (a job submitted by another tool, or a mock seed job).


## Notification targets

Since SPOOL-42 (FR-21, PRD §9.4), a notification target says where an event's
notification goes: an email address or a webhook URL, subscribed to one or more
event types. [notifications.md](notifications.md) covers the events and how
delivery works.

Targets always belong to the caller's organization (`orgId` from
`GET /api/me`), never one named in the request. Each has a `scope`:

| `scope` | Whose | Who can create it | Who sees it in `GET` |
| --- | --- | --- | --- |
| `org` | The organization's | Its admins | Its admins |
| `user` | The creator's own | Any operator or admin, for themselves | Only the creator, not even an admin |

A platform admin counts as an admin of the organization they act in. A viewer
can't create or list targets (`403`).

### Notification target shape

```json
{
  "id": "nt_5a1b2c3d",
  "orgId": "org_default",
  "scope": "org",
  "kind": "webhook",
  "target": "https://hooks.slack.com/…",
  "events": ["job.failed", "schedule.failed"],
  "createdBy": "RUSHD",
  "createdAt": "2026-12-06T15:00:00.000Z",
  "lastDelivery": {
    "status": "failed",
    "attempts": 4,
    "error": "HTTP 500",
    "at": "2026-12-06T15:03:05.000Z"
  }
}
```

- `kind`: `email` or `webhook`.
- `target`: an email address is shown in full. A webhook URL is shown as its
  origin followed by `/…`, because Slack, Discord and Teams put the secret in
  the path. The full URL is stored encrypted (it needs `SPOOLIFY_SECRET_KEY`)
  and never returned.
- `events`: one or more of `job.failed`, `chain.failed`, `chain.completed`,
  `schedule.failed`, always in that order.
- `lastDelivery`: the latest delivery to this target, or `null` before the
  first one. `status` is `delivered` or `failed`. `error` is why the last
  attempt failed (`null` when delivered), with secrets removed. `attempts` is
  `0` when nothing could be tried, e.g. an email target on a server with no
  `SMTP_URL`. A webhook that is still being retried has no result yet.

Notifications are sent by the real server when a job, chain or schedule fails,
or a chain completes; see [notifications.md](notifications.md#when-events-fire).

## 31. Create a notification target

`POST /api/notifications` with `Content-Type: application/json`.

```json
{
  "scope": "org",
  "kind": "webhook",
  "target": "https://hooks.slack.com/services/T000/B000/XXXX",
  "events": ["job.failed", "schedule.failed"]
}
```

All four fields are required, and no others are allowed. A webhook `target`
must be an `https` URL of at most 2048 characters, with no user name or
password in it. An email `target` must look like an email address. Repeated
events are saved once.

Response: `201 Created`, the notification target shape.

Errors: `400` (missing, unknown or invalid field, including `orgId`), `401`,
`403` (a viewer, or `scope: "org"` without the admin role), `415`, `500`
(`SPOOLIFY_SECRET_KEY` not set on the real server).

## 32. List notification targets

`GET /api/notifications`. Needs the `operator` role or higher.

Returns the targets the caller may see (see the table above), oldest first:
an admin gets the organization's targets and their own, an operator gets only
their own.

Response: `200 OK`, an array of notification target shapes.

Errors: `401`, `403` (a viewer).

The mock has both routes with the same rules, shapes and errors, kept in
memory. Every mock login is an admin, and the mock never sends notifications,
so `lastDelivery` stays `null`.

## API keys

Since SPOOL-52 (FR-25), a CI/CD pipeline can call the API with a key instead of
a login. Send it on every request:

```
Authorization: Bearer spk_…
```

A key belongs to one organization and has one role, checked like a user's (see
"Roles"). It sees and acts in that organization only. `GET /api/me` and the
`owner` of what it creates show the user who created the key. An unknown or
revoked key gets `401` (`Invalid or revoked API key`) from every route,
including the reads that need no login. [ci-integration.md](ci-integration.md)
shows a pipeline using one.

The three routes below need the `admin` role in the caller's organization, or a
platform admin, and a login: a key can't manage keys, whatever its role
(`403`). They only ever touch the caller's own organization.

### API key shape

```json
{
  "id": "key_5a1b2c3d",
  "orgId": "org_default",
  "name": "GitHub Actions",
  "role": "operator",
  "prefix": "spk_Vd3kQz1x",
  "createdBy": "RUSHD",
  "createdAt": "2026-12-25T15:00:00.000Z",
  "lastUsedAt": null,
  "revokedAt": null
}
```

- `prefix`: the start of the key, to tell keys apart. The full key is never
  shown again.
- `lastUsedAt`: accurate to about a minute, or `null` if never used.
- `revokedAt`: when the key was revoked, or `null` while it works.

## 33. Create an API key

`POST /api/keys` with `Content-Type: application/json`.

```json
{
  "name": "GitHub Actions",
  "role": "operator"
}
```

Both fields are required, and no others are allowed. `name` is at most 50
characters. `role` is `viewer`, `operator` or `admin`.

Response: `201 Created`, the API key shape plus `key`, the full key. This is the
only response that ever contains it.

Errors: `400`, `401`, `403`, `415`.

## 34. List API keys

`GET /api/keys`

Response: `200 OK`, an array of API key shapes, oldest first, revoked ones
included.

Errors: `401`, `403`.

## 35. Revoke an API key

`DELETE /api/keys/:id`

The key stops working on its next request. Revoking it again changes nothing.

Response: `204 No Content`.

Errors: `401`, `403`, `404` (no such key in the caller's organization).

The mock has all three routes with the same rules, shapes and errors, kept in
memory. Its job, schedule, chain and history writes stay open to everyone, so a
`viewer` key is not refused there.

## 36. Turn AI assist on or off

`PATCH /api/orgs/:id` with `Content-Type: application/json` (SPOOL-77). Needs the
`admin` role in that organization, or a platform admin.

```json
{ "aiEnabled": true }
```

- `aiEnabled` (required): a boolean. It applies from the next request.

Response: `200 OK`, with the organization. Errors: `400` (bad or unknown field),
`401`, `403`, `404`, `415`.
