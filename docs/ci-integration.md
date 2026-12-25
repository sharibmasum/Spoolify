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

## If a key leaks

`DELETE /api/keys/:id` as an admin. It stops working on its next request.
`GET /api/keys` shows each key's `prefix` and `lastUsedAt`, to find the right one.
