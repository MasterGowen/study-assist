#!/bin/sh
# ============================================================================
# scripts/restore.sh — восстановление из бэкапа (F4-2, tech spec §8).
#
# Использование: scripts/restore.sh [--no-app] <backup-dir>
#   <backup-dir> — каталог из scripts/backup.sh: database.dump + files/
#   --no-app     — не останавливать/поднимать app (управляет вызывающий;
#                  используется scripts/check-restore.sh)
#
# По умолчанию команда останавливает контейнер app (иначе pg_restore --clean
# столкнётся с активными соединениями), восстанавливает БД и файлы,
# поднимает app. COMPOSE_PROJECT_NAME — проект (default study-assist);
# FILE_DIR — каталог файлов (default ./data/files).
# ============================================================================
set -eu

NO_APP=0
if [ "${1:-}" = "--no-app" ]; then NO_APP=1; shift; fi

BACKUP="${1:?usage: scripts/restore.sh [--no-app] <backup-dir>}"
[ -f "$BACKUP/database.dump" ] || { echo "restore: no $BACKUP/database.dump"; exit 1; }
FILES="${FILE_DIR:-./data/files}"

if [ "$NO_APP" -eq 0 ]; then
  echo "restore: stop app"
  docker compose stop app 2>/dev/null || true
fi

echo "restore: pg_restore from $BACKUP/database.dump"
docker compose cp "$BACKUP/database.dump" "postgres:/tmp/study-assist-restore.dump"
docker compose exec postgres pg_restore -U study -d study --clean --if-exists --no-owner \
  /tmp/study-assist-restore.dump
docker compose exec postgres rm -f /tmp/study-assist-restore.dump

if [ -d "$BACKUP/files" ]; then
  echo "restore: files -> $FILES"
  mkdir -p "$FILES"
  cp -r "$BACKUP/files/." "$FILES/"
else
  echo "restore: no files in backup"
fi

if [ "$NO_APP" -eq 0 ]; then
  echo "restore: start app"
  docker compose start app
  echo "restore: done (проверка: curl -s localhost:8090/v1/health)"
else
  echo "restore: done (app не трогалась: --no-app)"
fi
