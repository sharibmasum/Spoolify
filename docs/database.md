# Database (SPOOL-57, FR-28)

Spoolify keeps its data in one database: users, organizations, environments, jobs,
schedules, chains, notification targets and API keys.

| `DATABASE_URL` | Database | For |
|---|---|---|
| not set | SQLite, the file at `SPOOLIFY_DB` (default `server/spoolify.db`) | Development, the mock, an install with one organization. Needs no setup |
| `postgres://user:password@host:5432/name` | Postgres | An install that several organizations share (PRD §3) |

Both run the same queries and behave the same, and the whole server test suite runs on
both ([testing.md](testing.md)). The API does not change.

**Run only one real server per database**, on either one. Each server fires every
schedule it finds, so two would submit every scheduled job twice.

## The code

| File | What it does |
|---|---|
| `server/lib/database.js` | Opens either database as the same small object: `all`, `get`, `run`, `transaction`, `close` |
| `server/lib/migrations.js` | The tables, once for each database |
| `server/lib/db.js` | Every query the servers run, as named functions |

- **Every query is async.** Forgetting an `await` gives a promise, which is always truthy.
- **Write SQL that works on both.** Use `IS DISTINCT FROM`, `RETURNING` and `@name` or
  `?` placeholders; avoid functions only one of them has. A value that was forgotten
  (`undefined`) throws.
- **Inside `transaction(fn)`, use only the `tx` it passes.** On SQLite, a query on `db`
  waits for the transaction to end, so it would wait forever.
- **On Postgres, other requests run between two queries.** Check and change in one
  statement, or lock the row first, as `setMemberRole` does for the last admin.
- **A table change is one new entry in both lists** in `migrations.js`. Never edit an
  entry that has shipped. A test compares the tables of the two.
- Postgres text can't hold a NUL character, so one in a job's JCL is saved as `U+FFFD`.

## Organizations are kept apart in the queries

Every function in `db.js` that reads or changes jobs, schedules or chains takes a scope,
`{ environmentId, orgId }`, and its SQL has both in the `WHERE`. In a route it is
`scopeOf(req)` (`lib/environment-scope.js`), which comes from the login, never from the
request's own `orgId`. **Without a scope the function throws**, so a caller that forgets
the organization gets an error, not another organization's rows.

A few functions look across organizations, for the server's own background work. No route
may use them: `listEnabledSchedules`, `listRunningChains`, `listUnfinishedJobs`,
`recordStatus`, `listDueCallbacks`, `clearCallback`, `listAllEnvironments`.

`test/database.test.js` checks each function, and `test/cross-org.test.js` checks the
same through the API.

## Move from SQLite to Postgres

An install that stays on SQLite has nothing to do.

1. Create an empty Postgres database (version 16 is what we test on).
2. Stop the server. Jobs it records after the copy starts are not copied.
3. Set `DATABASE_URL` in `server/.env`. Keep `SPOOLIFY_SECRET_KEY` as it is: stored
   mainframe logins can't be read without it.
4. Copy the data, from `server/`:

   ```bash
   npm run migrate:postgres
   ```

   Add `-- <path>` if the file is not at `SPOOLIFY_DB` or `server/spoolify.db`.
5. Start the server, and keep the SQLite file as a backup.

The script only reads the SQLite file, which can be from any earlier version. It copies
every table in one transaction, reads the rows back, compares each one, and prints the
counts. If anything differs or fails, Postgres is left as it was. It refuses a database
that already has data. IDs stay the same.

**To go back**, remove `DATABASE_URL` and restart. The SQLite file is as it was when you
moved; nothing recorded since then is in it.

In containers, run step 4 in the server's container, where the file is on the `data`
volume, with the version you are deploying. `DATABASE_URL` must name a host the container can reach, not `localhost`:

```bash
docker compose stop server
SPOOLIFY_TAG=<sha> docker compose -f docker-compose.yml -f docker-compose.real.yml run --rm server npm run migrate:postgres
```

Then deploy as usual ([deploy.md](deploy.md)).

## A Postgres to develop against

```bash
docker run --rm -d --name spoolify-pg -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=dev postgres:16
```

Its URL is `postgres://postgres:dev@127.0.0.1:5432/postgres`.
