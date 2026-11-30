-- ============================================================================
-- 0001_init — целевая схема v1 (MVP), PostgreSQL 16
--
-- Базис: source/ai_02/study_assistant_schema.sql (ADR-001).
-- Применён авторитативный diff из docs/01_tech_spec_v1.md §2.1 (13 пунктов):
--
--   п.1  + таблица scraped_items        (§2.3)   ADR-001 п.1 / ADR-004
--   п.2  + таблица daily_digests        (§2.3)   ADR-001 п.2
--   п.3  enum assignment_status → ('todo','in_progress','submitted','done','graded','canceled'),
--        default 'todo'; 'overdue' УБРАН — просрочка вычисляется, не хранится (ADR-003)
--   п.4  assignments: снят UNIQUE (source_id, external_id) (колонка остаётся);
--        + estimated_hours numeric(5,2) (вход детерминированного планнера, ADR-015)
--   п.5  assignments_open_idx → WHERE status IN ('todo','in_progress') (следствие п.3)
--   п.6  schedule_slots: убрана колонка rrule (ADR-001 п.5 / ADR-002)
--   п.7  calendar_events: убрана rrule; + slot_id (FK schedule_slots, ON DELETE SET NULL);
--        + status event_status NOT NULL DEFAULT 'planned' (enum 'planned','canceled','moved');
--        + UNIQUE (slot_id, starts_at) — идемпотентная материализация (ADR-001 п.4, ADR-002)
--   п.8  study_sessions: убрана focus_score (ADR-001 п.6)
--   п.9  убраны: CREATE EXTENSION pgcrypto / pg_trgm, GIN-индексы
--        courses_name_trgm_idx / assignments_title_trgm_idx, таблица material_chunks
--        (ADR-001 п.7, ADR-009: pgcrypto не нужен — gen_random_uuid() встроен в PG13+)
--   п.10 enum reminder_channel → ('telegram','webchat'); push/email/sms отложены
--        (ADR-011, ADR-001 п.12)
--   п.11 users: + telegram_user_id bigint UNIQUE NULL (ADR-011: бот = основной клиент)
--   п.12 v_course_progress: overdue вычисляется выражением
--        (due_at < now() AND status IN ('todo','in_progress')), FILTER по 'overdue' удалён (ADR-003)
--   п.13 v_today_agenda: заготовка без TZ (date_trunc('day', now())); фактическая
--        повестка дня — сервисный срез CalendarService.dayAgenda (ADR-001 п.8)
--
-- Итог: 28 таблиц + 2 представления, триггеры set_updated_at.
-- RLS выключен (ADR-008); конвенция user_id во всех запросах обязательна.
-- pg_cron создаётся инициализационным скриптом postgres, НЕ в этой миграции (§6).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. ENUM-типы (стабильные множества значений)
-- ----------------------------------------------------------------------------
CREATE TYPE source_kind AS ENUM (
  'lms',        -- Moodle / Blackboard / Canvas и т.п.
  'email',      -- почта с уведомлениями от вуза
  'telegram',   -- чат группы/преподавателя
  'site',       -- обычный сайт кафедры/расписания
  'rss',        -- лента
  'api',        -- официальный API
  'manual'      -- вводит сам пользователь
);

CREATE TYPE assignment_type AS ENUM (
  'homework', 'lab', 'practice', 'essay', 'project',
  'test', 'quiz', 'exam', 'credit', 'other'
);

-- §2.1 п.3 (ADR-003): 'new' → 'todo', 'cancelled' → 'canceled', 'overdue' удалён,
-- добавлен 'done'. Просрочка — вычисляемое свойство, не статус.
CREATE TYPE assignment_status AS ENUM (
  'todo',
  'in_progress',
  'submitted',
  'done',
  'graded',
  'canceled'
);

CREATE TYPE event_kind AS ENUM (
  'class',        -- занятие по расписанию
  'assignment',   -- дедлайн задания
  'exam',         -- экзамен/зачёт
  'study_block',  -- запланированный агентом блок учёбы
  'personal',     -- личное (работа, спорт и т.п. — влияет на нагрузку)
  'other'
);

CREATE TYPE event_origin AS ENUM ('manual', 'agent', 'imported');

