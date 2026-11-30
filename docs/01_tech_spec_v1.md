# 01. Техническая спецификация v1 (MVP)

**Статус:** к исполнению
**Дата:** 2026-11-30
**Роль:** tech-lead
**Входы:** `docs/architecture.md` + ADR-001…016 (все «принято», 2026-11-23) + DDL `source/ai_02/study_assistant_schema.sql` (базис, ADR-001) + `source/ai_01/study_assistant_schema.sql` (источник переносов `scraped_items`, `daily_digests`).
**Кому:** developer. Код не ведётся — только формальные модели и таблицы.

---

## 1. Scope v1

Фиксируется ADR-016: мониторинг (общий http-fetcher + LLM-извлечение + двухслойный импорт с подтверждением), учебная структура (семестры/курсы/расписание slots+exceptions+материализация), задания (статусы/подзадачи/история/ручной ввод/импорт), гибридный планировщик (ADR-015) + plan-vs-fact, напоминания + утренний дайджест (Telegram + web), аудит агента, каталог функций, шифрованные креденшелы, материалы как хранилище.
**Не входит** (таблицы в схеме есть, фичи выключены): SM-2-повторение, чат, RAG, push/email, мультипользовательский режим, адаптеры конкретных LMS.

Стек (ADR-014): TypeScript + Node 22, один процесс = REST API + WS + in-process воркеры, PostgreSQL 16 (ADR-012) + pg_cron, Docker Compose (app + postgres), PWA-клиент.

---

## 2. Целевая модель данных

### 2.1 Авторитативный diff к DDL ai_02

Базис — `source/ai_02/study_assistant_schema.sql`. Все изменения ниже обязательны. Пункты 1–8 = ADR-001; пунк 9–11 = следствия других ADR, зафиксированные на уровне спецификации (см. §10).

| # | Объект | Изменение | Основание |
|---|--------|-----------|-----------|
| 1 | `scraped_items` | **добавить таблицу** (схема — §2.3) | ADR-001 п.1 |
| 2 | `daily_digests` | **добавить таблицу** (схема — §2.3) | ADR-001 п.2 |
| 3 | `assignment_status` | enum → `('todo','in_progress','submitted','done','graded','canceled')`; default `'todo'` | ADR-003 |
| 4 | `assignments` | **снять** `UNIQUE (source_id, external_id)` (колонка `external_id` остаётся); **добавить** `estimated_hours numeric(5,2)` | ADR-001 п.1; ADR-015 (вход планнера) |
| 5 | `assignments_open_idx` | частичный индекс → `WHERE status IN ('todo','in_progress')` | следствие п.3 |
| 6 | `schedule_slots` | **убрать** колонку `rrule` | ADR-001 п.5 / ADR-002 |
| 7 | `calendar_events` | **убрать** `rrule`; **добавить** `slot_id uuid NULL REFERENCES schedule_slots(id) ON DELETE SET NULL`; **добавить** `status event_status NOT NULL DEFAULT 'planned'` (enum `('planned','canceled','moved')`); **добавить** `UNIQUE (slot_id, starts_at)` | ADR-001 п.4; ADR-002 (экземпляр со статусом требует колонки) |
| 8 | `study_sessions` | **убрать** `focus_score` | ADR-001 п.6 |
| 9 | расширения/индексы | удалить `CREATE EXTENSION pgcrypto`, `pg_trgm`; удалить GIN-индексы `courses_name_trgm_idx`, `assignments_title_trgm_idx`; **убрать** таблицу `material_chunks` | ADR-001 п.7 / ADR-009 |
| 10 | `reminder_channel` | enum → `('telegram','webchat')`; `push/email/sms` отложены (enum расширяется добавлением) | ADR-011 (web-клиент входит в v1 → `webchat` остаётся); ADR-001 п.12 (sms/push/email отложены) |
| 11 | `users` | **добавить** `telegram_user_id bigint UNIQUE NULL` (связь пользователя с Telegram-ботом) | ADR-011 (бот = основной клиент) |
| 12 | `v_course_progress` | пересобрать: `overdue_assignments` = `count(...) FILTER (WHERE a.due_at < now() AND a.status IN ('todo','in_progress'))`; статус `'overdue'` из FILTER'ов удалить | ADR-003 |
| 13 | `v_today_agenda` | оставить как **заготовку** (без TZ, по `date_trunc('day', now())`); фактическая повестка дня — сервисный срез с границами по `users.timezone` (см. §3.1 CalendarService) | ADR-001 п.8 |

Итог: **28 таблиц + 2 представления** + триггеры `set_updated_at` + pg_cron-задания. RLS выключен (ADR-008), конвенция `user_id` во всех запросах обязательна.

### 2.2 ERD

