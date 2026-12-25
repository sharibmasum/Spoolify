# Organizations and environments

FR-17 and FR-18 (PRD §6, §9.1, §9.2), built in SPOOL-38 (CC-04), and
environment routing, FR-20's backend (PRD §9.5), built in SPOOL-40 (CC-06). An
**organization** is a team sharing a deployment. An **environment** is one
z/OSMF endpoint that an organization uses, with its own mainframe login.
API details are in [api.md](api.md) §§23–26 and "Environment routing".

## What this does and doesn't do yet

- Organizations and environments can be created, read and listed, and every
  environment is health-checked.
- Every job, schedule, chain and history route, and the job stream, works in
  one environment and sees only its rows (below). Every schedule, chain and
  history row has an `environment_id` and that environment's `org_id`.
- The web app has a header switcher for accessible environments (SPOOL-54).
  Per-org roles (SPOOL-39) are in [auth.md](auth.md).

## Switching environments in the web app

The header groups environments by organization using `GET /api/orgs` and
`GET /api/orgs/:id/environments`. It initially selects the first environment
in the user's default organization when available. The selection applies to
the current signed-in session in the page.

Jobs, History, Chains, Schedules, and Datasets send the selected
`environmentId` on each request. Switching preserves the current page and
resets its lists, dialogs, and drafts. The old job event stream closes and
the app opens a stream and loads a fresh snapshot for the new environment.
In-flight results belong to the old view and cannot populate the new one.
The server enforces organization visibility and the role needed by each route.

## Data model

SQLite migration 6 in `server/lib/migrations.js`:

| Table / column | Notes |
|---|---|
| `organizations (id, name, created_at)` | IDs look like `org_8f2c1a0b`. Nothing deletes an organization. |
| `environments (id, org_id, name, zosmf_base_url, credentials, status, last_checked_at, failed_checks, created_at)` | `name` is unique per organization. `credentials` is ciphertext (below). `failed_checks` counts failed health checks in a row. |
| `users.org_id`, `users.platform_admin` | Each user belongs to exactly one organization. |
| `schedules`, `chains`, `job_history`: `environment_id`, `org_id` | Migration 8 (SPOOL-40). Set on insert from the environment the request was scoped to, or the schedule's or chain's own environment for the jobs they submit. Never from the owner or the request body. |

`orgId` is never read from a request body or query. The router rejects an
`orgId` field with `400`, and rows get the organization of their environment.

### Migrating an existing install

Migration 6 creates the organization `org_default` ("Default") and gives every
existing row `org_id = 'org_default'`. Migration 8 gives every existing
default-organization schedule, chain and history row `environment_id =
'env_default'` (or that organization's first environment, if it already has
one). Rows of any other organization go to its first environment, or to `NULL`
if it has none: no environment lists or runs a `NULL` row, so they can't leak
into someone else's environment. No row is changed otherwise or removed.

On the first real-server start, `ensureDefaultEnvironment` copies
`MAINFRAME_HOST`, `MAINFRAME_PORT`, `MAINFRAME_USER` and `MAINFRAME_PASSWORD`
from `server/.env` into an environment named `default`, with the fixed ID
`env_default`, in that organization. It skips this if the default organization
already has an environment, or if `server/.env` has no mainframe or no
`SPOOLIFY_SECRET_KEY` (it logs a warning). After that, `server/.env`'s
mainframe settings are not read again: changing them needs the environment to
be registered again.

The migration runs when any server, script or test first imports `lib/db.js`.
`main` before this change ignores the new columns, so switching branches back
does not break an already-migrated `server/spoolify.db`.

## Who can do what

| Action | Who |
|---|---|
| `POST /api/orgs` | Platform admins |
| `POST /api/orgs/:id/environments` | Admins of that organization, and platform admins |
| `GET /api/orgs/:id`, `GET /api/orgs/:id/environments` | Members of that organization (any role), and platform admins |

A member is anyone with a row in `org_members` for that organization (see
[auth.md](auth.md)). A logged-in user asking for an organization they aren't in
gets `404`, not `403`, so organization IDs can't be probed. A member without
the role gets `403`. Make a platform admin, or add a user to an organization,
with `seed-user` (this also resets the password):

```sh
npm run seed-user -- <username> --platform-admin
npm run seed-user -- <username> --org <orgId> --role admin
```

`currentUser(req)` in `lib/auth.js` reads the user's row on every request, so
these changes apply without logging in again.

## Environment routing (SPOOL-40)

`server/lib/environment-scope.js` is middleware that both servers put on every
job, schedule, chain and history route and on `GET /api/stream`. It sets
`req.environment = { id, orgId }`, and the route then only reads and writes
that environment's rows (`environment_id = ?` in `db.js`) and, on the real
server, only talks to that environment's z/OSMF.

How the environment is picked:

1. `environmentId` from the JSON body, else the query string. It is removed
   from the body, so the routers' unknown-field checks don't see it. A
   non-string is `400`.
2. Given: it must exist and be visible to the caller, else `404`. Visible means
   a member of its organization (any role), a platform admin, or, with no
   login, an environment of the default organization.
3. Not given: the only environment of the caller's organization
   (`users.org_id`, or `org_default` with no login). Two or more is `400`; none
   is `409`. A real server whose default organization has no environment yet
   (no `SPOOLIFY_SECRET_KEY`) uses `env_default` anyway, so the old rows there
   stay readable; job routes then fail with `500` from `buildSession`.
