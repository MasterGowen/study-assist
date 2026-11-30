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
| `npm run build:web` | собрать PWA: esbuild-бандл `web/src` → `web/dist` (content-hash, PWA-файлы) |
| `npm run typecheck` | `tsc --noEmit` (src + web) |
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
`npm run link-telegram <chatId>` (задача F2-3).

### Бот: команды (F3-1)

Бот — полноценный клиент: команды вызывают те же сервисы, что и HTTP
(HTTP-роуты не задействуются). Алерты/дайджесты/напоминания (F2-4)
идут тем же Bot API без дублей (дедуп по `daily_digests` / outbox).

| Команда | Действие |
|---|---|
| `/start` | линковка chat → bootstrap-пользователь |
| `/today` | повестка дня в TZ пользователя: занятия, дедлайны (с `[Просрочено]`), план-блоки (`CalendarService.dayAgenda`) |
| `/tasks [дата]` | открытые задания (todo/in_progress) с overdue-флагом; аргумент-дата (ISO / dd.mm / «15 декабря») — фильтр `due_at <=` |
| `/add <текст [дата]>` | ручное задание: `parseAddText` (LLM `generate` с деградацией на локальный парсер: «завтра», «через 3 дня», «15.12», «15 декабря», «18:30») → `AssignmentService.create`; авто-напоминание — хук F2-4 при включённой фиче `reminders` |
| `/sources` | источники + состояние (`last_status`, `[молчит]`) |
| `/status` | сводка `StatusService` (F2-5, `formatStatusText`) |
| inline-кнопки | подтверждение pending-элементов импорта: «добавить»/«пропустить» → `ImportService.confirm` (F2-3) |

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
   `POST /v1/sources/:id/check` (строка `agent_runs`). Лимиты входа LLM
   (F2-6): raw-текст обрезается до `EXTRACTION_MAX_RAW_CHARS`
   (default 60 000 символов; override — `parser_config.max_raw_chars`),
   навигация/подвалы/скрипты выкидываются (`prepareRawText`).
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

## Утренний цикл: план → дайджест (F2-4)

Утро — два независимых 1-мин цикла `WorkerRuntime` (scheduler.ts),
строго по времени, не по вызову:

1. **`plan`** — в `agents.settings.planner.run_at` (default 07:30, TZ
   пользователя): `PlannerService.buildPlan` (дет-черновик + LLM-подстройка
   с деградацией, F1-4) создаёт `study_plans`/`study_plan_items` на
   [сегодня, +7д]. Идемпотентно: план на текущий TZ-день уже есть —
   пропуск.
2. **`digest-check`** — в `notification_settings.morning_digest_at`
   (default 08:00, TZ пользователя): `DigestService.runForAgent`
   (`src/services/digest.ts`). Payload (`daily_digests.payload`):
   `date` (TZ-день), `agenda` (повестка дня: занятия, дедлайны с
   `overdue`, план дня — `study_block` из study_plan_items),
   `pending_confirms` (элементы мониторинга `import_status='new'`),
   `alerts` (алерты молчащих источников за день), `text` (LLM-текст при
   `agents.settings.digest.llm_text=true`, иначе/при сбое LLM —
   шаблонный, детерминированный).

Порядок план → дайджест обеспечивается временем (07:30 < 08:00), поэтому
план дня присутствует в payload дайджеста. Вставка
`daily_digests ON CONFLICT (user_id, digest_date) DO NOTHING` — повторный
тика в тот же день 0 новых строк. Отправка — через Outbox (принцип 13)
на первичный канал `default_channels[0]` + webchat-фид: дайджест
`status='sent'` только при доставке первичной строки; сбой → `failed`
+ ровно 1 повтор (через 10 мин) и алерт `digest_alert`
(`agent_actions` + telegram-уведомление), если к `DIGEST_ALERT_TIME`
default '09:00' доставленного дайджеста нет (не чаще раза в день).

**Напоминания** (`src/services/reminders.ts`, цикл `reminders` 30 с):

- авто-создание: задание с `due_at` при создании/импорте получает
  напоминание `remind_at = due_at − offset` (offset —
  `agents.settings.reminders.offset_before`, default '1 day'; канал —
  `default_channels[0]`); только при включённой фиче `reminders`.
  Существующие задания покрывает однократный бэкалл
  (`scripts/reminderBackfill.ts [--force]`; тоже запускается при старте
  диспетчера, гвард — `agent_actions 'reminders_backfill'`).
