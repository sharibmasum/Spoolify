# Spoolify API contract

The dashboard and servers use this contract.

## Running the mock server

From the `server` directory:

```sh
npm run mock
```

Base URL: `http://localhost:4000`

The mock server uses in-memory data seeded from `web/src/mockJobs.js`.
Restarting the server resets the live job list. No mainframe connection is required.
Job history (sections 8–10) is stored in `server/spoolify.db` and survives restarts.

## Running the real server

From the `server` directory, with `server/.env` filled in:

```sh
npm run dev
```

It uses the same base URL and the same responses as the mock, with these differences:

- `POST /api/jobs` and `DELETE /api/jobs/:id` require a logged-in session
  (see "Login" below) and return `401` without one. All `GET` routes stay open.
- `POST /api/jobs` ignores `owner` and `mockResult`. The owner is the logged-in
  Spoolify user. `GET /api/jobs` still reports the mainframe account as the owner,
  because every job runs under that one account; history keeps the Spoolify user.
- `GET /api/jobs` without `owner` returns only the logged-in user's jobs.
- `:id` can also be a bare job ID such as `JOB00015`.
- Job objects also include `jobName`, which has the same value as `name`.
- `GET /api/stream` checks the mainframe about every 5 seconds, so updates can
  arrive up to 5 seconds late and a short-lived status may never be sent.
- If the mainframe rejects the login, the stream sends `stream-stopped` and stops
  checking until the server restarts, so that retries cannot lock the account.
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
  "returnCode": null
}
```

- `id`: unique API identifier; use this value in `:id` paths.
- `jobId`: simulated JES job identifier.
- `name`: job name from the JCL JOB statement.
- `owner`: uppercase owner name.
- `status`: `INPUT`, `ACTIVE`, or `OUTPUT`.
- `returnCode`: null until completion, then a string such as `CC 0000`,
  `CC 0008`, `JCL ERROR`, `ABEND S0C7`, or `CANCELED`.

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

- `400 Bad Request`: invalid JSON, request fields, or query parameters.
- `401 Unauthorized`: real server only; not logged in (or wrong username or
  password on `POST /api/login`), or the mainframe rejected the login in `server/.env`.
- `404 Not Found`: unknown job, spool file, or route.
- `409 Conflict`: the job has already finished, so it cannot be canceled.
- `413 Payload Too Large`: request body exceeds 1 MiB.
- `415 Unsupported Media Type`: POST request is not application/json.
- `500 Internal Server Error`: unexpected server failure, or `server/.env` is incomplete.
- `502 Bad Gateway`: real server only; the mainframe is unreachable or returned an error.

## 1. Submit a job

`POST /api/jobs`

Body:

- `jcl` (required): nonempty JCL string containing a JOB statement.
- `owner` (optional, mock only): 1–8 characters, starting with a letter, `@`, `#`,
  or `$`, followed by letters, digits, `@`, `#`, or `$`. Defaults to SHARIB.
- `mockResult` (optional, mock only): `CC 0000`, `CC 0008`, `JCL ERROR`,
  or `ABEND S0C7`. Defaults to `CC 0000`.

Job names follow the same character rules as owner names.
Names and owners are normalized to uppercase.
The mock checks for a JOB statement; it does not fully validate or execute JCL.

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

Response: `200 OK`, with a JSON array. No matches returns `[]`.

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

Path parameter `id`: the job's complete API identifier.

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

No request body or parameters.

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
The data is the complete shared job object:

```text
data: {"id":"HELLOJOB-JOB00015","jobId":"JOB00015","name":"HELLOJOB","owner":"SHARIB","status":"ACTIVE","returnCode":null}

data: {"id":"HELLOJOB-JOB00015","jobId":"JOB00015","name":"HELLOJOB","owner":"SHARIB","status":"OUTPUT","returnCode":"CC 0000"}

```

If live updates stop because the mainframe rejected the login, a named event
is sent to connected clients, and to any client that connects afterwards:

