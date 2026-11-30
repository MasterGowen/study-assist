# study-assist (v1, MVP)

Персональный учебный ассистент: мониторинг источников (http + LLM-извлечение
с подтверждением), учебная структура (расписание slots+exceptions +
материализация), задания с статус-машиной, гибридный планировщик
(детерминированный черновик + LLM-подстройка), напоминания и утренний
дайджест (Telegram + web-PWA), полный аудит действий агента.

Контракты: `docs/01_tech_spec_v1.md` (схемы, интерфейсы, ENV, API),
`docs/01_backlog_v1.md` (бэклог v1), `docs/adr/` (ADR-001…016).

## Стек

TypeScript + Node (один процесс = REST API + WS + in-process воркеры),
PostgreSQL 16, Docker Compose. ADR-014.

## Быстрый старт

```bash
cp .env.example .env        # заполнить PERSONAL_TOKEN, CRYPTO_KEY, TELEGRAM_BOT_TOKEN
docker compose up -d        # postgres:16 + app (миграции применяются при старте app)
# HTTP/WS: http://localhost:8090 (внутри контейнера — :8080)
```

Локально, без compose:

```bash
npm run migrate             # накатить миграции (migrations/*.sql, одна транзакция на файл)
npm start                   # REST + WS на :8080, служебный пинг GET /v1/health
```

Наложение схемы: **docker compose up + migrate** — миграции применяются
автоматически при старте контейнера `app` (CMD: migrate → server).

## Скрипты

| Скрипт | Назначение |
|---|---|
| `npm run migrate` | применить SQL-миграции (идемпотентно, реестр `schema_migrations`) |
| `npm start` | запустить единый процесс (REST + WS + воркеры) |
| `npm test` / `npm run test:unit` / `npm run test:integration` | vitest (интеграция — против поднятого PG) |
| `npm run typecheck` | `tsc --noEmit` |
| `scripts/backup.sh [dir]` | pg_dump + копия `./data/files` |

Интеграционные тесты предполагают поднятый `postgres:16` (`docker compose up -d postgres`)
и накатанные миграции (`DATABASE_URL` по умолчанию `postgres://study:study@localhost:5432/study`).

## Обязательные ENV

`PERSONAL_TOKEN` (auth PWA), `CRYPTO_KEY` (64 hex, AES-256-GCM),
`TELEGRAM_BOT_TOKEN`. Полный список с дефолтами — `docs/01_tech_spec_v1.md` §7
и `.env.example`. Первый запуск: bootstrap создаёт пользователя/агента
из `USER_NAME/USER_EMAIL/USER_TIMEZONE/USER_LOCALE` (идемпотентно, §6 tech spec).

Опционально: `INTERNAL_TOKEN` — служебный токен воркеров
`/v1/internal/*` (пусто → процесс генерирует `randomUUID` на старте, F2-1).

## Telegram: токен, линковка

Бот работает через long polling (решение спецификации §10-6). Линковка
пользователя: первая команда `/start` от нелинованного chat или
`npm run link-telegram <chatId>` (задачей F2-3/F3-1).

## Мониторинг: добавление источника (F2-2)

1. `POST /v1/sources` `{kind: site|lms|rss|api|..., title, url, check_interval?}`
   — источник в `sources` (interval по умолчанию 6 часов).
2. Опционально `POST /v1/sources/:id/credentials` `{login?, secret?, cookie?}` —
   секреты шифруются AES-256-GCM (`source_credentials`), в ответах API
   не возвращаются; в обходе используются как Basic/Cookie-заголовки.
3. Цикл `monitor` (каждые `MONITOR_CRON_MINUTES`, default 5 мин) обходит
   due-источники: fetch (таймаут 30 с, 1 ретрай) → LLM-извлечение
   (профиль extraction, `parser_config` — подсказки) → UPSERT в
   `scraped_items` (дедуп по `external_id`: ID с источника или
   sha256-хэш нормализованного контента). Ручной обход:
   `POST /v1/sources/:id/check` (строка `agent_runs`).