-- §2.1 п.7 (ADR-002): статус экземпляра расписания.
-- «Отменённая пара» = строка со status='canceled', а не отсутствие строки.
CREATE TYPE event_status AS ENUM ('planned', 'canceled', 'moved');

-- §2.1 п.10 (ADR-011, ADR-001 п.12): каналы v1. Расширение — добавлением в enum.
CREATE TYPE reminder_channel AS ENUM ('telegram', 'webchat');

CREATE TYPE reminder_status AS ENUM ('pending', 'sent', 'failed', 'cancelled');

CREATE TYPE plan_item_status AS ENUM ('planned', 'done', 'skipped', 'moved');

CREATE TYPE review_grade AS ENUM ('again', 'hard', 'good', 'easy');

-- §2.1 п.1 (ADR-004): жизненный цикл элемента мониторинга.
CREATE TYPE import_status AS ENUM ('new', 'imported', 'ignored', 'failed');

-- §2.1 п.2: жизненный цикл утреннего дайджеста.
CREATE TYPE digest_status AS ENUM ('pending', 'sent', 'failed');

-- ----------------------------------------------------------------------------
-- 1. Пользователи и их агенты
-- ----------------------------------------------------------------------------
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- §2.1 п.11 (ADR-011): связь пользователя с Telegram-ботом (линковка chat_id)
  telegram_user_id bigint UNIQUE,
  email         text UNIQUE,
  display_name  text NOT NULL,
  timezone      text NOT NULL DEFAULT 'UTC',         -- для планирования и утренней сводки
  locale        text NOT NULL DEFAULT 'ru',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Справочник доступных функций: «каждый сам для своего агента определяет функционал».
CREATE TABLE features (
  key          text PRIMARY KEY,          -- 'monitoring', 'planner', ...
  title        text NOT NULL,
  description  text,
  is_default   boolean NOT NULL DEFAULT false
);

CREATE TABLE agents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           text NOT NULL,
  model          text,                     -- какую LLM использует агент
  system_prompt  text,                     -- персональный характер/инструкции
  settings       jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agents_user_idx ON agents(user_id);

-- Включённые функции конкретного агента + их настройки.
CREATE TABLE agent_features (
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  feature_key  text NOT NULL REFERENCES features(key),
  enabled      boolean NOT NULL DEFAULT true,
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (agent_id, feature_key)
);

-- Настройки уведомлений (утренняя сводка, тихие часы, каналы).
-- §2.1 п.10: дефолтный канал v1 = telegram (было '{push}').
CREATE TABLE notification_settings (
  user_id          uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  morning_digest_at time NOT NULL DEFAULT '08:00',   -- локальное время
  quiet_hours      int4range,                          -- напр. '[23,7)'
  default_channels reminder_channel[] NOT NULL DEFAULT '{telegram}',
  digest_enabled   boolean NOT NULL DEFAULT true
);

-- ----------------------------------------------------------------------------
-- 2. Учебная структура: семестры, предметы, расписание
-- ----------------------------------------------------------------------------
CREATE TABLE semesters (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       text NOT NULL,                 -- 'Осень 2026'
  starts_on  date NOT NULL,
  ends_on    date NOT NULL,
  is_current boolean NOT NULL DEFAULT false,
  CHECK (ends_on >= starts_on)
);
CREATE INDEX semesters_user_idx ON semesters(user_id);

CREATE TABLE courses (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  semester_id  uuid REFERENCES semesters(id) ON DELETE SET NULL,
  name         text NOT NULL,               -- 'Матанализ'
  code         text,                        -- код дисциплины
  teacher      text,
  credits      numeric(4,1),
  color        text,                        -- для UI календаря
  is_archived  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX courses_user_idx ON courses(user_id);
-- §2.1 п.9 (ADR-001 п.7): courses_name_trgm_idx (pg_trgm) удалён.

-- Регулярные занятия (расписание). Хранится как недельный слот + период действия.
-- §2.1 п.6 (ADR-001 п.5 / ADR-002): колонка rrule удалена — повторяемость
-- полностью определяется weekday + valid_from/valid_to; отмены/переносы —
-- schedule_exceptions, материализация — Reconciler (§3.3.1 tech spec).
CREATE TABLE schedule_slots (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id   uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),  -- 1=Пн
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  location    text,
  kind        text NOT NULL DEFAULT 'lecture',  -- lecture/seminar/lab
  valid_from  date NOT NULL,
  valid_to    date,
  CHECK (end_time > start_time)
);
CREATE INDEX schedule_slots_course_idx ON schedule_slots(course_id);