```mermaid
erDiagram
    users ||--|| notification_settings : ""
    users ||--o{ agents : ""
    users ||--o{ semesters : ""
    users ||--o{ sources : ""
    users ||--o{ calendar_events : ""
    users ||--o{ day_capacity : ""
    users ||--o{ study_plans : ""
    users ||--o{ study_sessions : ""
    users ||--o{ reminders : ""
    users ||--o{ notifications : ""
    users ||--o{ review_items : ""
    users ||--o{ materials : ""
    users ||--o{ daily_digests : ""
    users ||--o{ scraped_items : ""
    agents ||--o{ agent_features : ""
    features ||--o{ agent_features : ""
    agents ||--o{ agent_runs : ""
    agents ||--o{ agent_actions : ""
    agents ||--o{ study_plans : ""
    semesters ||--o{ courses : ""
    courses ||--o{ schedule_slots : ""
    courses ||--o{ assignments : ""
    courses ||--o{ calendar_events : ""
    courses ||--o{ day_capacity : ""
    courses ||--o{ study_sessions : ""
    courses ||--o{ review_items : ""
    courses ||--o{ materials : ""
    courses ||--o{ study_plan_items : ""
    schedule_slots ||--o{ schedule_exceptions : ""
    schedule_slots ||--o{ calendar_events : "slot_id"
    sources ||--o| source_credentials : ""
    sources ||--o{ scraped_items : ""
    sources ||--o{ assignments : ""
    sources ||--o{ agent_runs : ""
    assignments ||--o{ subtasks : ""
    assignments ||--o{ assignment_progress : ""
    assignments ||--o| scraped_items : "imported_assignment_id"
    assignments ||--o{ calendar_events : ""
    assignments ||--o{ study_plan_items : ""
    assignments ||--o{ study_sessions : ""
    study_plans ||--o{ study_plan_items : ""
    review_items ||--o{ review_logs : ""
    review_items }o--o| materials : "material_id"
    reminders ||--o{ notifications : ""
    agent_runs ||--o{ agent_actions : ""

    users {
        uuid id PK
        bigint telegram_user_id UK "добавлено, §2.1-11"
        text timezone "границы дня"
    }
    agents {
        uuid id PK
        uuid user_id FK "инвариант 1 активный (ADR-005)"
        jsonb settings "LLM-профили (ADR-007)"
    }
    features {
        text key PK "seed: 7 строк, ADR-006"
        boolean is_default
    }
    agent_features {
        uuid agent_id FK
        text feature_key FK
        jsonb settings "per-функция: пороги, время"
    }
    notification_settings {
        uuid user_id PK
        time morning_digest_at "локальное время"
        int4range quiet_hours
        "reminder_channel[] default {telegram}"
    }
    courses {
        uuid id PK
        text color
    }
    schedule_slots {
        uuid id PK
        smallint weekday "1=Пн"
        time start_time
        date valid_from
        date valid_to "rrule УБРАНО"
    }
    schedule_exceptions {
        uuid id PK
        uuid schedule_slot_id FK
        date on_date
        text exception_kind "cancelled/moved/extra"
        timestamptz new_start
        timestamptz new_end
    }
    sources {
        uuid id PK
        source_kind kind
        jsonb parser_config "подсказки Extractor"
        interval check_interval
        timestamptz last_checked_at
    }
    source_credentials {
        uuid source_id PK
        bytea secret_enc "AES-GCM, nonce||ct"
        bytea cookie_blob
    }
    assignments {
        uuid id PK
        assignment_status status "todo..canceled, без overdue"
        timestamptz due_at "просрочено = вычисляется"
        numeric estimated_hours "добавлено, ADR-015"
        smallint priority "1=высший"
    }
    subtasks {
        uuid id PK
        uuid assignment_id FK
        boolean is_done
    }
    assignment_progress {
        bigserial id PK
        assignment_status from_status
        assignment_status to_status
        text actor "agent|user"
    }
    calendar_events {
        uuid id PK
        event_kind kind
        uuid slot_id FK "добавлено"
        text status "planned/canceled/moved, добавлено"
        timestamptz starts_at
        UNIQUE "slot_id+starts_at"
    }
    day_capacity {
        uuid user_id PK
        date day PK
        integer available_minutes
        integer busy_minutes
        smallint energy_level
    }
    study_plans {
        uuid id PK
        uuid agent_id FK
        text strategy
        jsonb params
    }
    study_plan_items {
        uuid id PK
        uuid plan_id FK
        date day
        integer planned_minutes
        plan_item_status status
    }
    study_sessions {
        uuid id PK
        timestamptz started_at
        integer minutes "focus_score УБРАНО"
    }
    reminders {
        uuid id PK
        timestamptz remind_at
        interval offset_before
        reminder_channel channel "telegram|webchat"
        reminder_status status
    }
    notifications {
        bigserial id PK
        uuid reminder_id FK
        reminder_channel channel
        text status "sent/failed"
        jsonb payload
    }
    daily_digests {
        uuid id PK
        date digest_date
        jsonb payload "снимок дня"
        digest_status status "pending/sent/failed"
        UNIQUE "user_id+digest_date"
    }
    scraped_items {
        uuid id PK
        text external_id "или хэш контента"
        numeric extraction_confidence
        import_status import_status "new/imported/ignored/failed"
        uuid imported_assignment_id FK
        UNIQUE "source_id+external_id"
    }
    review_items {
        uuid id PK "схема есть, фича review выключена"
    }
    materials {
        uuid id PK
        text kind "note/pdf/link/..."
        text storage_path "scheme://bucket/key (ADR-013)"
    }
    agent_runs {
        bigserial id PK
        text run_kind "monitor/plan/digest/reconcile/dispatch"
        text status "running/ok/error"
        integer items_found
    }
    agent_actions {
        bigserial id PK
        bigint run_id FK
        text action
        jsonb payload
    }
```

### 2.3 Новые таблицы — полные спецификации колонок

**`scraped_items`** (перенос из ai_01 с адаптацией под v2-имена; сырой слой мониторинга, ADR-004):

| Колонка | Тип | Ограничения | Смысл |
|---|---|---|---|
| id | uuid | PK, default gen_random_uuid() | |
| user_id | uuid | NOT NULL FK users(id) ON DELETE CASCADE | |
| source_id | uuid | NOT NULL FK sources(id) ON DELETE CASCADE | |
| external_id | text | NOT NULL, `UNIQUE (source_id, external_id)` | ID на источнике; при отсутствии — sha256 хэш нормализованного содержимого (нормализация: strip HTML-тегов, lower-case, схлопывание пробельных символов) |
| item_kind | text | NOT NULL CHECK IN (`assignment`,`deadline`,`schedule_event`,`grade`,`announcement`) | тип извлечённого элемента |
| title | text | NOT NULL | |
| url | text | | ссылка на источник |
| deadline | timestamptz | | извлечённый дедлайн |
| raw_payload | jsonb | NOT NULL | сырой снимок: что реально распарсилось (структурированное извлечение LLM) |
| extraction_confidence | numeric(3,2) | 0.00–1.00 | уверенность Extractor; ниже порога — только через подтверждение |
| import_status | import_status | NOT NULL default `'new'` | enum `('new','imported','ignored','failed')` |
| imported_assignment_id | uuid | FK assignments(id) ON DELETE SET NULL | связь после импорта |
| error_text | text | | причина статуса failed |
| processed_at | timestamptz | | когда элемент обработан (импорт/игнор/ошибка) |
| first_seen_at | timestamptz | NOT NULL default now() | |
| last_seen_at | timestamptz | NOT NULL default now() | обновляется при повторном обнаружении |
| updated_at | timestamptz | NOT NULL default now() | триггер set_updated_at |

Индексы: `scraped_items_user_status_idx (user_id, import_status)`; `scraped_items_source_seen_idx (source_id, last_seen_at)`.
Поведение: агент ничего не удаляет; повторный обход делает `UPSERT` по `(source_id, external_id)` (обновляет `last_seen_at`, `raw_payload`, `extraction_confidence`; при `import_status != 'new'` — не сбрасывает статус).

**`daily_digests`** (перенос из ai_01):

| Колонка | Тип | Ограничения | Смысл |
|---|---|---|---|
| id | uuid | PK | |
| user_id | uuid | NOT NULL FK users ON DELETE CASCADE | |
| digest_date | date | NOT NULL, `UNIQUE (user_id, digest_date)` | день дайджеста по TZ пользователя |
| payload | jsonb | NOT NULL | снимок: занятия, дедлайны, план на день, count ожидающих подтверждений, алерты |
| status | digest_status | NOT NULL default `'pending'` | enum `('pending','sent','failed')` |
| sent_at | timestamptz | | |
| created_at / updated_at | timestamptz | default now() / триггер | |

Идемпотентность: `INSERT ... ON CONFLICT (user_id, digest_date) DO NOTHING` — повторная генерация того же дня невозможна.

