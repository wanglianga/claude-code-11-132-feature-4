#!/usr/bin/env bash
# Idempotent local bootstrap: schema is created by the API on startup.
set -euo pipefail
PG=${PG_BIN:-/opt/postgresql-18/bin}
URL=${DATABASE_URL:-postgresql://ccdev:ccdev@127.0.0.1:5432/ccdev}
"$PG/psql" "$URL" -v ON_ERROR_STOP=1 -c "SELECT 'postgres reachable' AS ok"