4. For writes (`scope("operator")`), the caller must be logged in (`401`,
   checked first) and an operator in the environment's organization (`403`).

| Piece | Environment it uses |
| --- | --- |
| `POST /api/jobs`, `GET /api/jobs[/:id[/files…]]`, `DELETE /api/jobs/:id` | `req.environment`. `buildSession(environmentId)` in `lib/mainframe.js` builds the Zowe session from the environment row's URL and decrypted credentials. |
| Schedules | Stored on the row. `fire()` passes the row's `environment_id` and `org_id` to submit, so a schedule always fires where it was created, including after a restart. |
| Chains | Stored on the row. Every step is submitted, and its job looked up, in the chain's environment. |
| History | Rows carry the environment the job ran in. `recordStatus` only updates rows from the job's own environment, since two mainframes can reuse a JES ID. |
| `GET /api/stream` | One poller per environment (`createEnvironmentStreams` in `lib/job-stream.js`), created on first listener. A rejected login stops only that environment's stream. |

An `id` from another environment (job, schedule, chain or history entry) is
`404`, as if it didn't exist.

History retention (`HISTORY_MAX_ROWS`, `HISTORY_MAX_AGE_DAYS`) still counts
rows per server, across all environments, so a busy environment can push
another environment's older rows into the archive sooner. Nothing is deleted.

Each environment's status is informational: a job sent to an `unreachable` or
`auth_failed` environment is attempted, and fails with the mainframe's error.

**Gotcha:** if a real server ran migration 8 without `SPOOLIFY_SECRET_KEY` and
an admin then registers the default organization's first environment through
`POST /api/orgs/:id/environments` (instead of adding the key and restarting),
that environment gets a random ID, and the old rows stay in `env_default`,
which is then no longer listed. Add the key and restart instead, so the
environment is created as `env_default`.

## Credentials at rest

The mainframe user and password are encrypted with AES-256-GCM
(`encryptCredentials` in `server/lib/environments.js`). The key is
`SPOOLIFY_SECRET_KEY` in `server/.env`: 64 hex characters (32 bytes). Make one
with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

- The environment ID is bound in as associated data, so ciphertext copied to
  another row fails to decrypt.
- No API response includes `credentials`, the user or the password.
  `toApiEnvironment` builds the response from an explicit field list.
- Without the key, registering an environment returns `500` and nothing is
  saved. Background checks turn off with a warning, and the rest of the server
  works as before.
- Changing or losing the key makes existing credentials unreadable. Their next
  check marks them `auth_failed`. Register them again.

## Health checks

`probeZosmf` makes one authenticated `GET /zosmf/restjobs/jobs?max-jobs=1`
against the environment, with a 10-second timeout. It honors
`MAINFRAME_REJECT_UNAUTHORIZED` (Z Xplore uses a self-signed certificate).

| Result | `status` |
|---|---|
| 2xx | `healthy` |
| 401 or 403 | `auth_failed` |
| Anything else, a timeout, or a connection error | `unreachable` |
| Credentials can't be decrypted | `auth_failed` (logged) |

When checks run:

- **On registration.** `POST` checks the endpoint before saving, so the `201`
  response already shows the real status.
- **At server start.** Every environment is checked once, except one checked in
  the last minute. This includes environments whose checks had stopped.
- **Every `ENV_HEALTH_CHECK_MS`** (default 5 minutes), only for environments
  that are still eligible:
  - `healthy`: always.
  - `unreachable`: until 5 failures in a row (`MAX_FAILED_CHECKS`), then it
    stops and logs a warning. The status stays `unreachable` and
    `lastCheckedAt` shows the last attempt.
  - `auth_failed`: never. Retrying a bad password can get the mainframe user
    ID revoked. This matches the job stream, which also stops after a `401`.

A successful check resets the failure count. To check stopped environments
again, restart the server.

## Mock server

`mock-server.js` passes its own in-memory store to the same router
(`routes/org-routes.js`) and to the same environment scope, so validation,
routing and status codes match the real server. Each mock environment is a
separate simulated mainframe: its jobs, history, schedules and chains are only
seen there. The mock's writes need no login or role. Every mock login is a platform admin and an admin in `org_default`, which starts
with one environment, `env_default`. Mock environments are always `healthy`,
and their credentials are validated and then dropped. Organizations created on
the mock are lost on restart and never reach the real server.

## Tests

`server/test/cross-org.test.js` is the proof that organizations are isolated
(Gates T1 and T2, SPOOL-41). A new route that reads or changes an
organization's data needs a case there; run it alone with
`npm --prefix server test -- cross-org`.

`server/test/environment-routing.test.js` covers routing (SPOOL-40) against a
fake z/OSMF with one host per environment; see [testing.md](testing.md).

`server/test/orgs.test.js` covers the routes, the encryption, the migration
of a version-5 database with data in every table, `org_id` on new rows,
`ensureDefaultEnvironment`, the retry rules, and mock parity. It also runs
`probeZosmf` against two independent fake z/OSMF servers. These are local
HTTP servers, not real mainframes: testing against two real z/OSMF endpoints
(PRD §11) still needs a second mainframe account.