-- Отмены/переносы конкретных занятий.
CREATE TABLE schedule_exceptions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_slot_id uuid NOT NULL REFERENCES schedule_slots(id) ON DELETE CASCADE,
  on_date        date NOT NULL,
  exception_kind text NOT NULL CHECK (exception_kind IN ('cancelled','moved','extra')),
  new_start      timestamptz,
  new_end        timestamptz,
  note           text,
  UNIQUE (schedule_slot_id, on_date)
);

-- ----------------------------------------------------------------------------
-- 3. Источники мониторинга (что агент обходит) и их учётные данные
-- ----------------------------------------------------------------------------
CREATE TABLE sources (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id       uuid REFERENCES courses(id) ON DELETE SET NULL,
  kind            source_kind NOT NULL,
  title           text NOT NULL,
  url             text,
  parser_config   jsonb NOT NULL DEFAULT '{}'::jsonb,  -- подсказки Extractor (ADR-004)
  check_interval  interval NOT NULL DEFAULT '6 hours',
  is_enabled      boolean NOT NULL DEFAULT true,
  last_checked_at timestamptz,
  last_status     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sources_user_idx ON sources(user_id);
CREATE INDEX sources_due_idx ON sources(is_enabled, last_checked_at);

-- Секреты (пароли, токены) — отдельно, шифруются AES-256-GCM (ADR/tech spec §3.2).
CREATE TABLE source_credentials (
  source_id     uuid PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  login         text,
  secret_enc    bytea,                    -- AES-256-GCM: nonce(12B) || ciphertext
  cookie_blob   bytea,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 4. Задания, подзадачи, прогресс
-- ----------------------------------------------------------------------------
CREATE TABLE assignments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id     uuid REFERENCES courses(id) ON DELETE SET NULL,
  source_id     uuid REFERENCES sources(id) ON DELETE SET NULL,
  title         text NOT NULL,
  description   text,
  type          assignment_type NOT NULL DEFAULT 'homework',
  -- §2.1 п.3 (ADR-003): default 'todo'
  status        assignment_status NOT NULL DEFAULT 'todo',
  assigned_at   timestamptz,
  due_at        timestamptz,
  submitted_at  timestamptz,
  max_score     numeric(6,2),
  score         numeric(6,2),
  weight        numeric(5,2),             -- вклад в итоговую оценку
  -- §2.1 п.4 (ADR-015): оценка трудоёмкости — вход детерминированного планнера
  estimated_hours numeric(5,2),
  external_id   text,                     -- id в исходной LMS
  url           text,
  priority      smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5), -- 1=высший
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
  -- §2.1 п.4 (ADR-001 п.1): UNIQUE (source_id, external_id) СНЯТ:
  -- два разных источника (или повторный импорт) могут ссылаться на внешний id;
  -- дедуплицирование — на уровне scraped_items (UNIQUE (source_id, external_id)).
);
CREATE INDEX assignments_user_due_idx ON assignments(user_id, due_at);
CREATE INDEX assignments_course_idx ON assignments(course_id);
-- §2.1 п.5: частичный индекс под новые статусы (plan-нner, повестка, просроченные)
CREATE INDEX assignments_open_idx ON assignments(user_id, due_at)
  WHERE status IN ('todo','in_progress');
-- §2.1 п.9: assignments_title_trgm_idx (pg_trgm) удалён.

CREATE TABLE subtasks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id  uuid NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  title          text NOT NULL,
  due_at         timestamptz,
  is_done        boolean NOT NULL DEFAULT false,
  position       smallint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subtasks_assignment_idx ON subtasks(assignment_id);

-- История изменений статуса/оценки — чтобы строить прогресс и «что сделано».
CREATE TABLE assignment_progress (
  id             bigserial PRIMARY KEY,
  assignment_id  uuid NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  changed_at     timestamptz NOT NULL DEFAULT now(),
  from_status    assignment_status,
  to_status      assignment_status,
  score          numeric(6,2),
  note           text,
  actor          text NOT NULL DEFAULT 'agent'   -- 'agent' | 'user'
);
CREATE INDEX assignment_progress_assignment_idx ON assignment_progress(assignment_id, changed_at);