### 2.4 Индексы под hot-запросы (итог)

Сохраняются индексы DDL v2, кроме удалённых trgm-GIN. Дополнительно/исправлено:

| Индекс | Определение | Зачем |
|---|---|---|
| `assignments_open_idx` | `(user_id, due_at) WHERE status IN ('todo','in_progress')` | планнер, повестка, просроченные |
| `reminders_pending_idx` | `(status, remind_at) WHERE status='pending'` (уже в v2) | due-очередь диспетчера |
| `sources_due_idx` | `(is_enabled, last_checked_at)` (уже в v2) | выборка «пришли обход» |
| `calendar_events_user_time_idx` | `(user_id, starts_at)` (уже в v2) | повестка дня |
| `calendar_events_slot_unique` | `UNIQUE (slot_id, starts_at)` (новый, §2.1-7) | идемпотентная материализация |
| `scraped_items_*` | два, §2.3 | подтверждения, повторные обходы |
| `agent_runs_agent_idx`, `agent_actions_agent_idx`, `notifications_user_idx`, `study_plan_items_day_idx` | как в v2 | статус-страница, feed |

---

## 3. Интерфейсы модулей

Формат: class-диаграммы + по каждому методу сигнатура, вход/выход, алгоритм. Стек: TypeScript (сигнатуры — TS-подобные). Все сервисы принимают `userId: uuid` (конвенция RLS-ready) и `tx` (транзакция репозитория).

### 3.1 Доменные сервисы

```mermaid
classDiagram
    class AssignmentService {
        +create(userId, input, tx): Assignment
        +createFromImport(item: ScrapeItem, tx): Assignment
        +transition(userId, assignmentId, toStatus, actor, note, tx): Assignment
        +list(userId, filter): AssignmentView[]
        +get(userId, id): AssignmentDetail
        +addSubtask(userId, assignmentId, input): Subtask
        +toggleSubtask(userId, subtaskId, done): Subtask
        -validateTransition(from, to): void
    }
    class CalendarService {
        +upsertSlot(userId, input): ScheduleSlot
        +deleteSlot(userId, slotId, tx): void
        +addException(userId, input): ScheduleException
        +removeException(userId, exceptionId, tx): void
        +dayAgenda(userId, date, tz): AgendaEntry[]
        +rangeAgenda(userId, from, to, tz): AgendaEntry[]
        -dayBoundaries(tz, date): [timestamptz, timestamptz]
    }
    class Reconciler {
        +reconcileAll(userId): ReconcileResult
        +reconcileSlot(userId, slotId): ReconcileResult
        -generateInstances(slot, exceptions, window): Instance[]
        -applyException(inst, exc): Instance|Instance[]
    }
    class PlannerService {
        +buildPlan(userId, horizonDays, tx): StudyPlan
        +buildDeterministicDraft(ctx): PlanItem[]
        +llmRefine(draft, ctx): RefinedPlan
        +validatePlan(plan, ctx): Validation
        +markItem(planId, itemId, status): StudyPlanItem
        +recordSession(userId, input): StudySession
    }
    class ReviewStorage {
        <<заглушка v1: фича выключена, API без методов>>
    }
    class ImportService {
        +confirm(item, decision, tx): ConfirmResult
        -autoImportPolicy(agent, item): boolean
        -applyScheduleItem(item): void
        -applyGrade(item, tx): void
    }
    class MaterialService {
        +create(userId, input, file?): Material
        +list(userId, filter): Material[]
        +download(userId, id): File
    }
    AssignmentService ..> ImportService : createFromImport
    CalendarService ..> Reconciler : slot/exception change
    PlannerService ..> CalendarService : занятость
    PlannerService ..> AssignmentService : активные задания
    ImportService ..> AssignmentService
    ImportService ..> CalendarService
```

**AssignmentService**
- `create(userId, input)`: ручной ввод. `input = {title, description?, type, course_id?, due_at?, priority, estimated_hours?, url?, subtasks?}`. default `status='todo'`. Записывает стартовую строку `assignment_progress` (from=NULL, to='todo', actor='user').
- `createFromImport(item, tx)`: из `scraped_items` (`item_kind in assignment/deadline`): `source_type` semantics — `assignments.source_id = item.source_id`, `external_id`, `due_at=item.deadline`, `estimated_hours` из `raw_payload.estimated_hours` (если извлечено) иначе default по `type`; статус `'todo'`; progress-строка actor='agent'. Обновляет `scraped_items (import_status='imported', imported_assignment_id, processed_at)`.
- `transition(userId, assignmentId, toStatus, actor, note)`: единственная точка смены статусов. Допустимые переходы (машина):
  `todo → in_progress | submitted | done | canceled`; `in_progress → submitted | done | canceled`; `submitted → graded | canceled`; `done → graded`; `graded → (нет)`; `canceled → (нет)`. При `submitted`/`graded` — `submitted_at = now()`; `graded` требует `score`. Все переходы пишут `assignment_progress (from_status, to_status, score, note, actor)`. Нарушение — ошибка 409.
- `list(userId, filter)`: filter = `{course_id?, status?, include_overdue?: boolean, from?, to?}`. **`overdue` — не колонка, а вычисляемый флаг** в `AssignmentView`: `due_at < now() AND status IN ('todo','in_progress')` (ADR-003).
- `validateTransition` — таблица переходов выше, единственное место знания о них.

**CalendarService**
- `upsertSlot` / `addException` / `removeException` / `deleteSlot`: CRUD; любое изменение вызывает `Reconciler.reconcileSlot(userId, slotId)` **в той же транзакции** (см. §3.3.1).
- `dayAgenda(userId, date, tz)`: сервисный срез «повестка дня» (заменяет `v_today_agenda` как источник истины). Состав: материализованные занятия (`calendar_events.kind='class'`), события календаря (личные/exam/study_block), дедлайны (`assignments.due_at` в окне, статусы todo/in_progress) с вычисленным флагом overdue, запланированные блоки учёбы (`study_plan_items` этого дня). Границы дня: `dayBoundaries(tz, date)` — начало/конец календарного дня **в TZ пользователя**, а не сервера (ADR-001 п.8). Выход отсортирован по `starts_at`.
- `rangeAgenda` — то же для диапазона (web-календарь).

**Reconciler** — детерминированный, алгоритм — §3.3.1.

