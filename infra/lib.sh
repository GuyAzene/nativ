#!/usr/bin/env bash
# Shared helpers for every Nativ ops script. Source it, don't run it:
#
#   . "$(dirname "$0")/../lib.sh"      (path relative to the calling script)
#   log_init load-feed                 tag for every line (+ optional log file)
#   step "import national feed" psql_file sql/schema.sql
#   finish
#
# What it guarantees:
#   - every line is timestamped and tagged:  2026-12-02 20:31:05 [load-feed] ...
#   - every step prints START and then OK (with duration) or FAIL
#   - a failing step stops the script with a non-zero exit, prints the exit
#     code, says plainly when it looks like an out-of-memory kill (exit 137),
#     and shows the last lines of the step's output
#   - an unexpected error outside a step is reported with its line number
#   - warnings are collected and repeated in the final summary, so a
#     degraded run never looks like a clean one. A run made of several
#     scripts (the nightly) sets NATIV_RUN_WARNINGS to a file; every script
#     then also appends its warnings there, for the run's own summary.
#
# One rule for callers: never write a step as part of `if`, `||` or `&&`
# (`step ... || true`, `[ -f x ] && step ...`). Bash then turns errexit off
# inside the step, so a step that fails half-way reports OK. Put the step
# inside an `if` block instead.

set -Eeuo pipefail

LOG_TAG="nativ"
LOG_FILE=""
WARNINGS=()
SCRIPT_STARTED=$(date +%s)

# log_init <tag> [log-file]
log_init() {
  LOG_TAG="$1"
  LOG_FILE="${2:-}"
  if [ -n "$LOG_FILE" ]; then
    mkdir -p "$(dirname "$LOG_FILE")"
    : >>"$LOG_FILE"
  fi
  trap '_on_error $? $LINENO "$BASH_COMMAND"' ERR
  log "start (pid $$)"
}

_stamp() { date '+%Y-%m-%d %H:%M:%S'; }

log() {
  local line
  line="$(_stamp) [$LOG_TAG] $*"
  echo "$line"
  if [ -n "$LOG_FILE" ]; then echo "$line" >>"$LOG_FILE"; fi
}

warn() {
  WARNINGS+=("$*")
  if [ -n "${NATIV_RUN_WARNINGS:-}" ]; then echo "[$LOG_TAG] $*" >>"$NATIV_RUN_WARNINGS"; fi
  log "WARN  $*"
}

die() {
  log "FAIL  $*"
  exit 1
}

_on_error() {
  local code=$1 line=$2 cmd=$3
  trap - ERR
  log "FAIL  unexpected error (exit $code) at line $line: $cmd"
  exit "$code"
}

# Human explanation of a non-zero exit code.
explain_exit() {
  case "$1" in
    137) echo "exit 137: killed by SIGKILL, almost always out of memory (container limit or host OOM killer)" ;;
    143) echo "exit 143: terminated (SIGTERM)" ;;
    124) echo "exit 124: timed out" ;;
    *) echo "exit $1" ;;
  esac
}

# step <name> <command...>
# Runs the command, streams nothing to the terminal (output goes to a temp
# file and the log file), and reports START / OK / FAIL. On failure the
# script exits with the command's exit code.
step() {
  _run_step required "$@"
}

# optional_step <name> <command...>
# Same as step, but a failure is recorded as a warning and the script goes on.
# Use only for things the product works without (say so in the name).
optional_step() {
  _run_step optional "$@"
}

_run_step() {
  local kind=$1 name=$2
  shift 2
  local out started code=0
  out=$(mktemp)
  started=$(date +%s)
  log "START $name"
  # Run in a subshell with errexit on, so a step that is a function stops at
  # its first failing command. (Writing `("$@") || code=$?` would be wrong:
  # bash ignores set -e for everything on the left of ||, and a half-failed
  # step would report OK.) Our own errexit and ERR trap are off meanwhile, so
  # we live to report the result.
  trap - ERR
  set +e
  (set -e; "$@") >"$out" 2>&1
  code=$?
  set -e
  trap '_on_error $? $LINENO "$BASH_COMMAND"' ERR
  if [ -n "$LOG_FILE" ]; then sed "s/^/    | /" "$out" >>"$LOG_FILE"; fi
  local took=$(($(date +%s) - started))
  if [ "$code" -eq 0 ]; then
    log "OK    $name (${took}s)"
    # A step can succeed and still have something to say (a SQL file raising
    # WARNING, e.g. the feed loader reporting a column the feed added). Those
    # become script warnings so they reach the summary instead of the log only.
    local w
    while IFS= read -r w; do
      warn "$name: ${w#*WARNING:  }"
    done < <(grep -E 'WARNING:' "$out" || true)
    rm -f "$out"
    return 0
  fi
  local why
  why=$(explain_exit "$code")
  if grep -q "OutOfMemoryError" "$out"; then why="$why; the JVM ran out of heap (OutOfMemoryError)"; fi
  log "FAIL  $name after ${took}s ($why). Last output:"
  tail -n 25 "$out" | sed "s/^/    | /"
  rm -f "$out"
  if [ "$kind" = "optional" ]; then
    WARNINGS+=("$name failed ($why)")
    if [ -n "${NATIV_RUN_WARNINGS:-}" ]; then echo "[$LOG_TAG] $name failed ($why)" >>"$NATIV_RUN_WARNINGS"; fi
    return 0
  fi
  exit "$code"
}

# finish: print the summary line and exit 0. Warnings are listed again so they
# are the last thing a reader sees.
finish() {
  local took=$(($(date +%s) - SCRIPT_STARTED))
  if [ "${#WARNINGS[@]}" -eq 0 ]; then
    log "DONE  in ${took}s, no warnings"
  else
    log "DONE  in ${took}s with ${#WARNINGS[@]} warning(s):"
    local w
    for w in "${WARNINGS[@]}"; do log "      - $w"; done
  fi
}

# require_cmd <cmd...>: fail early and clearly when a tool is missing.
require_cmd() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || die "required command not found: $c"
  done
}

# file_size <path>: bytes, on both GNU and BSD stat.
file_size() { stat -c%s "$1" 2>/dev/null || stat -f%z "$1"; }

# Postgres access. Everything goes through the running container, so the host
# needs no psql. PG_CONTAINER lets a second stack (tests) use another name.
PG_CONTAINER="${PG_CONTAINER:-nativ-pg}"
PG_USER="${PG_USER:-nativ}"
PG_DB="${PG_DB:-nativ}"

# psql_file <file.sql>: run a SQL file, stop at the first error.
# Only WARNINGs and errors are shown (not "table does not exist, skipping"
# chatter); SQL files report results with SELECT or RAISE INFO.
psql_file() {
  docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$PG_CONTAINER" \
    psql -X -q -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -f - <"$1"
}

# psql_cmd <sql>: run one statement, stop on error.
psql_cmd() {
  docker exec -i "$PG_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -c "$1"
}

# psql_value <sql>: print a single value (no headers, no padding).
psql_value() {
  docker exec -i "$PG_CONTAINER" psql -X -tA -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -c "$1"
}
