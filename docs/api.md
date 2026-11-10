# Spoolify API contract

The dashboard and servers use this contract.

## Running the mock server

From the `server` directory:

```sh
npm run mock
```

Base URL: `http://localhost:4000`

The mock server uses in-memory data seeded from `web/src/mockJobs.js`.
Restarting the server resets all changes. No mainframe connection is required.

## Running the real server

From the `server` directory, with `server/.env` filled in:

```sh
npm run dev
```

It uses the same base URL and the same responses as the mock, with these differences:

- `POST /api/jobs` ignores `owner` and `mockResult`. The owner is the logged-in user.
- `GET /api/jobs` without `owner` returns only the logged-in user's jobs.
- `:id` can also be a bare job ID such as `JOB00015`.
- Job objects also include `jobName`, which has the same value as `name`.
- `GET /api/stream` checks the mainframe about every 5 seconds, so updates can
  arrive up to 5 seconds late and a short-lived status may never be sent.
- If the mainframe rejects the login, the stream sends `stream-stopped` and stops
  checking until the server restarts, so that retries cannot lock the account.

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
- `401 Unauthorized`: real server only; the mainframe rejected the login in `server/.env`.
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

Errors: `400`, `413`, `415`.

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

Errors: `404`, or `409` if the job has already finished.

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