**PlannerService**
- `buildPlan(userId, horizonDays=7, tx)`: полный утренний цикл (§3.3.2). Создаёт `study_plans (period_start=сегодня, period_end=сегодня+horizon, strategy из agents.settings, agent_id)`, заменяет неактуальные `study_plan_items` текущего пользователя (предыдущий план периода помечается: items → `skipped`/`moved`, план остаётся в истории).
- `buildDeterministicDraft(ctx)`: `ctx = {assignments (активные: todo/in_progress, due_at ≤ horizon), occupancy (материализованные занятия + study-блоки), capacity (day_capacity на horizon, default при отсутствии строк — `available_minutes` из agents.settings.planner.default_available, busy из личных событий)}`. Правила (прозрачные, юнит-тестируемые):
  1. Сортировка заданий: `due_at ASC, priority ASC (1=высший)`.
  2. На каждый день: свободные слоты = `available_minutes − busy_minutes − длительность занятий`; блоки по 30–120 мин.
  3. Deadline-first: задание с ближайшим дедлайном заполняет слоты ближайших дней так, чтобы `Σ planned_minutes ≥ estimated_hours*60` до `due_at` (с запасом 1 день); не более одного задания на блок; не планировать поверх занятий.
  4. Результат: `PlanItem[] {day, assignment_id, course_id, title, planned_minutes, priority, position}`.
- `llmRefine(draft, ctx)`: генерационный профиль LLM. Вход: черновик + контекст (занятия сегодня/завтра, экзамены недели, energy_level дня, выходные). Выход: JSON-патч `{moves[], merges[], skips[], explanations}`. LLM **обязан** вернуть объяснение для каждого изменения. Сбой/таймаут/не-JSON → черновик без изменений (деградация без потери функции).
- `validatePlan(plan, ctx)`: серверная валидация финала: на каждый день `Σ planned_minutes ≤ available_minutes − busy_minutes − занятость`; `assignment_id` живые и активные; `day` в периоде; `planned_minutes ∈ [15, 480]`. Нарушение → откат к черновику (финал = черновик).
- `markItem(planId, itemId, status)`: user/agent помечает `done/skipped/moved`; при `done` — запись `study_sessions` (plan-vs-fact, ADR-015/требование №5).
- Аудит: черновик **и** финал + объяснение LLM фиксируются в `agent_actions.payload` (run_kind='plan').

**ImportService**
- `confirm(item, decision)`: `decision ∈ {import, ignore}`. import → по `item_kind`: `assignment/deadline` → `AssignmentService.createFromImport`; `schedule_event` → upsert в `schedule_slots` (еженедельный паттерн из `raw_payload.week_pattern`; подтверждение пользователем обязательно, авто — нет) + reconcile; `grade` → `assignments.score` + progress-строка (actor='agent'); `announcement` → остаётся в `scraped_items` (видим в web как лента источника). ignore → `import_status='ignored'`.
- `autoImportPolicy(agent, item)`: `true` только если фича `monitoring` включена **и** `agent_features.settings.monitoring.auto_import == true` **и** `item.extraction_confidence ≥ settings.monitoring.auto_import_threshold` (default 0.9; калибровка — задача-спайк, ADR-004). Иначе — только интерактивное подтверждение (Telegram inline-кнопки + web-очередь).

**MaterialService** — CRUD `materials` + файлы: upload → `storage_path = 'local://<relative path>'` на том `/data/files` (ADR-013), download. `text_content` — для заметок/сырого текста.

### 3.2 Агент-рантайм, LLM, доставка

```mermaid
classDiagram
    class WorkerRuntime {
        +register(name, fn, schedule): void
        +start(): void
        +tick(): void
        +runAgentCycle(userId, runKind, fn): AgentRun
        +checkFeature(userId, key): boolean
        +recoverInFlight(): void
    }
    class MonitorWorker {
        +tick(): void
        -dueSources(): Source[]
        -fetchSource(source, creds): RawPage
        -extract(raw, source): ScrapeItem[]
        -persistItems(items): UpsertResult
        -notifyPending(items): void
        -alertSilentSources(): void
    }
    class Extractor {
        +extract(raw: RawPage, parserConfig): ExtractedItem[]
        -buildPrompt(parserConfig): string
        -normalize(text): string
        -hashContent(text): string
    }
    class LLMAdapter {
        +extract(profile, input): ExtractionResult
        +generate(profile, prompt): string
        -call(profile, body): Response
        -logCall(agentId, profile, tokens, ms, ok): void
    }
    class DigestWorker {
        +tick(): void
        -dueUsers(): User[]
        -buildDigest(user, date, tz): DigestPayload
        -send(digest): void
        -alertMissingDigests(): void
    }
    class ReminderService {
        +forAssignment(assignment, agent): void
        +create(userId, input): Reminder
        +dispatchDue(): void
        -inQuietHours(user, now): boolean
        -nextOccurrence(reminder): timestamptz
    }
    class Outbox {
        +enqueue(userId, channel, payload, reminderId?): Notification
        +drain(): Notification[]
    }
    class TelegramAdapter {
        +sendMessage(chatId, text, inlineKeyboard?): void
        +startPolling(handlers): void
        +linkUser(userId, chatId): void
    }
    class WebChannel {
        +broadcast(userId, event): void
    }
    class StatusService {
        +agentStatus(userId): AgentStatus
    }
    WorkerRuntime --> MonitorWorker
    WorkerRuntime --> DigestWorker
    WorkerRuntime --> ReminderService
    MonitorWorker --> Extractor
    Extractor --> LLMAdapter
    DigestWorker --> LLMAdapter
    DigestWorker --> Outbox
    ReminderService --> Outbox
    Outbox --> TelegramAdapter
    Outbox --> WebChannel
```

**WorkerRuntime** (ADR-010)
- `register(name, fn, schedule)`: in-process реестр воркеров; расписание: pg_cron (долгие циклы: monitor — `SELECT ... ` запуск через HTTP-интернальный endpoint каждые 5 мин) и/или in-process timers (короткие: dispatcher — 30 c, reconciliation-safety — 1 раз в сутки, digest-check — 1 мин).
- `runAgentCycle(userId, runKind, fn)`: единая контрактная обязанность аудита (ADR-016): открывает строку `agent_runs (run_kind, status='running')`, выполняет `fn`, закрывает `status='ok'|'error'`, `items_found`, `log`. Все значимые действия внутри — `agent_actions (run_id, action, entity, payload)`.
- `checkFeature(userId, key)`: перед каждым циклом — чтение `agent_features.enabled` (ADR-006); выключенная функция не расходует LLM-бюджет и не шумит.
- `recoverInFlight()`: при старте процесса `agent_runs.status='running'` без `finished_at` → `error` (restart); повторный запуск безопасен: все мутации идемпотентны по уникальным ключам (ADR-001/002/010).

**MonitorWorker** — цикл обходов (§3.3.3). `dueSources()`: `is_enabled=true AND last_checked_at + check_interval <= now()` по `sources_due_idx`. `fetchSource`: HTTP GET (или POST при `parser_config.method`), учётные данные из `source_credentials` (шифртекст → AES-GCM decrypt → cookie header / basic auth), таймаут 30 c, UA-заголовок вежливого бота, повтор 1 раз. `extract` → Extractor. `persistItems`: UPSERT по `(source_id, external_id)`. `notifyPending`: новые элементы с `import_status='new'` → подтверждение (Outbox → Telegram inline + web-очередь). `alertSilentSources`: `is_enabled AND last_checked_at + N*check_interval < now()` (N=3) и нет `agent_runs ok` за этот период → алерт Telegram + запись в статус.