- `remind_at` наступил → отправка через Outbox; сдвиг в тихие часы
  (`notification_settings.quiet_hours`) — `remind_at` до конца окна
  (не ошибка, не потеря); 3 неудачные отправки (backoff 5/15/45 мин) →
  `reminders.status='failed'` + алерт `reminder_delivery_failed`;
  `rrule` FREQ=DAILY|WEEKLY(+INTERVAL) — после отправки `remind_at`
  пересчитывается на следующее срабатывание (wall-clock в TZ,
  DST-безопасно), статус остаётся `pending`.

## Web PWA (F3-2)

Персональный веб-интерфейс: vanilla TypeScript SPA (без фреймворка),
hash-роутинг, DOM-рендер. Собирается в `web/dist` (esbuild, content-hash,
офлайн-кэш из локального npm). Стек фиксируется первым коммитом модуля.

- **7 страниц** (бэклок F3-2): календарь (месяц/неделя, повестка дня,
  slots/exceptions через UI), задания (overdue, фильтры, карточка:
  статус-переходы/подзадачи/история), план на день (items, done/skipped),
  источники (состояние, «проверить», креденшелы, очередь подтверждений),
  материалы (upload/download multipart → `local://` том, ADR-013),
  настройки (функции агента, digest/тихие часы, day_capacity),
  статус агента (`/v1/status`).
- **Auth** — `PERSONAL_TOKEN` в `localStorage` (F0-3); offline-сценарии
  не требуются (ADR-011).
- **Live** — `/v1/ws`: события `agenda` (мутации расписания/плана)
  перечитывают текущую страницу, `notification` → тост,
  `scraped` → бейдж источников.
- **TZ** — отображение в `users.timezone` (ADR-001 п.8).
- **PWA** — `web/manifest.webmanifest` + минимальный `sw.js` (app shell:
  `/assets/*` cache-first, навигация network-first).

Запуск: `npm run build:web` → `web/dist`; сервер отдаёт статику
(`src/api/static.ts`) на `/`, `/sw.js`, `/manifest.webmanifest`,
`/icons/*`, `/assets/*`. Только контракты API §5 — прямых запросов в БД нет.

