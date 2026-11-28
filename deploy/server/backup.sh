#!/usr/bin/env bash
# Nightly Postgres dump, kept for 14 days. Run from cron, e.g.:
#   15 3 * * * /opt/agenthub/deploy/server/backup.sh >> /var/log/agenthub-backup.log 2>&1
# Copy the dumps off the server too (Hetzner Storage Box, S3, your Mac): a dump on the same disk
# doesn't survive losing the disk.
set -euo pipefail
cd "$(dirname "$0")"
dir="${BACKUP_DIR:-/var/backups/agenthub}"
keep_days="${BACKUP_KEEP_DAYS:-14}"
mkdir -p "$dir"
file="$dir/agenthub-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
docker compose exec -T db pg_dump -U agenthub --clean --if-exists agenthub | gzip > "$file.tmp"
mv "$file.tmp" "$file"
find "$dir" -name 'agenthub-*.sql.gz' -mtime +"$keep_days" -delete
echo "$(date -u +%FT%TZ) wrote $file ($(du -h "$file" | cut -f1))"