**Extractor**
- `extract(raw, parserConfig)`: LLM, профиль `extraction`. Prompt = системный шаблон (роль: извлечение учебных элементов) + `parser_config` как подсказки (что искать, формат дат, курс/предмет) + raw-текст (обрезка до лимита токенов профиля). Выход: строгий JSON-массив `ExtractedItem[] {item_kind, title, url?, deadline?, course_hint?, week_pattern?, estimated_hours?, confidence}`; парсинг ответа с валидацией схемы; невалидный JSON → `agent_actions (action='extract_failed')`, элемент не создаётся.
- `hashContent`: нормализация + sha256 (см. §2.3) — для источников без ID.
- Дедуп на этом слое: повторный вызов для того же контента даёт тот же `external_id` → UPSERT, новых записей нет.

**LLMAdapter** (ADR-007)
- Один адаптер, протокол OpenAI-compatible. Конфигурация профиля (`extraction` / `generation`) из `agents.settings` с фолбэком в ENV: `{base_url, api_key, model, max_tokens, timeout_ms, temperature}`. Облачный API и ollama взаимозаменяемы конфигурацией.
- `call`: таймаут, ретраи (2, backoff), лимиты токенов; каждый вызов → `agent_actions (action='llm_call', payload={profile, model, tokens_in, tokens_out, ms, ok})` — наблюдаемость расходов (ADR-007).
- Ошибки — типизированные: `TimeoutError`, `RateLimitError`, `InvalidResponse` — воркеры деградируют, не падают.

**DigestWorker** (§3.3.4). **ReminderService** (§3.3.5). **Outbox/адаптеры**: `notifications` = outbox (каждая отправка — строка; ADR-011); `TelegramAdapter` — long polling (решение спецификации: без публичного URL/прокси, проще для Compose; бот: дайджест, напоминания, алерты, подтверждения импорта inline-кнопками, команды-статусы); `WebChannel` — WS-рассылка на PWA.

**StatusService** — `GET /v1/status`: сводка по `agent_runs` (последние циклы по kind), `sources.last_checked_at`/`last_status`, доставленность дайджестов (`daily_digests` за 7 дней), расход LLM по `agent_actions` (24ч/7д), count ожидающих подтверждений. Используется web-экраном «агент жив» и Telegram-командой `/status`.

### 3.3 Алгоритмы pipeline'ов

#### 3.3.1 Reconciliation (материализация расписания, ADR-002)

1. Окно: `[min(valid_from) по слотам, today + 8 недель]`; при точечном вызове — весь окрестный горизонт слота.
2. Для каждого `schedule_slot` (активные: `valid_from ≤ end_of_window`, `valid_to IS NULL OR valid_to ≥ start_of_window`):
   - генерация экземпляров: каждая дата `d` в окне, где `weekday(d) = slot.weekday`: `starts_at = d + slot.start_time` **в TZ пользователя**, `ends_at = d + slot.end_time`;
   - контент экземпляра детерминирован: `kind='class'`, `origin='agent'`, `course_id=slot.course_id`, `title = <course.name> (<slot.kind>)`, `location=slot.location`.
3. Применение `schedule_exceptions (slot, on_date=d)`:
   - `cancelled` → экземпляр дня `status='canceled'` (создаётся, если отсутствовал);
   - `moved` → экземпляр дня `status='moved'`; **новый** экземпляр: `starts_at = new_start` (или `d + slot.start_time`, если `new_start` отсутствует), `ends_at = new_end` (или `starts_at + длительность слота`), `status='planned'`;
   - `extra` → дополнительный экземпляр на `new_start/new_end` с `status='planned'` (оригинал не трогается).
4. Запись: `INSERT ... ON CONFLICT (slot_id, starts_at) DO UPDATE` по полному контенту (детерминированность → повторный прогон ничего не меняет).
5. Удаление слота → удалить его материализованные экземпляры (`kind='class' AND slot_id = :slotId`); удаление исключения → регенерация.
6. Безопасность: валидационный полный прогон `reconcileAll` — 1 раз в сутки (ловит ручные правки БД).
7. Запуск: в транзакции CRUD-операций `CalendarService` + полный прогон по расписанию. Аудит: `agent_runs (run_kind='reconcile')` только для фонового прогона.

#### 3.3.2 Утренний план (ADR-015)

1. Запуск: `agents.settings.planner.run_at` (default 07:30) **до** дайджеста (дайджест должен содержать план дня).
2. Сбор контекста: активные задания, занятость (материализованные занятия + personal-события), `day_capacity` (default при отсутствии — `agents.settings.planner.default_available_minutes`, `busy_minutes` из personal-событий).
3. `buildDeterministicDraft` (§3.1) → черновик.
4. `llmRefine` → патч + объяснение; `validatePlan`; при нарушении/сбое LLM — черновик как есть.
5. Запись `study_plans` + `study_plan_items` (финал); предплан периода: незавершённые items → `skipped` (кроме `done`); черновик, финал, объяснение → `agent_actions.payload`.
6. Аудит: `agent_runs (run_kind='plan')`.

#### 3.3.3 Мониторинговый цикл (ADR-004)

1. pg_cron (каждые 5 мин) → `MonitorWorker.tick()`.
2. `dueSources()` → для каждого источника: `runAgentCycle(user, 'monitor', ...)`.
3. `fetchSource` (учётные данные, таймаут, 1 ретрай). Ошибка сети → `last_status='error'`, `agent_runs status='error'`, элемент НЕ создаётся; алерт по §3.2 (молчание N интервалов).
4. `Extractor.extract` → `persistItems` (UPSERT; `extraction_confidence` из LLM; `external_id` = сайт-ID или hash).
5. Новые (`import_status='new'`): `autoImportPolicy` → импорт сразу (создание задания + progress) **или** очередь подтверждения (Telegram inline: «добавить/пропустить» + web).
6. `last_checked_at=now()`, `last_status='ok'`, `items_found`.

#### 3.3.4 Утренний дайджест (требование №7)

1. Таймер 1 мин: пользователи, у которых `morning_digest_at` (локальное, TZ) уже прошёл сегодня **и** нет `daily_digests (user, today)` c `status='sent'`, фича `morning_digest` включена.
2. Сборка payload: `CalendarService.dayAgenda(today, tz)` (занятия, дедлайны с флагом overdue, план дня из `study_plan_items`), count ожидающих подтверждений, алерты (молчащие источники).
3. LLM-текст (генерационный профиль, opционально: `agents.settings.digest.llm_text`): при сбое — шаблонный текст (деградация).
4. `INSERT daily_digests (status='pending') ON CONFLICT (user_id, digest_date) DO NOTHING` → вставлена? → Outbox → Telegram (+ web-уведомление) → `status='sent'`, `sent_at`; ошибка отправки → `status='failed'` + повтор 1 раз.
5. Алерт: к `DIGEST_ALERT_TIME` (default 09:00) нет `sent` → Telegram-алерт + `agent_actions`.
6. Аудит: `agent_runs (run_kind='digest')`.

