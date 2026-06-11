#!/bin/sh
# Nightly pipeline for the Dokploy Server Job (cron `30 23 * * *`, Asia/Jerusalem).
#
# Chains the whitelisted ops in nativ-ops.sh with the VALIDATION GATE between the
# DB refresh and the OTP rebuild: if the freshly-imported feed is broken (e.g.
# stop_times collapses 12M -> 2M, or the calendar no longer covers tomorrow),
# `validate` exits non-zero, `set -e` stops the run HERE, the old OTP graph keeps
# serving, and the job shows red. This mirrors the retired Kestra
# `nightly-full-refresh` flow, one-to-one.
#
# Run by hand:  infra/dokploy/nightly.sh
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
OPS="$DIR/nativ-ops.sh"

"$OPS" backup        # pg_dump -> gzip -> verify >1MB -> prune dumps >14d
"$OPS" refresh-db    # GTFS download + import + sidecars + TLV merge (SKIP_OTP_REBUILD=1)
"$OPS" validate      # feed-sanity GATE -- non-zero ABORTS before the OTP rebuild
"$OPS" rebuild-otp   # OTP2 graph rebuild against the fresh feed + API warmup
"$OPS" health        # /health + a real /plan (exercises API -> OTP -> Postgres)

# Memory breadcrumb — per-container RSS in every run's log, so slow creep is visible BEFORE it OOMs.
echo "[nightly] container memory:"
docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}}' 2>/dev/null | grep -E 'nativ-|dokploy' || true

echo "[nightly] all stages green"
