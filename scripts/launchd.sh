#!/usr/bin/env bash
# Run the nightly refresh on this Mac, using launchd (macOS's own scheduler).
# One job:
#
#   nativ.refresh  runs scripts/refresh.sh every night at 04:00 on the Mac's clock.
#                  MoT publishes the feed around 19:40. If the Mac is asleep
#                  at 04:00, the job runs when it wakes.
#
# The database and MOTIS keep themselves running in Docker (compose.yml);
# this only schedules the refresh. OrbStack has to start at login.
#
#   scripts/launchd.sh install   write the job to ~/Library/LaunchAgents, load it
#   scripts/launchd.sh remove    unload the job and delete it
#   scripts/launchd.sh status    show whether it is loaded
#
# Log: data/logs/refresh.log.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
JOB=nativ.refresh
PLIST="$HOME/Library/LaunchAgents/$JOB.plist"
DOMAIN="gui/$(id -u)"
# launchd starts jobs with a bare PATH; docker (OrbStack) is in /usr/local/bin.
PATH_FOR_JOB="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

case "${1:-status}" in
  install)
    mkdir -p "$(dirname "$PLIST")" "$REPO/data/logs"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$JOB</string>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH_FOR_JOB</string></dict>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$REPO/scripts/refresh.sh</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>$REPO/data/logs/refresh.log</string>
  <key>StandardErrorPath</key><string>$REPO/data/logs/refresh.log</string>
</dict></plist>
EOF
    plutil -lint -s "$PLIST"
    launchctl bootout "$DOMAIN/$JOB" 2> /dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "installed $JOB"
    ;;
  remove)
    launchctl bootout "$DOMAIN/$JOB" 2> /dev/null || true
    rm -f "$PLIST"
    echo "removed $JOB"
    ;;
  status)
    if launchctl print "$DOMAIN/$JOB" > /dev/null 2>&1; then
      echo "$JOB: loaded ($(launchctl print "$DOMAIN/$JOB" | awk -F'= ' '/^\tstate/ {print $2; exit}'))"
    else
      echo "$JOB: not installed"
    fi
    ;;
  *)
    echo "usage: scripts/launchd.sh install | remove | status" >&2
    exit 1 ;;
esac
