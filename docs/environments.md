# Organizations and environments

FR-17 and FR-18 (PRD §6, §9.1, §9.2), built in SPOOL-38 (CC-04). An
**organization** is a team sharing a deployment. An **environment** is one
z/OSMF endpoint that an organization uses, with its own mainframe login.
API details are in [api.md](api.md) §§23–26.

## What this does and doesn't do yet

- Organizations and environments can be created, read and listed, and every
  environment is health-checked.
- Every user, schedule, chain and job-history row has an `org_id`.
- **Not yet:** jobs, schedules and chains still run against the one mainframe
  in `server/.env`, and list routes are not filtered by organization. That is
  environment routing (CC-06, SPOOL-40) and the isolation tests (CC-07).
  Per-org roles (SPOOL-39) are in [auth.md](auth.md).

## Data model

SQLite migration 6 in `server/lib/db.js`:

| Table / column | Notes |
|---|---|
| `organizations (id, name, created_at)` | IDs look like `org_8f2c1a0b`. Nothing deletes an organization. |
| `environments (id, org_id, name, zosmf_base_url, credentials, status, last_checked_at, failed_checks, created_at)` | `name` is unique per organization. `credentials` is ciphertext (below). `failed_checks` counts failed health checks in a row. |
| `users.org_id`, `users.platform_admin` | Each user belongs to exactly one organization. |
| `schedules.org_id`, `chains.org_id`, `job_history.org_id` | Set on insert from the owner's `users.org_id` (`OWNER_ORG` in `db.js`). An owner with no user row (every mock-server row) gets the default organization. |

`orgId` is never read from a request body or query. The router rejects an
`orgId` field with `400`, and row inserts look it up from the owner.

### Migrating an existing install

Migration 6 creates the organization `org_default` ("Default") and gives every
existing row `org_id = 'org_default'`. No row is changed otherwise or removed.
On the first real-server start after that, `ensureDefaultEnvironment` copies
`MAINFRAME_HOST`, `MAINFRAME_PORT`, `MAINFRAME_USER` and `MAINFRAME_PASSWORD`
from `server/.env` into an environment named `default` in that organization.
It skips this if the default organization already has an environment, or if
`server/.env` has no mainframe or no `SPOOLIFY_SECRET_KEY` (it logs a warning).
The job routes keep reading `server/.env` until CC-06.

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
(`routes/org-routes.js`), so validation and status codes match the real
server. Every mock login is a platform admin and an admin in `org_default`, which starts
with one environment, `env_default`. Mock environments are always `healthy`,
and their credentials are validated and then dropped. Organizations created on
the mock are lost on restart and never reach the real server.

## Tests

`server/test/orgs.test.js` covers the routes, the encryption, the migration
of a version-5 database with data in every table, `org_id` on new rows,
`ensureDefaultEnvironment`, the retry rules, and mock parity. It also runs
`probeZosmf` against two independent fake z/OSMF servers. These are local
HTTP servers, not real mainframes: testing against two real z/OSMF endpoints
(PRD §11) still needs a second mainframe account.
