#!/bin/bash
# Deploys one version of Spoolify on this machine: the real server and the web app, from
# the images CI pushed. Run it from a checkout with server/.env filled in (docs/deploy.md):
#   deploy/deploy.sh <tag>       a commit's full SHA on main, or latest
# To go back, run it again with the earlier tag. The data volume is kept.
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -eq 1 ] || { echo "Usage: deploy/deploy.sh <tag>" >&2; exit 2; }
[ -f server/.env ] || { echo "server/.env is missing. Copy server/.env.example and fill it in." >&2; exit 1; }
export SPOOLIFY_TAG=$1
compose() { docker compose -f docker-compose.yml -f docker-compose.real.yml "$@"; }

compose pull
# Fails if the server isn't healthy in time; the old containers are gone by then.
compose up -d --no-build --wait --wait-timeout 90
compose ps
