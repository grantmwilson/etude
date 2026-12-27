#!/usr/bin/env bash
# Weekly: update to the newest release that passed the patch check, and report
# to healthchecks.io. A newer release waiting 2 days or more for a pass makes
# update.sh exit 3, which is reported as a failure with its message.
# Run by cron (setup.sh installs it).
set -uo pipefail
cd "$(dirname "$0")" || exit 1
set -a; . ./.env; set +a

ping() { # ping SUFFIX [BODY]
  [ -n "${HC_UPDATE_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 --data-raw "${2:-}" "$HC_UPDATE_URL$1" >/dev/null || true
}

ping /start
log=$(./update.sh 2>&1)
status=$?
echo "$(date -u +%FT%TZ) $log"
# healthchecks.io keeps the last 10 kB of the body, enough for the versions and any error.
if [ $status -eq 0 ]; then ping "" "$log"; else ping /fail "$log"; exit 1; fi