#### 3.3.5 Напоминания

1. Авто-создание: при создании/импорте задания с `due_at` (фича `reminders` включена) — `reminders (remind_at = due_at − offset, offset из settings, default '1 day', channel=default_channels)`.
2. Диспетчер: тик 30 c (in-process timer): `reminders_pending_idx` → `status='pending' AND remind_at <= now()`.
3. Тихие часы (`notification_settings.quiet_hours`, int4range по часам): если `now` в диапазоне → `remind_at` сдвигается до конца диапазона (не ошибка, не потеря).
4. Отправка через Outbox → адаптер канала → `notifications` (каждая попытка = строка); `reminder.status='sent'` при успехе.
5. Повтор: до 3 попыток (backoff 5/15/45 мин); затем `status='failed'` + алерт в статус.
6. `rrule` (повторяющиеся напоминания): v1 поддерживает `FREQ=DAILY|WEEKLY` (+`INTERVAL`); после `sent` — `remind_at = next occurrence`; ошибка расчёта → `failed`.

---

## 4. Sequence-диаграммы

### 4.1 Мониторинг + подтверждённый импорт

```mermaid
sequenceDiagram
    participant CRON as pg_cron
    participant MW as MonitorWorker
    participant SRC as Источник (http)
    participant EX as Extractor/LLM
    participant DB as PostgreSQL
    participant OUT as Outbox
    participant TG as Telegram
    participant IM as ImportService
    participant AS as AssignmentService

    CRON->>MW: tick (каждые 5 мин)
    MW->>DB: dueSources (sources_due_idx)
    MW->>DB: agent_runs(monitor, running)
    MW->>SRC: fetch (credentials: AES-GCM decrypt)
    SRC-->>MW: HTML/текст
    MW->>EX: extract(raw, parser_config)
    EX->>EX: LLM (профиль extraction) → JSON + confidence
    EX-->>MW: ExtractedItem[]
    MW->>DB: UPSERT scraped_items (source_id, external_id|hash)
    MW->>DB: sources.last_checked_at/last_status, agent_runs(ok)
    alt auto_import: policy=on и confidence ≥ threshold
        MW->>IM: confirm(item, import)
    else по умолчанию
        MW->>OUT: enqueue(telegram, "новое задание…", inline: добавить/пропустить)
        OUT->>TG: сообщение
        TG-->>MW: callback (пользователь)
        MW->>IM: confirm(item, import|ignore)
    end
    IM->>AS: createFromImport (assignment/deadline)
    IM->>DB: scraped_items → imported / ignored
    AS->>DB: assignments + assignment_progress(actor=agent)
```

### 4.2 Reconciliation расписания

```mermaid
sequenceDiagram
    participant U as Пользователь (web/bot)
    participant CS as CalendarService
    participant RC as Reconciler
    participant DB as PostgreSQL

    U->>CS: PATCH schedule_slots (перенос пары)
    CS->>DB: UPDATE slots (tx)
    CS->>RC: reconcileSlot(tx)
    RC->>RC: генерация экземпляров окна (детерминированно)
    RC->>RC: применение exceptions (cancelled/moved/extra)
    RC->>DB: UPSERT calendar_events ON CONFLICT (slot_id, starts_at)
    Note over RC,DB: «отменённая пара» = строка со status='canceled'
    CS-->>U: 200 + изменённые дни
    Note over RC: фоновый reconcileAll — 1×/сутки (безопасность)
```

### 4.3 Утренний цикл: план → дайджест

```mermaid
sequenceDiagram
    participant RT as WorkerRuntime
    participant PS as PlannerService
    participant LLM as LLMAdapter
    participant DW as DigestWorker
    participant CS as CalendarService
    participant OUT as Outbox
    participant TG as Telegram

    RT->>PS: 07:30 buildPlan (agent_runs: plan)
    PS->>PS: buildDeterministicDraft (дедлайны, приоритет, capacity)
    PS->>LLM: llmRefine (профиль generation)
    alt LLM ok и валидно
        LLM-->>PS: патч + объяснение
        PS->>PS: validatePlan (бюджет дня, живые ссылки)
    else сбой/нарушение
        PS->>PS: финал = черновик (деградация)
    end
    PS->>PS: study_plans/study_plan_items + audit payload
    RT->>DW: 08:00 (morning_digest_at, TZ) tick
    DW->>CS: dayAgenda(today, tz)
    DW->>LLM: текст дайджеста (опц.)
    DW->>DW: INSERT daily_digests ON CONFLICT DO NOTHING
    DW->>OUT: enqueue(telegram, дайджест)
    OUT->>TG: отправка
    DW->>DW: daily_digests.status = sent
```

### 4.4 Напоминания

```mermaid
sequenceDiagram
    participant RT as WorkerRuntime
    participant RS as ReminderService
    participant DB as PostgreSQL
    participant OUT as Outbox
    participant TG as Telegram
    participant WC as WebChannel (WS)

    RT->>RS: tick (30 c)
    RS->>DB: SELECT pending WHERE remind_at <= now()
    alt quiet hours
        RS->>DB: remind_at := конец тихих часов
    else
        RS->>OUT: enqueue(channel, payload, reminder_id)
        OUT->>TG: send (или webchat → WC)
        OUT->>DB: notifications (каждая попытка)
        alt успех
            RS->>DB: reminder.status = sent
        else 3 неудачи
            RS->>DB: reminder.status = failed + алерт в статус
        end
    end
```

---

## 5. API (REST /v1 + WS)

Аутентификация v1 (решение спецификации, §10-4): персональный инстанс (ADR-016). PWA: `Authorization: Bearer <PERSONAL_TOKEN>` (env) → bootstrap-пользователь. Telegram: long polling, chat_id → `users.telegram_user_id` (линковка: первая команда `/start` от нелинованного chat или CLI `npm run link-telegram <chatId>`).