E2E: `tests/e2e/web.test.ts` (playwright-core + `~/.cache/ms-playwright`
chromium, `executablePath`) — 7 страниц против поднятого бэкенда:
auth, календарь (материализация + WS-ре-рендер без ручного refresh),
задания, план, источники, материалы (upload/download), настройки, статус.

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
├── scripts/                            # migrate.ts, backup.sh, reminderBackfill.ts (F2-4: бэкалл напоминаний),
│                                       #   build-web.mjs (F3-2: esbuild-сборка web/ → web/dist, content-hash)
├── src/
│   ├── server.ts                       # единый процесс: HTTP (+ WS) + in-process воркеры (F2-1)
│   ├── config.ts                       # ENV → типизированный конфиг (§7)
│   ├── core/                           # auth, bootstrap, crypto (AES-256-GCM), featureService, timezones (TZ-математика)
│   ├── llm/                            # LLMAdapter (OpenAI-compatible, ADR-007), profiles, errors, prompts (planner, extractor)
│   ├── services/                       # AssignmentService (F1-2), CalendarService + Reconciler (F1-3), PlannerService (F1-4, §3.3.2/ADR-015),
│   │                                   #   monitoring/ (F2-2: MonitorWorker, fetcher, Extractor, ImportService, hashContent),
│   │                                   #   delivery/ (F2-3: Outbox на notifications, WebChannel — WS-реестр),
│   │                                   #   digest.ts (F2-4: утренний дайджест, LLM-деградация),
│   │                                   #   reminders.ts (F2-4: напоминания, тихие часы, rrule, бэкалл),
│   │                                   #   status.ts (F2-5: StatusService — AgentStatus, расход LLM 24ч/7д),
│   │                                   #   materials.ts (F3-2: ADR-013 — local:// том, MIME, traversal-защита, audit)
│   ├── telegram/                       # F2-3: bot.ts (TelegramAdapter: long polling, sendMessage+inline, callback),
│   │                                   #   handlers.ts (/start-линковка, /today /tasks /add /sources /status — F3-1, confirm по callback),
│   │                                   #   parse.ts (F3-1: датировки /add, LLM с деградацией на локальный), inline.ts (кнопки/текст)
│   ├── api/                            # http.ts (роутер, multipart dispatch F3-2, ошибки §5), middleware,
│   │                                   #   multipart.ts (F3-2: парсер multipart/form-data, без зависимостей),
│   │                                   #   static.ts (F3-2: PWA-статика /, /sw.js, /manifest, /icons, /assets),
│   │                                   #   routes (F0-3, F1-2..F1-4; internal — пинги циклов, F2-1;
│   │                                   #   sources/scraped — мониторинг, F2-2; notifications — лента, F2-3; status — /v1/status, F2-5;
│   │                                   #   materials — ADR-013 upload/download, F3-2; courses — CRUD §5, F3-2), ws.ts (WS /v1/ws, F2-3)
│   ├── workers/                        # F2-1: runtime.ts (WorkerRuntime: реестр циклов, runAgentCycle-аудит,
│   │                                   #   checkFeature, recoverInFlight, БД-lock'и) + scheduler.ts (расписание; monitor — реальный, F2-2;
│   │                                   #   dispatch — drain Outbox, F2-3; plan/digest-check/reminders — F2-4)
│   └── db/                             # pool + репозитории, audit (agent_actions), agentRuns (аудит циклов, advisory-locks),
│                                       #   sources/source_credentials/scrapedItems/courses (F2-2),
│                                       #   materials (F3-2: репозиторий материалов),
│                                       #   digests/reminders/notifications (F2-4: read-методы)
├── web/                                # PWA (F3-2): vanilla-TS SPA (index.html, sw.js, manifest, icons),
│   │                                   #   src/ (main.ts — auth/роутер/WS, api.ts — fetch-клиент, util.ts — TZ-хелперы,
│   │                                   #   pages/ — 7 страниц: calendar, assignments, plan, sources, materials, settings, status)
├── types/                              # pg.d.ts, ws.d.ts (офлайн: @types/pg и @types/ws в кэше нет)
└── tests/
    ├── unit/                           # crypto, auth, featureService, LLM-адаптер, машина статусов, Reconciler/TZ, дет-планнер, workers (runtime),
    │                                   #   monitoring (F2-2: hashContent, parseExtraction, fetcher-ретраи, autoImportPolicy),
    │                                   #   delivery (F2-3: outbox-политика, inline, WebChannel, TelegramAdapter),
    │                                   #   digest_reminders (F2-4: тихие часы, rrule, backoff-политика, payload-детерминизм),
    │                                   #   status (F2-5: агрегация LLM-расхода, форматирование /status),
    │                                   #   telegram_parse (F3-1: датировки /add, LLM-деградация, parseDateArg),
    │                                   #   multipart (F3-2: парсер multipart/form-data)
    ├── e2e/                            # F3-2: web.test.ts (playwright-core + ms-playwright chromium, 7 страниц против бэкенда),
    │                                   #   pw.ts (expect-обёртка для playwright-core: Locator-мэтчеры поллингом)
    └── integration/                    # против compose-PG: schema, health, bootstrap, API F0-3/F1-2/F1-3/F1-4, llm-аудит,
                                        #   workers (F2-1: сценарии 1–4 на реальном процессе, kill -9),
                                        #   monitoring (F2-2: сценарии 1–7, мок-HTTP-источник + мок-LLM),
                                        #   delivery (F2-3: сценарии 1–4, мок-Bot API + WS-клиент + CLI-линковка),
                                        #   digest_reminders (F2-4: сценарии 1–6, управляемый TZ, реальный 30-с цикл, мок-Bot API),
                                        #   status (F2-5: /v1/status пустая+наполненная система, /status бота через мок-Bot API),
                                        #   telegram_client (F3-1: сценарии 1–5 — /today /add /callbacks /status, анти-дубль F2-4),
                                        #   materials (F3-2: upload/download/CRUD/фильтры/валидация, multipart)
```

Полная целевая структура — `docs/01_tech_spec_v1.md` §8; задачи наполняют
её по бэклогу.
