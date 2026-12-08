#!/usr/bin/env bash
# Build the clean layer (db/clean.sql) from the raw tables, then check it
# (db/check-clean.sql).
#
#   db/build-clean.sh
#
# Run it after db/load-raw.sh. If the build fails, the previous clean layer
# stays as it was.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
psql() { docker exec -i nativ-db psql -U nativ -d nativ -v ON_ERROR_STOP=1 -q "$@"; }

start=$SECONDS
psql < "$HERE/clean.sql"
echo "clean layer built in $((SECONDS - start)) s"
psql < "$HERE/check-clean.sql"
