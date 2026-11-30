#!/bin/sh
# ============================================================================
# scripts/backup.sh — бэкап (tech spec §8): pg_dump + копия тома файлов.
# Использование: scripts/backup.sh [outdir]
#   FILE_DIR — каталог файлов (default ./data/files); COMPOSE_PROJECT_NAME —
#   проект (default study-assist) — см. scripts/check-restore.sh.
# Результат: <outdir>/database.dump (custom-format) и <outdir>/files/...
# Восстановление — scripts/restore.sh (F4-2).
# ============================================================================
set -eu

OUT="${1:-./backups/$(date +%Y%m%d-%H%M%S)}"
FILES="${FILE_DIR:-./data/files}"
mkdir -p "$OUT"

echo "backup: pg_dump -> $OUT/database.dump"
docker compose exec -T postgres pg_dump -U study -d study --format=custom -f /tmp/study-assist-backup.dump
docker compose cp "postgres:/tmp/study-assist-backup.dump" "$OUT/database.dump"
docker compose exec postgres rm -f /tmp/study-assist-backup.dump

if [ -d "$FILES" ]; then
  echo "backup: files -> $OUT/files"
  cp -r "$FILES" "$OUT/files"
else
  echo "backup: no $FILES (пусто)"
fi

echo "backup: done -> $OUT"
