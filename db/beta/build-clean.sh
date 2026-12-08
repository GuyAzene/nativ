#!/usr/bin/env bash
# BETA. Build the clean layer of the future feed (db/beta/clean.sql) from the raw tables, then check it
# (db/beta/check-clean.sql), in the database nativ_beta.
#
#   db/beta/build-clean.sh
#
# Run it after db/beta/load-raw.sh. If the build fails, the previous clean layer
# stays as it was.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
psql() { docker exec -i nativ-db psql -U nativ -d nativ_beta -v ON_ERROR_STOP=1 -q "$@"; }

start=$SECONDS
psql < "$HERE/clean.sql"
echo "clean layer built in $((SECONDS - start)) s"
psql < "$HERE/check-clean.sql"
