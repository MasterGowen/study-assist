#!/bin/sh
# ============================================================================
# scripts/check-restore.sh — F4-2, критерии приёмки 1 и 2:
#   (1) «docker compose up -d с чистого клона -> система работает через
#       5 минут (миграции+bootstrap+циклы)» — чистый одноразовый проект
#       (свежий том, сборка образа из текущего контекста) на реальных
#       портах/файле docker-compose.yml; замер времени до health;
#   (2) «бэкап -> restore на чистом стеке -> данные идентичны» — сид через
#       публичный API, бэкап (scripts/backup.sh), уничтожение тома+файлов,
#       восстановление (scripts/restore.sh) на чистый postgres, сверка
#       сортированных дампов всех данных + diff файлов.
#
# ВАЖНО: на время проверки основной стек (проект study-assist) ОСТАНАВЛИВАЕТСЯ
# (порты 5432/8090 заняты им) и ВОССТАНАВЛИВАЕТСЯ в конце (trap) — в том
# числе при ошибке. Том основного проекта (study-assist_pgdata) не трогается.
#
# Использование: scripts/check-restore.sh [project-name]
# ============================================================================
set -eu

PROJECT="${1:-study-f42check}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
[ -f .env ] || { echo "check-restore: нужен .env"; exit 1; }
TOKEN="$(grep -E '^PERSONAL_TOKEN=' .env | cut -d= -f2)"
[ -n "$TOKEN" ] || { echo "check-restore: PERSONAL_TOKEN пуст в .env"; exit 1; }

TMP="$(mktemp -d)"
# Файловый том: compose-бинд — ./data/files (общий у всех проектов; контейнер
# пишет файлы root'ом, docker может сам создать host-каталоги root-owned —
# chown через docker run, иначе mv/rm на хосте «Отказано в доступе»).
chown_host_files() {
  docker run --rm -v "$(pwd)/data":/d node:20-alpine chown -R "$(id -u):$(id -g)" /d 2>/dev/null || true
}
PRESERVED=0
if [ -d ./data/files ]; then
  chown_host_files
  mv ./data/files "$TMP/files-preserved" 2>/dev/null || {
    chown_host_files
    mv ./data/files "$TMP/files-preserved" || { echo "check-restore: не удалось сохранить ./data/files (root-owned: docker run --rm -v $(pwd)/data:/d node:20-alpine chown -R $(id -u):$(id -g) /d)"; exit 1; }
  }
  PRESERVED=1
fi
# trap: убрать одноразовый проект, вернуть файлы И основной стек (любой исход).
# Каждая команда с || true: trap не должен прерываться (set -e).
cleanup() {
  rc=$?
  docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "$PRESERVED" -eq 1 ]; then
    chown_host_files || true
    rm -rf ./data/files 2>/dev/null || true
    mv "$TMP/files-preserved" ./data/files 2>/dev/null || true
  fi
  rm -rf "$TMP" 2>/dev/null || true
  echo "check-restore: возврат основного стека (study-assist)"
  docker compose start postgres >/dev/null 2>&1 || true
  docker compose start app >/dev/null 2>&1 || true
  return $rc
}
trap cleanup EXIT

wait_health() {
  # $1 = url, $2 = limit-с
  i=0
  while [ "$i" -lt "$2" ]; do
    if curl -sf "$1" >/dev/null 2>&1; then return 0; fi
    i=$((i + 1))
    sleep 1
  done
  echo "check-restore: health $1 не пришёл за $2 c" >&2
  docker compose -p "$PROJECT" logs --tail=60 2>/dev/null || true
  return 1
}

echo "=== основной стек: stop (порты 5432/8090) ==="
docker compose stop app >/dev/null 2>&1 || true
docker compose stop postgres >/dev/null 2>&1 || true

echo "=== (1) чистый стек: down -v -> up -d --build (порт 8090) ==="
dc() { docker compose -p "$PROJECT" "$@"; }
dc down -v --remove-orphans >/dev/null 2>&1 || true
START=$(date +%s)
dc up -d --build
wait_health "http://127.0.0.1:8090/v1/health" 300
ELAPSED=$(( $(date +%s) - START ))
echo "check-restore: (1) health через ${ELAPSED} c (критерий: <= 300 c)"
dc logs app 2>/dev/null | grep -aE 'migrat|bootstrap|workers' | head -8 || true