-- ----------------------------------------------------------------------------
-- 5. Единый календарь
-- ----------------------------------------------------------------------------
CREATE TABLE calendar_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id     uuid REFERENCES courses(id) ON DELETE SET NULL,
  assignment_id uuid REFERENCES assignments(id) ON DELETE SET NULL,
  kind          event_kind NOT NULL,
  origin        event_origin NOT NULL DEFAULT 'manual',
  title         text NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz,
  all_day       boolean NOT NULL DEFAULT false,
  location      text,
  notes         text,
  external_uid  text,                       -- для синхронизации с внешним календарём
  -- §2.1 п.7 (ADR-001 п.4, ADR-002): экземпляр связан со слотом расписания;
  -- rrule удалён (материализация — Reconciler, §3.3.1).
  slot_id       uuid REFERENCES schedule_slots(id) ON DELETE SET NULL,
  -- §2.1 п.7 (ADR-002): статус экземпляра; «отменённая пара» = строка со
  -- status='canceled', а не отсутствие строки.
  status        event_status NOT NULL DEFAULT 'planned',
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  -- §2.1 п.7: идемпотентная материализация — INSERT ... ON CONFLICT (slot_id, starts_at)
  CONSTRAINT calendar_events_slot_unique UNIQUE (slot_id, starts_at)
);
CREATE INDEX calendar_events_user_time_idx ON calendar_events(user_id, starts_at);
CREATE INDEX calendar_events_assignment_idx ON calendar_events(assignment_id);

-- ----------------------------------------------------------------------------
-- 6. Планирование учёбы с учётом нагруженности дня
-- ----------------------------------------------------------------------------
-- Ёмкость дня: сколько времени реально доступно и насколько день занят.
CREATE TABLE day_capacity (
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day               date NOT NULL,
  available_minutes integer NOT NULL DEFAULT 0,   -- сколько пользователь готов учиться
  busy_minutes      integer NOT NULL DEFAULT 0,   -- занято личными событиями
  energy_level      smallint CHECK (energy_level BETWEEN 1 AND 5),
  note              text,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE study_plans (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id      uuid REFERENCES agents(id) ON DELETE SET NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  strategy      text NOT NULL DEFAULT 'balanced',  -- balanced/deadline_first/...
  params        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start)
);
CREATE INDEX study_plans_user_idx ON study_plans(user_id, period_start);

CREATE TABLE study_plan_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id        uuid NOT NULL REFERENCES study_plans(id) ON DELETE CASCADE,
  day            date NOT NULL,
  course_id      uuid REFERENCES courses(id) ON DELETE SET NULL,
  assignment_id  uuid REFERENCES assignments(id) ON DELETE SET NULL,
  title          text NOT NULL,
  planned_minutes integer NOT NULL DEFAULT 30,
  priority       smallint NOT NULL DEFAULT 3,
  position       smallint NOT NULL DEFAULT 0,
  status         plan_item_status NOT NULL DEFAULT 'planned'
);
CREATE INDEX study_plan_items_plan_idx ON study_plan_items(plan_id, day);
CREATE INDEX study_plan_items_day_idx ON study_plan_items(day);

-- Фактические сессии учёбы (для сверки плана с реальностью и статистики).
-- §2.1 п.8 (ADR-001 п.6): focus_score удалён.
CREATE TABLE study_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id     uuid REFERENCES courses(id) ON DELETE SET NULL,
  assignment_id uuid REFERENCES assignments(id) ON DELETE SET NULL,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  minutes       integer,
  notes         text
);
CREATE INDEX study_sessions_user_idx ON study_sessions(user_id, started_at);

-- ----------------------------------------------------------------------------
-- 7. Напоминания и уведомления
-- ----------------------------------------------------------------------------
CREATE TABLE reminders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type   text NOT NULL,          -- 'assignment' | 'calendar_event' | 'review_item'
  entity_id     uuid,
  remind_at     timestamptz NOT NULL,
  offset_before interval,               -- напр. '1 day' до дедлайна
  -- §2.1 п.10: дефолтный канал v1 = telegram (был 'push')
  channel       reminder_channel NOT NULL DEFAULT 'telegram',
  message       text,
  rrule         text,                   -- повторяющиеся напоминания
  status        reminder_status NOT NULL DEFAULT 'pending',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reminders_pending_idx ON reminders(status, remind_at) WHERE status = 'pending';
