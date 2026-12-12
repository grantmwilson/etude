#!/usr/bin/env bash
# Back up Etude's database and media into selfhost/backups/.
#   ./backup.sh
# The database copy uses Etude's own online backup (safe while it runs) and is
# checked with `etude db check` before it is kept. Media is archived as is.
# API keys in data/.env are deliberately left out of every backup.
# nightly-backup.sh calls this and copies the files off the server; update.sh
# calls it before every update.
set -euo pipefail
cd "$(dirname "$0")"

stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p backups data/media
db="backups/etude-$stamp.db"
media="backups/etude-media-$stamp.tar.gz"
trap 'rm -f "$db" "$db-wal" "$db-shm" "$media.tmp"' ERR

docker compose exec -T etude etude db backup "/backups/etude-$stamp.db" >/dev/null
# Exits non-zero when the copy is damaged, so a bad backup never looks good.
docker compose exec -T etude etude db check --db "/backups/etude-$stamp.db" >/dev/null
rm -f "$db-wal" "$db-shm"
gzip -9 "$db"

tar -czf "$media.tmp" -C data media
mv "$media.tmp" "$media"

# Two weeks stay on the server; the off-server copy keeps its own history.
find backups -maxdepth 1 -name 'etude-*' -mtime +14 -delete
echo "backup written: $db.gz and $media"