echo "=== сид: публичный API (курс, слот, задание, источник, материал) ==="
cat > "$TMP/seed.mjs" <<'EOF'
const base = "http://127.0.0.1:8090";
const token = process.env.TOKEN;
async function api(path, body) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}
const course = await api("/v1/courses", { name: "F42-курс" });
const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
await api("/v1/schedule/slots", { course_id: course.id, weekday: 2, start_time: "10:00", end_time: "11:00", valid_from: yesterday });
await api("/v1/assignments", { title: "F42-отчёт", due_at: new Date(Date.now() + 5 * 864e5).toISOString() });
await api("/v1/sources", { kind: "site", title: "F42-src", url: "http://app:8080/v1/health", check_interval: 1 });
const fd = new FormData();
fd.set("title", "F42-материал");
fd.set("kind", "note");
fd.set("file", new Blob(["restore-check-file-content"], { type: "text/plain" }), "f42.txt");
const r = await fetch(base + "/v1/materials", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: fd });
if (!r.ok) throw new Error(`materials -> ${r.status}: ${await r.text()}`);
console.log("check-restore: seed ok");
EOF
TOKEN="$TOKEN" node "$TMP/seed.mjs"
sleep 3
dc stop app >/dev/null

echo "=== (2) бэкап (scripts/backup.sh) ==="
COMPOSE_PROJECT_NAME="$PROJECT" sh scripts/backup.sh "$TMP/backup"

echo "=== уничтожение: down -v + файлы ==="
dc down -v --remove-orphans >/dev/null
chown_host_files
rm -rf ./data/files

echo "=== чистый postgres + restore (scripts/restore.sh --no-app) ==="
dc up -d postgres
i=0
while [ "$i" -lt 60 ]; do
  if dc exec postgres pg_isready -U study >/dev/null 2>&1; then break; fi
  i=$((i + 1)); sleep 1
done
COMPOSE_PROJECT_NAME="$PROJECT" sh scripts/restore.sh --no-app "$TMP/backup"

echo "=== сверка данных (бэкап -> scratch-БД, два pg_dump, сортировка) ==="
dc exec postgres createdb -U study verify_backup
dc cp "$TMP/backup/database.dump" "postgres:/tmp/b.dump" >/dev/null
dc exec postgres pg_restore -U study -d verify_backup /tmp/b.dump
dc exec postgres rm -f /tmp/b.dump
dc exec -T postgres pg_dump -U study -d study --data-only --column-inserts --no-owner | LC_ALL=C sort | grep -v '^[[:space:]]*$' | grep -v '^\\\(un\)\?restrict ' > "$TMP/restored.sql"
dc exec -T postgres pg_dump -U study -d verify_backup --data-only --column-inserts --no-owner | LC_ALL=C sort | grep -v '^[[:space:]]*$' | grep -v '^\\\(un\)\?restrict ' > "$TMP/backup.sql"
dc exec postgres dropdb -U study verify_backup
if ! diff -u "$TMP/backup.sql" "$TMP/restored.sql" > "$TMP/data.diff"; then
  echo "check-restore: ДАННЫЕ РАЗНИЦА:" >&2
  head -40 "$TMP/data.diff" >&2
  exit 1
fi
if [ -d "$TMP/backup/files" ] && ! diff -r "$TMP/backup/files" ./data/files > "$TMP/files.diff"; then
  echo "check-restore: ФАЙЛЫ РАЗНИЦА:" >&2
  head -40 "$TMP/files.diff" >&2
  exit 1
fi
echo "check-restore: данные и файлы идентичны"

echo "=== финал: полный стек после restore работает ==="
dc up -d
wait_health "http://127.0.0.1:8090/v1/health" 180
echo "check-restore: PASS — критерии 1 и 2 выполнены (clean-up до health: ${ELAPSED}s, restore идентичен)"
