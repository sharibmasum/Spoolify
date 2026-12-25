# Containers and deployment (SPOOL-56, FR-27)

Two images, both built from the repo root:

| Image | From | What it runs |
|---|---|---|
| `ghcr.io/sharibmasum/spoolify-server` | `server/Dockerfile` | `node index.js`, or the mock with `node mock-server.js`. Port 4000, not published: only the web container talks to it |
| `ghcr.io/sharibmasum/spoolify-web` | `web/Dockerfile` | nginx, serving the built web app and passing `/api` to the server (`web/nginx.conf.template`) |

- **No settings are in the images.** `.dockerignore` leaves out every `.env` file and
  database, and the server reads its settings from the environment.
- **Data** is one SQLite file on the `data` volume, at `/data/spoolify.db`, or a Postgres
  database if `server/.env` sets `DATABASE_URL` ([database.md](database.md)). Run only
  one server container per database.
- The server runs as the image's `node` user, not as root.

## Run it locally

The mock, with no settings:

```bash
docker compose up --build
```

The real server, with your `server/.env` ([setup.md](setup.md)):

```bash
docker compose -f docker-compose.yml -f docker-compose.real.yml up --build
```

Then open http://localhost:8080. For the real server, create a login first:

```bash
docker compose exec server npm run seed-user -- yourname --role admin
```

Check a running mock setup (page, login, live stream, a job to the end) with
`deploy/smoke.sh`.

Here Docker reads `server/.env`, not dotenv, and uses each value exactly as written
(`format: raw`, which needs Docker Compose 2.30 or newer). So don't put quotes around a
value or a comment after it.

| Variable for `docker compose` | Default | |
|---|---|---|
| `SPOOLIFY_LISTEN` | `127.0.0.1:8080` | Where the web app listens |
| `SPOOLIFY_TAG` | `latest` | Which version of the images |
| `SPOOLIFY_IMAGES` | `ghcr.io/sharibmasum/spoolify` | Where the images are |

## CI

`.github/workflows/images.yml` builds both images on every pull request, starts them,
and runs `deploy/smoke.sh`. On `main` it then pushes the same images, tagged with the
commit's full SHA and `latest`.

GitHub makes a new package private. To pull from another machine, run `docker login
ghcr.io` there with a token that can read packages, or make the packages public in
their settings on GitHub.

## Deploy to a server

The target is one Linux machine with Docker and its compose plugin.

1. Clone the repo there and fill in `server/.env`. Keep `SPOOLIFY_SECRET_KEY` safe:
   stored credentials can't be read without it.
2. Deploy a commit from `main`, by its full SHA:

   ```bash
   deploy/deploy.sh <sha>
   ```

   It pulls the images first, so an unknown version changes nothing. Then it replaces
   the containers and waits until the server is healthy.
3. First time only: create the first admin with `seed-user`, as above.
4. Put HTTPS in front. The web container speaks plain HTTP and so listens only on
   `127.0.0.1:8080`. Point a reverse proxy with a certificate (Caddy, nginx) at it,
   with buffering off for `/api/stream`.

**To go back**, deploy the earlier SHA. Database migrations are not undone, so back up
the volume before a deploy that adds one (on Postgres, use `pg_dump` instead):

```bash
docker compose stop server
docker compose cp server:/data ./spoolify-backup
deploy/deploy.sh <sha>
```

A deploy has a few seconds of downtime, logs everyone out (sessions are in memory), and
marks chains that were running as failed ([chains.md](chains.md)).
