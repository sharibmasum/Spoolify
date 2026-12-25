# CI/CD integration

How a pipeline runs a mainframe job through Spoolify (PRD §5.5, FR-25).
[auth.md](auth.md#api-keys-spool-52-fr-25) explains how keys are stored and
checked, and [api.md](api.md#api-keys) has the routes.

## 1. Create a key

As an organization admin, logged in (keep the cookie from `POST /api/login`):

```sh
curl -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"name":"GitHub Actions","role":"operator"}' "$SPOOLIFY_URL/api/keys"
```

The response's `key` is shown once. Save it as a CI secret (for example
`SPOOLIFY_API_KEY`), never in the repository. `operator` is enough to submit
jobs; use one key per pipeline, so one can be revoked without breaking the rest.

## 2. Submit a job and wait for it

```sh
curl --fail-with-body -H "Authorization: Bearer $SPOOLIFY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --rawfile jcl job.jcl '{jcl: $jcl}')" "$SPOOLIFY_URL/api/jobs"
```

Then poll `GET /api/jobs/:id` until `status` is `OUTPUT`, and check
`returnCode`. Add `environmentId` when the organization has more than one
environment.

## 3. Or get a callback

Add `"callbackUrl": "https://…"` to the body, and Spoolify POSTs the final job
object there once when the job ends ([api.md](api.md#job-callback) has the
shape, retries and limits).

A CI runner has no public address, so the callback needs something that can
receive it and wake the pipeline: a small function of yours that calls GitHub's
`repository_dispatch`, or a Jenkins webhook trigger. Spoolify can't call
`repository_dispatch` directly, because that needs a login header and its own
body format. The receiving end should check that the call is real: put a random
token in the URL's query string and compare it, or read the job back with
`GET /api/jobs/:id` before acting on it.

If nothing can receive a callback, polling is enough.

## How callbacks work

- `server/lib/job-callbacks.js` checks the URL before the job is submitted, and
  sends the callback with the webhook retries from
  [notifications.md](notifications.md#retry-and-backoff-nfr-05).
- The URL is saved encrypted (`SPOOLIFY_SECRET_KEY`) on the job's history row
  (`job_history.callback_url`, migration 11). It is cleared once the callback is
  delivered or out of retries, which is what makes it once per job. At startup
  the server sends any that are still due.
- `server/lib/job-watcher.js` looks up unfinished jobs every `JOB_WATCH_MS`
  (default 5000, `0` turns it off), so a job's end is noticed with no browser
  open. This also sends `job.failed` notifications on time. It asks z/OSMF
  nothing while no submitted job is running. It gives up on a job after a day or
  when the mainframe no longer has it, and on an environment that rejects its
  login until the server restarts (repeating a bad password can lock the
  account). A job it gave up on sends its callback only if something else sees
  it end.
- The mock keeps callbacks in memory with its jobs, so a restart drops both.

**Not proven yet:** Gate T5 asks for a real GitHub Actions run against a
deployed server. The tests use a local receiver and a fake z/OSMF.

## If a key leaks

`DELETE /api/keys/:id` as an admin. It stops working on its next request.
`GET /api/keys` shows each key's `prefix` and `lastUsedAt`, to find the right one.