4. Новые элементы: автоимпорт — только если фича `monitoring` вкл. И
   `agent_features.settings.monitoring.auto_import = true` И
   `extraction_confidence >= auto_import_threshold` (default 0.9,
   калибровка — F2-6); иначе — очередь подтверждений:
   `GET /v1/scraped` + `POST /v1/scraped/:id {decision: import|ignore}`
   (то же, что inline-кнопки Telegram). `schedule_event` — всегда с
   подтверждением: создаёт `schedule_slots` из `week_pattern` + reconcile.
5. Источник без успешного обхода `SILENT_SOURCE_INTERVALS` (default 3)
   интервалов подряд → алерт (`agent_actions` + `notifications`;
   доставка — F2-3/F2-5).

## Доставка: Outbox + Telegram + WS (F2-3)

- **Outbox** (`src/services/delivery/outbox.ts`) — единственный путь
  отправки (принцип 13). `enqueue` пишет `notifications`
  `status='pending'`; цикл `dispatch` (F2-1, `WORKER_DISPATCH_SECONDS`,
  default 30 с) вызывает `drainForUser`: атомарный claim
  `pending→sending`, доставка, `sent`/`failed` (+`sent_at`/`error`) или
  возврат в `pending` при 429/5xx/сети (backoff = интервал цикла).
  Каждая попытка — строка `agent_actions outbox_deliver`.
- **Telegram** (`src/telegram/`): `TelegramAdapter` — long polling
  Bot API (getUpdates), `sendMessage` (текст + inline-кнопки),
  `answerCallbackQuery`. Кнопки под подтверждением элемента
  (`scraped:<id>:(import|ignore)`) вызывают тот же `ImportService.confirm`,
  что и `POST /v1/scraped/:id`. Токен — `TELEGRAM_BOT_TOKEN`
  (обязателен в ENV; пустой → адаптер не создаётся, telegram-строки
  `drain` помечает `failed` с объяснением).
- **Линковка чата**: `/start` в боте (первый чат привязывается) или CLI
  `npx tsx scripts/link-telegram.ts <chatId>` → `users.telegram_user_id`.
  Без линковки telegram-уведомения `drain` не доставит (`failed`).
- **WS** (`src/api/ws.ts`): `/v1/ws?token=<PERSONAL_TOKEN>` на том же
  HTTP-сервере; события `notification`/`scraped`/`agenda` — сигнал
  «перечитай» (фиды: `GET /v1/notifications`, `GET /v1/scraped`).

## Отклонения от tech spec (офлайн-окружение)

1. **pg_cron**: в стандартном образе `postgres:16` модуля pg_cron нет,
   офлайн-установка невозможна. Init-скрипт
   `docker/postgres-init/10-extensions.sql` создаёт расширение,
   **если модуль доступен** в образе (кастомный образ с pg_cron), иначе —
   предупреждение. Все циклы агента ведут **in-process таймеры**
   (tech spec §3.2 допускает «pg_cron и/или in-process timers»);
   перевод на pg_cron — только замена расписания, обработчики циклов не
   меняются (F2-1: служебный HTTP-endpoint для внешнего запуска).
2. **Node в Docker**: в локальном реестре нет `node:22`; Dockerfile
   использует `node:20-alpine` (совместим с кодом: ES2022/tsx/pg).
   `node_modules` копируется из контекста (npm install в образе
   невозможен — офлайн).
3. **Зависимости**: ставятся из локального npm-кэша
   (скрипт `scripts` в /tmp, вне репозитория); версии зафиксированы в
   `package.json`. В кэше нет `@types/pg` (место — локальная декларация
   `types/pg.d.ts`) и `supertest` (API-тесты — реальный HTTP-сервер на
   ephemeral-порту + глобальный `fetch`, что допускает tech spec).
4. **Тихие часы** (`notification_settings.quiet_hours`, int4range):
   окно через полночь, напр. `[23,7)`, храним как `[23,31)` —
   PG int4range требует lower <= upper. API принимает и возвращает
   представление `[a,b)` в 0..24 (код — `src/db/notificationSettings.ts`).
5. **Часовые расчёты** (Reconciler, повестка дня, ADR-001 п.8):
   выполняются in-process через `Intl` (`src/core/timezones.ts`) — нужен
   полный ICU (в `node:20-alpine` включён); tz-база PG не используется,
   все границы дней считаются из wall-clock `users.timezone`.
