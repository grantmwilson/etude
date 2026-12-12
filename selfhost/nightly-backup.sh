#!/usr/bin/env bash
# Nightly: back up, copy the backups off the server with rclone, and report to
# healthchecks.io. Run by cron (setup.sh installs it).
set -uo pipefail
cd "$(dirname "$0")" || exit 1
set -a; . ./.env; set +a

ping() { # ping SUFFIX [BODY]
  [ -n "${HC_BACKUP_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 --data-raw "${2:-}" "$HC_BACKUP_URL$1" >/dev/null || true
}

ping /start
log=$(
  {
    ./backup.sh &&
      if [ -n "${BACKUP_REMOTE:-}" ]; then
        rclone copy backups "$BACKUP_REMOTE" --include 'etude-*' --max-age 48h &&
          echo "copied to $BACKUP_REMOTE"
      else
        echo "BACKUP_REMOTE not set: backups stay on this server only"
      fi
  } 2>&1
)
status=$?
echo "$(date -u +%FT%TZ) $log"
if [ $status -eq 0 ]; then ping "" "$log"; else ping /fail "$log"; exit 1; fi