```text
event: stream-stopped
data: {"error":"Mainframe login failed. Live updates are stopped until the server restarts."}

```

The connection stays open but no more job updates arrive, so clients should
tell the user. Reconnecting does not help until the server restarts.

To simulate this on the mock, connect with `GET /api/stream?mockStreamStopped=true`.

Each message ends with a blank line.
A heartbeat comment is sent about every 15 seconds.
Disconnected clients are removed and their heartbeat timers are cleared.

The stream only delivers new events; it does not replay missed events.
Clients should fetch GET /api/jobs when connecting or reconnecting
to obtain the current state.

## Job history

Every job submitted through `POST /api/jobs` is saved in a SQLite file,
`server/spoolify.db`, which is created on first run and is gitignored.
A row is written as soon as the job is submitted, and is updated as the job
changes status, until it reaches `OUTPUT` with its final return code.

Restarting a server does not lose history. Only jobs submitted through
Spoolify are recorded: the mock's seed jobs and jobs submitted by other tools
are not.

The mock and real servers share the file but keep separate history: each server
only lists, reads, and deletes its own rows. Each keeps its newest 500 rows;
older ones are removed when a new job is submitted.

History rows cannot be created or edited through the API.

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
  "finishedAt": "2026-11-14T18:02:17.519Z"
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

## 8. List job history

`GET /api/history`

Optional query parameters:

- `owner`, `name`, `status`: same matching as `GET /api/jobs`.
- `from`: only jobs submitted at or after this time.
- `to`: only jobs submitted at or before this time.

`from` and `to` accept a date (`2026-11-14`) or an ISO date-time with a time zone
(`2026-11-14T09:30:00Z`, `2026-11-14T09:30:00-05:00`). A date means a UTC day
and includes the whole day, so `from=2026-11-14&to=2026-11-14` returns all of
that day's jobs.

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

Errors: `404`.

## Login

Real server only; the mock has no login. Logging in sets an HTTP-only cookie,
`spoolify_session`, which the browser then sends with every request. It is
required for `POST /api/jobs` and `DELETE /api/jobs/:id`.

Sessions last 24 hours and are kept in memory, so restarting the server logs
everyone out. Users are stored in `server/spoolify.db` and survive restarts.

There is no signup. To create a user, or reset a user's password, run this from
the `server` directory and type the password when asked:

```sh
npm run seed-user -- <username>
```

Usernames follow the same rules as job owners (1–8 characters) and are not case
sensitive; they are stored and returned in uppercase. Passwords need at least
8 characters.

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

Response: `200 OK`.

```json
{
  "username": "RUSHD"
}
```

Errors: `401` if not logged in or the session has expired.

## Schedules

Both servers can submit saved JCL on their own: once at a set time (`runAt`)
or repeatedly on a cron timetable (`cron`). Schedules are stored in the same
SQLite file as job history, so they survive a restart. Like history, the mock
and the real server each see only their own schedules.

Each fire goes through the same submit path as `POST /api/jobs` and is recorded
in job history.

On the real server, creating, pausing/resuming and deleting a schedule require
a login (see Login), like submitting a job; without one they return `401`.
The user who creates a schedule becomes its `owner` and the owner of every job
it submits. Listing schedules stays open. The mock has no login, so its
schedules have `owner: null` and their jobs get the mock's default owner. If the submit fails (for example, `server/.env` is missing or
the mainframe rejects the login), the error is logged by the server and stored
in the schedule's `lastError`. The schedule stays armed.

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
  "lastError": null
}
```

- `owner`: the logged-in user who created the schedule; `null` on the mock.
- Exactly one of `cron` and `runAt` is set.
- `nextRunAt`: `null` while paused, and after a one-off has fired.
- `lastJobId`: API `id` of the job most recently submitted by this schedule.
- `lastError`: message from the most recent failed fire, cleared by the next
  successful one.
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