6. **Статусы notifications** (Outbox, F2-3): в DDL комментарий
   `-- sent/failed`, но строка проходит жизненный цикл
   `pending -> sending -> sent|failed` (pending — очередь, которую пишет
   MonitorWorker и доставляет dispatch-цикл; sending — промежуточный
   claim, сбрасывается в pending при старте процесса). Колонка `status`
   — text, расширение состояний не требует миграции.
7. **WS-auth** (F2-3): токен в query-string `?token=...` (заголовки на
   upgrade-этапе не читаются); timing-safe сравнение — как REST Bearer.

## Структура репозитория

```
study-assist/
├── docker-compose.yml / Dockerfile     # app + postgres:16
├── docker/postgres-init/               # init-скрипты (pg_cron-guard)
├── package.json / tsconfig.json / .env.example
├── migrations/                         # 0001_init.sql = целевой DDL (tech spec §2)
├── seeds/                              # features-каталог (7 строк, ADR-006)
├── scripts/                            # migrate.ts, backup.sh
├── src/
│   ├── server.ts                       # единый процесс: HTTP (+ WS) + in-process воркеры (F2-1)
│   ├── config.ts                       # ENV → типизированный конфиг (§7)
│   ├── core/                           # auth, bootstrap, crypto (AES-256-GCM), featureService, timezones (TZ-математика)
│   ├── llm/                            # LLMAdapter (OpenAI-compatible, ADR-007), profiles, errors, prompts (planner, extractor)
│   ├── services/                       # AssignmentService (F1-2), CalendarService + Reconciler (F1-3), PlannerService (F1-4, §3.3.2/ADR-015),
│   │                                   #   monitoring/ (F2-2: MonitorWorker, fetcher, Extractor, ImportService, hashContent),
│   │                                   #   delivery/ (F2-3: Outbox на notifications, WebChannel — WS-реестр)
│   ├── telegram/                       # F2-3: bot.ts (TelegramAdapter: long polling, sendMessage+inline, callback),
│   │                                   #   handlers.ts (/start-линковка, confirm по callback), inline.ts (кнопки/текст)
│   ├── api/                            # http.ts (роутер, ошибки §5), middleware, routes (F0-3, F1-2..F1-4; internal — пинги циклов, F2-1;
│   │                                   #   sources/scraped — мониторинг, F2-2; notifications — лента, F2-3), ws.ts (WS /v1/ws, F2-3)
│   ├── workers/                        # F2-1: runtime.ts (WorkerRuntime: реестр циклов, runAgentCycle-аудит,
│   │                                   #   checkFeature, recoverInFlight, БД-lock'и) + scheduler.ts (расписание; monitor — реальный, F2-2;
│   │                                   #   dispatch — drain Outbox, F2-3)
│   └── db/                             # pool + репозитории, audit (agent_actions), agentRuns (аудит циклов, advisory-locks),
│                                       #   sources/source_credentials/scrapedItems/courses (F2-2)
├── web/                                # PWA (F3-2)
├── types/                              # pg.d.ts, ws.d.ts (офлайн: @types/pg и @types/ws в кэше нет)
└── tests/
    ├── unit/                           # crypto, auth, featureService, LLM-адаптер, машина статусов, Reconciler/TZ, дет-планнер, workers (runtime),
    │                                   #   monitoring (F2-2: hashContent, parseExtraction, fetcher-ретраи, autoImportPolicy),
    │                                   #   delivery (F2-3: outbox-политика, inline, WebChannel, TelegramAdapter)
    └── integration/                    # против compose-PG: schema, health, bootstrap, API F0-3/F1-2/F1-3/F1-4, llm-аудит,
                                        #   workers (F2-1: сценарии 1–4 на реальном процессе, kill -9),
                                        #   monitoring (F2-2: сценарии 1–7, мок-HTTP-источник + мок-LLM),
                                        #   delivery (F2-3: сценарии 1–4, мок-Bot API + WS-клиент + CLI-линковка)
```

Полная целевая структура — `docs/01_tech_spec_v1.md` §8; задачи наполняют
её по бэклогу.