| Метод | Путь | Запрос | Ответ | Семантика |
|---|---|---|---|---|
| POST | /v1/auth/token | `{token}` | `{user, agent, features}` | проверка PERSONAL_TOKEN |
| GET | /v1/me | — | user + agent + agent_features + notification_settings | профиль |
| PATCH | /v1/agents/self | `{name?, settings?, system_prompt?}` | agent | конфигурация агента (LLM-профили, planner params) |
| PATCH | /v1/agents/self/features | `[{feature_key, enabled?, settings?}]` | agent_features | каталог функций (ADR-006) |
| PATCH | /v1/notification-settings | `{morning_digest_at?, quiet_hours?, default_channels?, digest_enabled?}` | settings | + линковка `telegram_user_id` |
| GET/POST/PATCH/DELETE | /v1/semesters(/:id) | `{name, starts_on, ends_on, is_current?}` | semester | CRUD |
| GET/POST/PATCH/DELETE | /v1/courses(/:id) | `{name, code?, teacher?, semester_id?, color?, is_archived?}` | course | CRUD |
| GET/POST | /v1/schedule/slots | `{course_id, weekday, start_time, end_time, location?, kind?, valid_from, valid_to?}` | slots | **triggers reconcile** (та же tx) |
| PATCH/DELETE | /v1/schedule/slots/:id | — | slot | **triggers reconcile** |
| POST/PATCH/DELETE | /v1/schedule/exceptions(/:id) | `{schedule_slot_id, on_date, exception_kind, new_start?, new_end?, note?}` | exception | **triggers reconcile** |
| GET | /v1/calendar | `?from&to` или `?date` | agenda[] (занятия/события/дедлайны/блоки учёбы, overdue-флаг) | единая лента, TZ-границы |
| POST | /v1/calendar | `{kind, title, starts_at, ends_at?, location?, notes?}` | event | personal/manual-события |
| GET | /v1/assignments | `?course_id&status&include_overdue&from&to` | AssignmentView[] (overdue вычисляется) | список |
| POST | /v1/assignments | `{title, description?, type, course_id?, due_at?, priority?, estimated_hours?, url?, subtasks?}` | assignment | ручной ввод |
| PATCH | /v1/assignments/:id | `{to_status, score?, note?}` | assignment | переход только через machine (409 при нарушении) |
| GET | /v1/assignments/:id | — | assignment + subtasks + progress[] | детально |
| POST/PATCH/DELETE | /v1/assignments/:id/subtasks(/:sid) | `{title, due_at?}` / `{is_done?}` | subtask | подзадачи |
| GET | /v1/plans | `?period` | plan + items | текущий/история |
| PATCH | /v1/plans/:id/items/:iid | `{status: done\|skipped\|moved}` | item | plan-vs-fact; done → study_sessions |
| POST | /v1/study-sessions | `{assignment_id?, course_id?, started_at, minutes?}` | session | фактическая сессия |
| GET/PUT | /v1/day-capacity/:date | `{available_minutes?, busy_minutes?, energy_level?, note?}` | day_capacity | ёмкость дня |
| GET/POST | /v1/sources | `{kind, title, url?, parser_config?, check_interval?, course_id?}` | sources | источники мониторинга |
| PATCH/DELETE | /v1/sources/:id | — | source | |
| POST | /v1/sources/:id/credentials | `{login?, secret?}` / `{cookie}` | ok | шифрование AES-GCM, в ответе секреты не возвращаются |
| POST | /v1/sources/:id/check | — | run | ручной обход (agent_runs) |
| GET | /v1/scraped | `?status=new` | scraped_items[] | очередь подтверждений (web) |
| POST | /v1/scraped/:id | `{decision: import\|ignore}` | item | то же, что inline-кнопки бота |
| GET | /v1/materials | `?course_id&kind&q` | materials[] | |
| POST | /v1/materials | multipart `{title, kind, course_id?, tags?}` | material | upload → /data/files |
| GET | /v1/materials/:id/file | — | binary | download |
| GET | /v1/digests | `?from&to` | daily_digests[] | история дайджестов |
| GET | /v1/notifications | `?unread=true&limit` | notifications[] | web-уведомления |
| GET | /v1/status | — | AgentStatus (§3.2) | «агент жив»: runs, sources, digests, LLM-расход, pending |
| GET | /v1/ws | — (Upgrade) | events: notification, agenda, scraped | live-лента PWA |
| POST | /v1/telegram/webhook | Telegram update | ok | запасной (polling — основной путь) |

Ошибки: единый формат `{error: {code, message}}`; коды: `validation`, `not_found`, `conflict` (статус-машина), `unauthorized`, `llm_unavailable` (деградация задокументирована в ответе).

---

## 6. План миграции и seed

Свежая установка, legacy-данных нет → **backfill не требуется**; единственный сценарий:

1. `docker compose up -d postgres` (образ `postgres:16`, инициализационный скрипт: `CREATE EXTENSION pg_cron`).
2. Прогон миграций (node-pg-migrate; первая и единственная в v1 — `0001_init`: целевой DDL §2 целиком).
3. Seed:
   - `features` — 7 строк ADR-006: `monitoring` (default on), `calendar` (on), `planner` (on), `reminders` (on), `morning_digest` (on), `review` (off), `chat` (off).
   - Bootstrap (идемпотентно, при первом старте, если `users` пуст): 1 пользователь из ENV (`USER_NAME`, `USER_EMAIL`, `USER_TIMEZONE`, `USER_LOCALE`), 1 активный агент (ADR-005), `agent_features` по `is_default`, `notification_settings` (default: digest 08:00, channels `{telegram}`).
4. Старт приложения: `WorkerRuntime.recoverInFlight()` + старт воркеров.

Таблица seed-значений: `features` (key, is_default) — как выше; bootstrap-поля — ENV §7.

---

## 7. Конфигурация (ENV)

| Переменная | Дефолт | Описание |
|---|---|---|
| `DATABASE_URL` | `postgres://study:study@postgres:5432/study` | пул соединений |
| `APP_PORT` | `8080` | REST+WS |
| `NODE_ENV` | `development` | |
| `USER_NAME` | `Student` | bootstrap-пользователь |
| `USER_EMAIL` | *(пусто)* | bootstrap (nullable, UNIQUE) |
| `USER_TIMEZONE` | `Europe/Moscow` | границы дня, дайджест |
| `USER_LOCALE` | `ru` | |
| `PERSONAL_TOKEN` | *(обязательно, random 32B)* | auth PWA |
| `CRYPTO_KEY` | *(обязательно, 32B hex)* | AES-256-GCM для `source_credentials` (nonce 12B + ciphertext в bytea) |
| `TELEGRAM_BOT_TOKEN` | *(обязательно)* | бот, long polling |
| `LLM_EXTRACTION_BASE_URL` / `_API_KEY` / `_MODEL` | ollama: `http://ollama:11434/v1` / `ollama` / `llama3.1:8b` | профиль извлечения |
| `LLM_EXTRACTION_MAX_TOKENS` | `4096` | |
| `LLM_EXTRACTION_TIMEOUT_MS` | `120000` | |
| `LLM_GENERATION_BASE_URL` / `_API_KEY` / `_MODEL` | idem extraction | профиль генерации |
| `LLM_GENERATION_MAX_TOKENS` | `2048` | |
| `LLM_GENERATION_TIMEOUT_MS` | `60000` | |
| `FILE_STORAGE_PATH` | `/data/files` | том файлов (ADR-013) |
| `WORKER_DISPATCH_SECONDS` | `30` | тик диспетчера напоминаний |
| `MONITOR_CRON_MINUTES` | `5` | pg_cron: monitor/reconcile-check |
| `RECONCILE_WINDOW_WEEKS` | `8` | горизонт материализации |
| `DIGEST_ALERT_TIME` | `09:00` | алерт «дайджест не пришёл» |
| `SILENT_SOURCE_INTERVALS` | `3` | алерт «источник молчит N интервалов» |
| `LOG_LEVEL` | `info` | |

