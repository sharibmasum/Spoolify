# Authentication

Spoolify uses username and password login in Phase 1. The web app calls
`GET /api/me` on startup and shows the login screen when there is no signed-in
user. The app session is separate from the real server's mainframe credentials.

## Users and passwords

There is no signup. To create a user or reset an existing user's password,
run this from the `server/` directory and enter the password at the prompt:

```sh
npm run seed-user -- <username>
```

Usernames are case-insensitive and stored in uppercase. They are 1–8
characters long and start with a letter, `@`, `#`, or `$`. The remaining
characters can also include digits. The seed command requires a password of
at least eight characters and stores its bcrypt hash in SQLite. The default
database is `server/spoolify.db`. Users survive a server restart.

## Sessions

`POST /api/login` checks the credentials and, on success, returns the
uppercase username and sets the HTTP-only `spoolify_session` cookie. Invalid
credentials return `401`. The cookie carries a session token. On the real
server, the token expires 24 hours after login and the session is stored in
memory, so restarting the server invalidates all sessions.

`GET /api/me` returns the username for a valid session or `401` without one.
`POST /api/logout` removes the session, clears the cookie, and returns `204`
even without an active session.

## Routes that require login, and which role

The real server returns `401` without a valid Spoolify session for these
routes, and `403` when the user's role is too low:

| Action | Route | Needs |
| --- | --- | --- |
| Submit or cancel a job | `POST /api/jobs`, `DELETE /api/jobs/:id` | operator |
| Create, pause, resume, or delete a schedule | `POST /api/schedules`, `PATCH /api/schedules/:id`, `DELETE /api/schedules/:id` | operator |
| Start or cancel a chain | `POST /api/chains`, `POST /api/chains/:id/cancel` | operator |
| Delete a history row | `DELETE /api/history/:id` | operator |
| Change a user's role | `PATCH /api/users/:username` | admin |
| Register an environment | `POST /api/orgs/:id/environments` | admin of that org |
| Create an organization | `POST /api/orgs` | platform admin |
| Create a notification target | `POST /api/notifications` | operator for `scope: "user"`, admin for `scope: "org"` |
| List notification targets | `GET /api/notifications` | operator |
| Read an organization or its environments | `GET /api/orgs/:id`, `GET /api/orgs/:id/environments` | member of that org |
| Get the signed-in user | `GET /api/me` | login |

"operator" means operator or admin, in the organization of the environment
the request acts in (SPOOL-40, see below). A platform admin passes every
organization route's role check, but not the job, schedule, chain and history
checks, which use their role like anyone else's. Notification target routes
(SPOOL-42) check the role in the user's active organization, and a platform
admin counts as an admin there.

Reading jobs, spool files, history, schedules, and chains, and connecting to
the job stream do not require a Spoolify session for the default
organization's environment. Any other organization's environment needs a login
and membership in that organization ([environments.md](environments.md)).
`DELETE /api/history/:id` needed no login before SPOOL-39.

## Roles (SPOOL-39, FR-19)

`viewer` reads. `operator` also submits and cancels jobs, manages schedules and
chains, and deletes history. `admin` also changes roles and registers
environments (and, later, notification targets). Every check is on the server;
hiding buttons in the web app (NB-04) is a convenience.

The dashboard uses the role from `GET /api/orgs` for the organization of the
selected environment. Viewers can browse jobs, spool output, history, chains,
and schedules. Operators and admins also see job submission and cancellation,
history re-run, chain creation and stopping, and schedule creation, pausing,
resuming, and deletion. Dataset browsing follows the same operator-or-admin
rule as the dataset API. A platform admin with no role in the selected
organization sees the read-only controls for scoped operations.

### How they are stored

- `org_members (username, org_id, role)` (SQLite migration 7): one row per
  user per organization they belong to, so one user can be an admin in one
  organization and a viewer in another.
- Job, schedule, chain and history routes check the role in the organization
  of the environment the request acts in (SPOOL-40,
  `server/lib/environment-scope.js`), and new rows get that environment's
  `org_id`. A user who is an operator in org A and a viewer in org B can submit
  to A's environments but not B's, whichever organization they act in.
- `users.org_id` is the organization the user acts in. It picks the
  environment when a request names none (only when that organization has
  exactly one), and it is the organization `PATCH /api/users` changes roles in.
  There is no API to switch it yet; use `seed-user --org`.
- Organization routes (`/api/orgs/:id/…`) check the role in the organization
  in the path instead.
- Migration 7 made every existing user an `operator` of their organization,
  which is what they could already do. New members also default to
  `operator`.
- A platform admin (`users.platform_admin`) can create organizations and pass
  every organization route's check, including organizations they don't belong
  to.

### Setting roles

With `seed-user` (this also resets the password). `--role` applies to the
organization the user ends up in; `--org` also makes them a member there:

```sh
npm run seed-user -- <username> --role admin
npm run seed-user -- <username> --org <orgId> --role viewer
npm run seed-user -- <username> --platform-admin
npm run seed-user -- <username> --no-platform-admin
```

Or, as an admin, with `PATCH /api/users/:username` and `{ "role": "viewer" }`.
It changes the role in the caller's own organization, never one in the request
(NFR-03). A user who isn't a member there gets `404`. Demoting the
organization's last admin gets `409`; a platform admin can fix a locked-out
organization with `seed-user`. Nothing removes a membership yet.

### Code

- `server/lib/auth.js`: `ROLES`, `hasRole(role, minRole)`, and
  `requireRole(minRole)` (role in the user's active organization; no route
  uses it since SPOOL-40; the notification routes check `hasRole` themselves
  because a platform admin counts as an admin there).
  `currentUser(req)` returns
  `{ username, orgId, platformAdmin, role, roles }` (`roles` maps each
  organization onto the user's role there), read from the database on every
  request, so a role change applies at once. Sessions still store only the
  username.
- `server/lib/environment-scope.js`: `createEnvironmentScope(...)("operator")`,
  the middleware both servers put on every job, schedule, chain and history
  write: it picks the environment and checks the role in its organization.
- `server/routes/org-routes.js`: `orgWithRole(req, minRole)` for routes under
  an organization.
- `server/routes/user-routes.js`: `PATCH /api/users/:username`, mounted by both
  servers.
- `server/lib/db.js`: `listMemberships`, `setMemberRole` (with the last-admin
  check), and `saveUser`'s `role` option.

`GET /api/me` returns `{ username, orgId, role }`, the PRD §9.3 shape. See
[environments.md](environments.md) for organizations.

## Mock server

The mock accepts any valid-format username and any non-empty password.
It needs no seeded user. It sets the same cookie name and keeps its mock
sessions in memory, with no 24-hour expiry. The web app still uses the login
screen, and `GET /api/me` still requires a mock session. All jobs, history,
schedules, and chains routes can be called directly without signing in, by any
role. The organization and user routes need a mock login. Every mock user is a
platform admin and joins `org_default` as an `admin` on first login.
`PATCH /api/users/:username` changes the role `GET /api/me` reports, with the
same errors as the real server, but the mock never returns `403`.

See [API contract](api.md#login) for request and response details.
