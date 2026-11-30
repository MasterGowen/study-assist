#!/bin/sh
# ============================================================================
# scripts/backup.sh — бэкап (tech spec §8): pg_dump + копия тома /data/files.
# Использование: scripts/backup.sh [outdir]
# Результат: <outdir>/database.dump (custom-format) и <outdir>/files/...
# Восстановление — см. README «Бэкап/восстановление» (F4-2).
# ============================================================================
set -eu

OUT="${1:-./backups/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"

echo "backup: pg_dump -> $OUT/database.dump"
docker compose exec -T postgres pg_dump -U study -d study --format=custom -f /tmp/study-assist-backup.dump
docker compose cp "postgres:/tmp/study-assist-backup.dump" "$OUT/database.dump"
docker compose exec postgres rm -f /tmp/study-assist-backup.dump

if [ -d ./data/files ]; then
  echo "backup: files -> $OUT/files"
  cp -r ./data/files "$OUT/files"
else
  echo "backup: no ./data/files (пусто)"
fi

echo "backup: done -> $OUT"