CREATE INDEX reminders_entity_idx ON reminders(entity_type, entity_id);

-- Журнал фактических отправок (доставка, ошибки) — outbox (ADR-011).
CREATE TABLE notifications (
  id           bigserial PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_id  uuid REFERENCES reminders(id) ON DELETE SET NULL,
  channel      reminder_channel NOT NULL,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  status       text NOT NULL DEFAULT 'sent',   -- sent/failed
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);
CREATE INDEX notifications_user_idx ON notifications(user_id, sent_at);

-- §2.1 п.2 (ADR-001 п.2): утренний дайджест (перенос из ai_01, tech spec §2.3).
-- Идемпотентность: INSERT ... ON CONFLICT (user_id, digest_date) DO NOTHING —
-- повторная генерация того же дня невозможна.
CREATE TABLE daily_digests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  digest_date   date NOT NULL,
  payload       jsonb NOT NULL,                -- снимок: занятия, дедлайны, план, подтверждения, алерты
  status        digest_status NOT NULL DEFAULT 'pending',
  sent_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, digest_date)
);

-- ----------------------------------------------------------------------------
-- 8. Повторение материала (интервальное, SM-2-совместимое; фича выключена в v1)
-- ----------------------------------------------------------------------------
CREATE TABLE review_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id        uuid REFERENCES courses(id) ON DELETE SET NULL,
  material_id      uuid,                       -- FK добавляется после materials
  question         text NOT NULL,
  answer           text,
  ease_factor      numeric(4,2) NOT NULL DEFAULT 2.50,
  interval_days    integer NOT NULL DEFAULT 0,
  repetitions      integer NOT NULL DEFAULT 0,
  lapses           integer NOT NULL DEFAULT 0,
  due_at           timestamptz NOT NULL DEFAULT now(),
  last_reviewed_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_items_due_idx ON review_items(user_id, due_at);

CREATE TABLE review_logs (
  id              bigserial PRIMARY KEY,
  review_item_id  uuid NOT NULL REFERENCES review_items(id) ON DELETE CASCADE,
  reviewed_at     timestamptz NOT NULL DEFAULT now(),
  grade           review_grade NOT NULL,
  interval_before integer,
  interval_after  integer
);
CREATE INDEX review_logs_item_idx ON review_logs(review_item_id, reviewed_at);

-- ----------------------------------------------------------------------------
-- 9. Материалы (хранилище; RAG-чанки в v1 отсутствуют — ADR-009, §2.1 п.9)
-- ----------------------------------------------------------------------------
CREATE TABLE materials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id    uuid REFERENCES courses(id) ON DELETE SET NULL,
  title        text NOT NULL,
  kind         text NOT NULL DEFAULT 'note',   -- note/pdf/link/video/slide
  url          text,
  -- ADR-013: схема пути — 'local://<relative path>' (v1) / 's3://...' (расширение)
  storage_path text,
  text_content text,
  tags         text[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX materials_user_idx ON materials(user_id);
CREATE INDEX materials_tags_idx ON materials USING gin (tags);

ALTER TABLE review_items
  ADD CONSTRAINT review_items_material_fk
  FOREIGN KEY (material_id) REFERENCES materials(id) ON DELETE SET NULL;

-- §2.1 п.9 (ADR-009): таблица material_chunks удалена (в v1 без RAG/векторов).

-- §2.1 п.1 (ADR-001 п.1, ADR-004): сырой слой мониторинга (перенос из ai_01 с
-- адаптацией под v2-имена, tech spec §2.3). Агент ничего не удаляет; повторный
-- обход делает UPSERT по (source_id, external_id): обновляет last_seen_at,
-- raw_payload, extraction_confidence; при import_status != 'new' статус не сбрасывается.
-- external_id: ID на источнике; при отсутствии — sha256 хэш нормализованного
-- содержимого (strip HTML-тегов, lower-case, схлопывание пробельных).
CREATE TABLE scraped_items (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id               uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id             text NOT NULL,
  item_kind               text NOT NULL CHECK (item_kind IN ('assignment','deadline','schedule_event','grade','announcement')),
  title                   text NOT NULL,
  url                     text,
  deadline                timestamptz,
  raw_payload             jsonb NOT NULL,           -- сырой снимок: что реально распарсилось
  extraction_confidence   numeric(3,2),             -- 0.00–1.00; ниже порога — только через подтверждение
  import_status           import_status NOT NULL DEFAULT 'new',
  imported_assignment_id  uuid REFERENCES assignments(id) ON DELETE SET NULL,
  error_text              text,
  processed_at            timestamptz,
  first_seen_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at            timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_id)
);
CREATE INDEX scraped_items_user_status_idx ON scraped_items(user_id, import_status);
CREATE INDEX scraped_items_source_seen_idx ON scraped_items(source_id, last_seen_at);

