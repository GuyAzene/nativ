#!/bin/sh
# Whitelisted host-ops surface for the Nativ stack.
#
# Invoked by Dokploy Server Jobs (host-level cron — see infra/dokploy/nightly.sh)
# and runnable by hand:  infra/dokploy/nativ-ops.sh <op>  (reads $1, or
# $SSH_ORIGINAL_COMMAND when forced via a restricted SSH key). This is the single
# host-side definition of refresh-db / rebuild-otp / api-deploy / backup /
# validate / health. (Previously under infra/kestra/; Kestra was retired in favour
# of Dokploy, which runs the same ops.)
set -eu

# Repo root: NATIV_REPO_PATH if set, else derived from this script's own location
# (infra/dokploy/nativ-ops.sh -> ../.. = repo root), so it's not tied to any path.
REPO="${NATIV_REPO_PATH:-$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)}"
cd "$REPO"
op="${SSH_ORIGINAL_COMMAND:-${1:-}}"
log() { echo "[nativ-ops $(date '+%H:%M:%S')] $*"; }

case "$op" in
  refresh-db)
    log "GTFS DB refresh (no OTP rebuild)"
    exec env SKIP_OTP_REBUILD=1 make db-refresh
    ;;
  rebuild-otp)
    log "OTP2 graph rebuild (Dokploy: build fresh graph -> sync into the volume -> restart serve)"
    exec sh "$REPO/infra/dokploy/rebuild-otp.sh"
    ;;
  api-deploy)
    log "API rebuild + restart + warmup"
    exec make api-deploy
    ;;
  backup)
    log "pg_dump backup"
    # Outside the repo (the old $REPO/backups got created root-owned by the retired
    # OS cron). Override with BACKUP_DIR; default to the running user's home.
    BK="${BACKUP_DIR:-$HOME/nativ-backups}"
    mkdir -p "$BK"
    OUT="$BK/nativ_$(date +%Y%m%d_%H%M%S).sql.gz"
    docker exec nativ-pg pg_dump -U nativ nativ | gzip > "$OUT"
    SZ=$(stat -c%s "$OUT")
    log "wrote $OUT ($SZ bytes)"
    [ "$SZ" -gt 1000000 ] || { log "ERROR backup <1MB — dump failed"; exit 1; }
    find "$BK" -name 'nativ_*.sql.gz' -mtime +14 -delete
    ;;
  validate)
    log "feed validation gate"
    q() { docker exec nativ-pg psql -U nativ -d nativ -tAc "$1"; }
    S=$(q "SELECT count(*) FROM stops");       R=$(q "SELECT count(*) FROM routes")
    T=$(q "SELECT count(*) FROM trips");        ST=$(q "SELECT count(*) FROM stop_times")
    TM=$(q "SELECT count(*) FROM calendar WHERE (CURRENT_DATE + 1) BETWEEN start_date AND end_date")
    log "stops=$S routes=$R trips=$T stop_times=$ST tomorrow_services=$TM"
    # Absolute floors catch a catastrophic feed (2M-stop_times disaster < 5M -> abort);
    # tomorrow-service check catches an expired calendar window.
    if [ "$S" -gt 10000 ] && [ "$R" -gt 1000 ] && [ "$T" -gt 50000 ] \
       && [ "$ST" -gt 5000000 ] && [ "$TM" -gt 0 ]; then
      log "feed validated — safe to rebuild OTP"
    else
      log "VALIDATION FAILED — aborting before OTP rebuild"; exit 1
    fi
    ;;
  health)
    log "stack health"
    # Under Dokploy the API has no host port (Traefik routes it), and host :3000 is
    # the Dokploy panel. So probe THROUGH Traefik with the public Host header.
    # TRAEFIK_HOST: "localhost" when run on the host (cron), "dokploy-traefik" when
    # run from the ops container (which joins dokploy-network).
    H="Host: ${PUBLIC_API_HOST:-nativ.azene.co}"
    TR="${TRAEFIK_HOST:-localhost}"
    curl -fsS -H "$H" "http://$TR:80/health" >/dev/null || { log "api /health FAILED"; exit 1; }
    log "api: ok"
    # A real /plan exercises the whole chain (API -> OTP -> Postgres), so a 200
    # here is the OTP + DB liveness signal too.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -H "$H" \
      -X POST "http://$TR:80/plan" -H 'content-type: application/json' \
      -d '{"from":{"lat":32.0853,"lon":34.7818},"to":{"lat":31.78,"lon":35.21}}')
    log "plan (exercises OTP+DB): http $code"; [ "$code" = "200" ] || { log "plan FAILED"; exit 1; }
    log "ALL HEALTHY"
    ;;
  *)
    echo "nativ-ops: refused op '$op' (not whitelisted)" >&2
    exit 2
    ;;
esac