LLM-профили на уровне агента (`agents.settings`) переопределяют ENV (ADR-007).

---

## 8. Файловая структура (все файлы — новые, репозиторий пуст)

```
study-assist/
├── docker-compose.yml            # app + postgres:16 (pg_cron) + (опц.) ollama
├── Dockerfile
├── package.json / tsconfig.json / .env.example
├── migrations/                   # node-pg-migrate; 0001_init = целевой DDL (§2)
├── seeds/features.sql
├── scripts/
│   ├── bootstrap.ts              # идемпотентный bootstrap пользователя/агента
│   ├── link-telegram.ts          # npm run link-telegram <chatId>
│   └── backup.sh                 # pg_dump + том /data/files
├── src/
│   ├── server.ts                 # единый процесс: HTTP+WS+воркеры
│   ├── config.ts                 # ENV → типизированный конфиг
│   ├── db/                       # pool + репозитории: users, agents, features,
│   │   │                         #   assignments, calendar, sources, scraped,
│   │   │                         #   plans, sessions, digests, reminders,
│   │   │                         #   notifications, audit, materials
│   ├── core/                     # crypto (AES-GCM), auth, featureService, bootstrap
│   ├── llm/                      # adapter (extraction/generation), prompts, retry
│   ├── services/
│   │   ├── assignments.ts        # §3.1 AssignmentService
│   │   ├── calendar.ts           # §3.1 CalendarService
│   │   ├── reconciler.ts         # §3.3.1
│   │   ├── planner.ts            # §3.1/3.3.2
│   │   ├── monitoring/           # fetcher.ts, extractor.ts, import.ts (§3.2/3.3.3)
│   │   ├── digest.ts             # §3.3.4
│   │   ├── reminders.ts          # §3.3.5
│   │   ├── delivery/             # outbox.ts, telegram.ts, webChannel.ts
│   │   ├── status.ts             # §3.2 StatusService
│   │   └── materials.ts          # §3.1 MaterialService
│   ├── workers/                  # runtime.ts (аудит/флаги/recover), scheduler.ts (циклы)
│   ├── api/                      # routes/ (см. §5), middleware (auth, tz), ws.ts
│   └── telegram/                 # bot.ts (long polling), handlers.ts, inline.ts
├── web/                          # PWA (фреймворк фиксируется в первом коммите web)
│   └── (календарь, задания/прогресс, план дня, источники, подтверждения, настройки, статус агента)
└── tests/
    ├── unit/                     # статус-машина, reconciler, deterministic planner, quiet hours, hash/normalize
    ├── integration/              # compose PG: DDL smoke, CRUD, идемпотентность, reconcile-сценарии
    └── e2e/                      # полный цикл §F4 (см. бэклог)
```

---

## 9. Принципы (developer не нарушает)

1. `user_id` во **всех** запросах и записях пользовательских данных (RLS-ready; RLS выключен — ADR-008).
2. Смена статуса задания — только `AssignmentService.transition` + строка `assignment_progress` (ADR-003). `overdue` нигде не хранится — только вычисляется.
3. Все мутации воркеров идемпотентны по уникальным ключам (`(source_id, external_id)`, `(slot_id, starts_at)`, `(user_id, digest_date)`); рестарт процесса безопасен (ADR-001/002/010).
4. Каждый цикл воркера — `agent_runs`; каждое значимое действие (включая каждый LLM-вызов) — `agent_actions` (ADR-016/007). Без аудита цикл не считается выполненным.
5. Перед каждым циклом — проверка `agent_features.enabled` (ADR-006); выключенная функция не расходует LLM-бюджет.
6. LLM — не единая точка отказа: сбой/таймаут/невалидный ответ = деградация (черновик плана, шаблонный дайджест, элемент не создаётся), а не ошибка цикла.
7. Секреты только в `source_credentials` в зашифрованном виде (AES-GCM, ключ из ENV); в логах/ответах API/`agent_actions.payload` открытый секрет не появляется.
8. Границы «дня» (дайджест, повестка, тихие часы) — всегда в TZ пользователя (`users.timezone`), никогда `now()` сервера как граница дня.
9. Адаптеров под конкретные LMS нет: один http-fetcher + LLM-извлечение (ADR-004); расширение — только `source.kind='api'` без изменения контура.
10. Материализация расписания — только Reconciler (детерминированная, §3.3.1); прямой INSERT в `calendar_events` с `slot_id IS NOT NULL` извне — запрет.
11. В схему не добавляются таблицы/колонки вне списка §2.1 (новые решения — через ADR).
12. Детерминированное ядро планнера работает и тестируется без LLM (ADR-015).
13. Одна точка доставки — Outbox (`notifications`); адаптер канала не вызывается в обход outbox (ADR-011).
14. Публичный контракт API — `/v1`; ломающие изменения только в `/v2`.

---

## 10. Предположения спецификации (требуют подтверждения владельцем)

| # | Решение | Основание | Цена разворота |
|---|---|---|---|
| 1 | `reminder_channel v1 = (telegram, webchat)` | ADR-011: web-PWA — второй клиент в v1 (ADR-001 п.12 писал «webchat отложить» до этого решения) | расширение enum — миграция |
| 2 | `users.telegram_user_id` добавлен | ADR-011: бот = основной клиент, нужна связь user↔chat | миграция + колонка |
| 3 | `calendar_events.status` добавлен | ADR-002 требует «экземпляр со статусом», а колонки в DDL v2 нет | миграция |
| 4 | Auth v1 = PERSONAL_TOKEN (PWA) + chat-линковка (бот) | ADR не фиксируют механизм; персональный инстанс (ADR-016) | замена на OAuth — без изменения схемы |
| 5 | `assignments.estimated_hours` добавлен | ADR-015 явно называет его входом детерминированного планнера | миграция |
| 6 | Telegram-бот: long polling (не webhook) | ADR-014: «попроще», Compose без публичного URL | переход на webhook — конфигурация |
| 7 | Черновик плана в `agent_actions.payload`, финал — в `study_plan_items` | формулировка ADR-015 двусмысленна; вариант без новой колонки/таблицы | — |
