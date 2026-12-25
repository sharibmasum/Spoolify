#!/bin/bash
# Checks a running mock setup through the web container, as a browser would use it:
# the page, a login, the live stream, and a job that runs to the end.
#   deploy/smoke.sh [url]        default http://localhost:8080
set -euo pipefail
url=${1:-http://localhost:8080}
cookies=$(mktemp)
trap 'rm -f "$cookies"' EXIT
json() { curl -fsS -b "$cookies" -c "$cookies" -H "Content-Type: application/json" "$@"; }

curl -fsS "$url" | grep -q "<title>" && echo "ok: the web app is served"
json -d '{"username":"SMOKE","password":"mock-only"}' "$url/api/login" > /dev/null
json "$url/api/me" | grep -q SMOKE && echo "ok: login"

id=$(json -d '{"jcl":"//SMOKE JOB"}' "$url/api/jobs" | sed -E 's/.*"id":"([^"]+)".*/\1/')
# The job's own events prove nginx passes the stream on as it happens.
events=$(curl -sN --max-time 12 -b "$cookies" "$url/api/stream" || true)
grep -q "\"$id\".*\"OUTPUT\"" <<< "$events" && echo "ok: $id finished, seen on the live stream"
json "$url/api/history?name=SMOKE" | grep -q '"returnCode":"CC 0000"' && echo "ok: it is in the history"
