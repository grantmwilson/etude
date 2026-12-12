#!/usr/bin/env bash
# Check or restore a backup.
#   ./restore.sh --check backups/etude-XXXX.db.gz [backups/etude-media-XXXX.tar.gz]
#       Restore test: unpacks the backup to a scratch file, runs Etude's
#       integrity check and shows its counts. Live data is not touched.
#   ./restore.sh backups/etude-XXXX.db.gz [backups/etude-media-XXXX.tar.gz]
#       Replaces the live database (and media, if given). Etude is stopped
#       first, the current database is kept under data/backups/ by Etude, and
#       the current media folder is kept as data/media.before-restore-<time>.
# For a backup that is only in the off-server copy, fetch it first, e.g.
#   rclone copy "$BACKUP_REMOTE/etude-XXXX.db.gz" backups/
set -euo pipefail
cd "$(dirname "$0")"

if [ -d data ] && [ "$(id -u)" != "$(stat -c %u data)" ]; then
  echo "error: run this as the user that owns selfhost/data (usually ubuntu), without sudo" >&2
  exit 2
fi

check=false
if [ "${1:-}" = --check ]; then check=true; shift; fi
db_gz=${1:?usage: ./restore.sh [--check] backups/etude-XXXX.db.gz [backups/etude-media-XXXX.tar.gz]}
media=${2:-}
case $db_gz in backups/*.db.gz) ;; *) echo "error: give a file in backups/ ending in .db.gz" >&2; exit 2 ;; esac
[ -f "$db_gz" ] || { echo "error: no such file: $db_gz" >&2; exit 2; }
[ -z "$media" ] || [ -f "$media" ] || { echo "error: no such file: $media" >&2; exit 2; }

scratch="backups/restore-$(date -u +%Y%m%dT%H%M%SZ).db"
trap 'rm -f "$scratch" "$scratch-wal" "$scratch-shm"' EXIT
gunzip -c "$db_gz" > "$scratch"
in_box="/backups/$(basename "$scratch")"

if $check; then
  docker compose run --rm --no-deps -T etude etude db check --db "$in_box" >/dev/null
  echo "==> Integrity check passed"
  docker compose run --rm --no-deps -T etude etude db info --db "$in_box"
  if [ -n "$media" ]; then
    echo "==> Media archive holds $(tar -tzf "$media" | grep -vc '/$') files"
  fi
  exit 0
fi

read -r -p "Replace Etude's live data with $db_gz${media:+ and $media}? Type yes: " ok
[ "$ok" = yes ] || { echo "Nothing changed."; exit 1; }

docker compose stop etude
docker compose run --rm --no-deps -T etude etude db restore "$in_box" --yes
if [ -n "$media" ]; then
  [ -d data/media ] && mv data/media "data/media.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  tar -xzf "$media" -C data
fi
docker compose up -d
echo "==> Restored. Open Etude and check your decks."
