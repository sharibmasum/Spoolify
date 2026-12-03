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

## Routes that require login

The real server returns `401` without a valid Spoolify session for these routes:

| Action | Route |
| --- | --- |
| Submit or cancel a job | `POST /api/jobs`, `DELETE /api/jobs/:id` |
| Create, pause, resume, or delete a schedule | `POST /api/schedules`, `PATCH /api/schedules/:id`, `DELETE /api/schedules/:id` |
| Start or cancel a chain | `POST /api/chains`, `POST /api/chains/:id/cancel` |
| Get the signed-in user | `GET /api/me` |
| Organizations and environments | `POST`/`GET /api/orgs…` (all four routes, also on the mock) |

Reading jobs, spool files, history, schedules, and chains, and connecting to
the job stream do not require a Spoolify session. Deleting a history row also
works without one.

## Organizations and platform admins

Each user belongs to one organization (`users.org_id`). Existing users were
moved into `org_default`. A user can also be a platform admin
(`users.platform_admin`). Until per-org roles arrive (CC-05), only platform
admins can create organizations and register environments. Set both with
`seed-user`, which also resets the password:

```sh
npm run seed-user -- <username> --platform-admin
npm run seed-user -- <username> --no-platform-admin
npm run seed-user -- <username> --org <orgId>
```

`currentUser(req)` in `server/lib/auth.js` returns `{ username, orgId,
platformAdmin }`, read from the database on every request. Sessions still store
only the username. See [environments.md](environments.md).

## Mock server

The mock accepts any valid-format username and any non-empty password.
It needs no seeded user. It sets the same cookie name and keeps its mock
sessions in memory, with no 24-hour expiry. The web app still uses the login
screen, and `GET /api/me` still requires a mock session. All jobs, history,
schedules, and chains routes can be called directly without signing in. The
organization routes need a mock login, and every mock login is a platform admin
in `org_default`.

See [API contract](api.md#login) for request and response details.