-- ----------------------------------------------------------------------------
-- 10. Журнал работы агента (мониторинг, действия, аудит; ADR-016)
-- ----------------------------------------------------------------------------
CREATE TABLE agent_runs (
  id            bigserial PRIMARY KEY,
  agent_id      uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source_id     uuid REFERENCES sources(id) ON DELETE SET NULL,
  run_kind      text NOT NULL,              -- 'monitor' | 'plan' | 'digest' | 'reconcile' | 'dispatch'
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text NOT NULL DEFAULT 'running',  -- running/ok/error
  items_found   integer NOT NULL DEFAULT 0,
  log           text
);
CREATE INDEX agent_runs_agent_idx ON agent_runs(agent_id, started_at);

CREATE TABLE agent_actions (
  id           bigserial PRIMARY KEY,
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id       bigint REFERENCES agent_runs(id) ON DELETE SET NULL,
  action       text NOT NULL,               -- 'created_assignment','sent_reminder','llm_call',...
  entity_type  text,
  entity_id    uuid,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_actions_agent_idx ON agent_actions(agent_id, created_at);

-- ----------------------------------------------------------------------------
-- 11. Триггер updated_at
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users','agents','courses','assignments','scraped_items','daily_digests'] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_%1$s_updated BEFORE UPDATE ON %1$s
       FOR EACH ROW EXECUTE FUNCTION set_updated_at();', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 12. Полезные представления
-- ----------------------------------------------------------------------------
-- §2.1 п.13 (ADR-001 п.8): ЗАГОТОВКА без TZ (по date_trunc('day', now())).
-- Фактическая повестка дня — сервисный срез CalendarService.dayAgenda(userId, date, tz)
-- с границами дня в TZ пользователя (tech spec §3.1); представление не является
-- источником истины и не расширяется.
CREATE OR REPLACE VIEW v_today_agenda AS
SELECT
  ce.user_id,
  ce.starts_at,
  ce.kind,
  ce.title,
  ce.course_id,
  ce.assignment_id
FROM calendar_events ce
WHERE ce.starts_at >= date_trunc('day', now())
  AND ce.starts_at <  date_trunc('day', now()) + interval '1 day'
UNION ALL
SELECT
  a.user_id,
  a.due_at AS starts_at,
  'assignment'::event_kind AS kind,
  a.title,
  a.course_id,
  a.id AS assignment_id
FROM assignments a
WHERE a.due_at >= date_trunc('day', now())
  AND a.due_at <  date_trunc('day', now()) + interval '1 day'
  AND a.status IN ('todo','in_progress')
ORDER BY starts_at;

-- Прогресс по предмету: сколько сдано / всего, средний балл.
-- §2.1 п.12 (ADR-003): overdue — вычисляемое выражение
-- (due_at < now() AND status IN ('todo','in_progress')); FILTER по статусу
-- 'overdue' удалён (статуса не существует).
CREATE OR REPLACE VIEW v_course_progress AS
SELECT
  c.id AS course_id,
  c.user_id,
  c.name,
  count(a.id)                                             AS total_assignments,
  count(a.id) FILTER (WHERE a.status IN ('submitted','graded')) AS done_assignments,
  count(a.id) FILTER (WHERE a.due_at < now() AND a.status IN ('todo','in_progress')) AS overdue_assignments,
  round(avg(a.score / nullif(a.max_score,0)) * 100, 1)    AS avg_percent
FROM courses c
LEFT JOIN assignments a ON a.course_id = c.id
GROUP BY c.id, c.user_id, c.name;

-- ============================================================================
--  Конец 0001_init. 28 таблиц + 2 представления.
-- ============================================================================
