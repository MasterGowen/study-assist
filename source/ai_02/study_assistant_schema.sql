-- ============================================================================
--  AI Study Assistant — схема данных для PostgreSQL
--  Целевая версия: PostgreSQL 15+
--  Расширения: pgcrypto (UUID), pg_trgm (поиск), vector (опционально, RAG)
--
--  Принципы:
--   * мультитенантность: все пользовательские данные привязаны к user_id
--     (RLS-совместимо: политики по user_id / agent_id);
--   * у каждого пользователя свой агент и свой набор включённых функций;
--   * «источник истины» для дедлайнов — assignments; календарь — производная;
--   * планирование хранит и план, и фактическую нагрузку дня;
--   * всё, что делает агент, пишется в журнал (agent_runs / agent_actions).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pg_trgm;    -- нечёткий поиск по названиям
-- CREATE EXTENSION IF NOT EXISTS vector;  -- раскомментировать, если нужен RAG (pgvector)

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

CREATE TYPE assignment_status AS ENUM (
  'new',          -- обнаружено, не начато
  'in_progress',  -- в работе
  'submitted',    -- сдано
  'graded',       -- оценено
  'overdue',      -- просрочено
  'cancelled'     -- отменено/перенесено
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

CREATE TYPE reminder_channel AS ENUM ('push', 'email', 'telegram', 'webchat', 'sms');

CREATE TYPE reminder_status AS ENUM ('pending', 'sent', 'failed', 'cancelled');

CREATE TYPE plan_item_status AS ENUM ('planned', 'done', 'skipped', 'moved');

CREATE TYPE review_grade AS ENUM ('again', 'hard', 'good', 'easy');

-- ----------------------------------------------------------------------------
-- 1. Пользователи и их агенты
-- ----------------------------------------------------------------------------
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE,
  display_name  text NOT NULL,
  timezone      text NOT NULL DEFAULT 'UTC',         -- для планирования и утренней сводки
  locale        text NOT NULL DEFAULT 'ru',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Справочник доступных функций: «каждый сам для своего агента определяет функционал».
CREATE TABLE features (
  key          text PRIMARY KEY,          -- 'monitoring', 'daily_digest', ...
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
CREATE TABLE notification_settings (
  user_id          uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  morning_digest_at time NOT NULL DEFAULT '08:00',   -- локальное время
  quiet_hours      int4range,                          -- напр. '[23,7)'
  default_channels reminder_channel[] NOT NULL DEFAULT '{push}',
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
CREATE INDEX courses_name_trgm_idx ON courses USING gin (name gin_trgm_ops);

-- Регулярные занятия (расписание). Хранится как недельный слот + период действия.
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
  rrule       text,                             -- опц. переопределение повторяемости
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
  parser_config   jsonb NOT NULL DEFAULT '{}'::jsonb,  -- селекторы/правила разбора
  check_interval  interval NOT NULL DEFAULT '6 hours',
  is_enabled      boolean NOT NULL DEFAULT true,
  last_checked_at timestamptz,
  last_status     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sources_user_idx ON sources(user_id);
CREATE INDEX sources_due_idx ON sources(is_enabled, last_checked_at);

-- Секреты (пароли, токены) — отдельно, шифруются на уровне приложения/БД.
CREATE TABLE source_credentials (
  source_id     uuid PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  login         text,
  secret_enc    bytea,                    -- зашифрованный секрет, не открытый текст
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
  status        assignment_status NOT NULL DEFAULT 'new',
  assigned_at   timestamptz,
  due_at        timestamptz,
  submitted_at  timestamptz,
  max_score     numeric(6,2),
  score         numeric(6,2),
  weight        numeric(5,2),             -- вклад в итоговую оценку
  external_id   text,                     -- id в исходной LMS
  url           text,
  priority      smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5), -- 1=высший
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_id)
);
CREATE INDEX assignments_user_due_idx ON assignments(user_id, due_at);
CREATE INDEX assignments_course_idx ON assignments(course_id);
CREATE INDEX assignments_open_idx ON assignments(user_id, due_at)
  WHERE status IN ('new','in_progress','overdue');
CREATE INDEX assignments_title_trgm_idx ON assignments USING gin (title gin_trgm_ops);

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
  rrule         text,                       -- повторяемость (RFC 5545)
  location      text,
  notes         text,
  external_uid  text,                       -- для синхронизации с внешним календарём
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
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
CREATE TABLE study_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id     uuid REFERENCES courses(id) ON DELETE SET NULL,
  assignment_id uuid REFERENCES assignments(id) ON DELETE SET NULL,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  minutes       integer,
  focus_score   smallint CHECK (focus_score BETWEEN 1 AND 5),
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
  channel       reminder_channel NOT NULL DEFAULT 'push',
  message       text,
  rrule         text,                   -- повторяющиеся напоминания
  status        reminder_status NOT NULL DEFAULT 'pending',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reminders_pending_idx ON reminders(status, remind_at) WHERE status = 'pending';
CREATE INDEX reminders_entity_idx ON reminders(entity_type, entity_id);

-- Журнал фактических отправок (доставка, ошибки).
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

-- ----------------------------------------------------------------------------
-- 8. Повторение материала (интервальное, SM-2-совместимое)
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
-- 9. Материалы и RAG-контекст
-- ----------------------------------------------------------------------------
CREATE TABLE materials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id    uuid REFERENCES courses(id) ON DELETE SET NULL,
  title        text NOT NULL,
  kind         text NOT NULL DEFAULT 'note',   -- note/pdf/link/video/slide
  url          text,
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

-- Чанки для векторного поиска (если включён pgvector).
CREATE TABLE material_chunks (
  id           bigserial PRIMARY KEY,
  material_id  uuid NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  chunk_index  integer NOT NULL,
  content      text NOT NULL,
  -- embedding vector(1536),   -- раскомментировать с pgvector
  UNIQUE (material_id, chunk_index)
);

-- ----------------------------------------------------------------------------
-- 10. Журнал работы агента (мониторинг, действия, аудит)
-- ----------------------------------------------------------------------------
CREATE TABLE agent_runs (
  id            bigserial PRIMARY KEY,
  agent_id      uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source_id     uuid REFERENCES sources(id) ON DELETE SET NULL,
  run_kind      text NOT NULL,              -- 'monitor' | 'plan' | 'digest'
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
  action       text NOT NULL,               -- 'created_assignment','sent_reminder',...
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
  FOREACH t IN ARRAY ARRAY['users','agents','courses','assignments'] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_%1$s_updated BEFORE UPDATE ON %1$s
       FOR EACH ROW EXECUTE FUNCTION set_updated_at();', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 12. Полезные представления
-- ----------------------------------------------------------------------------
-- «Повестка на сегодня»: занятия + дедлайны + запланированные блоки.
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
  AND a.status IN ('new','in_progress','overdue')
ORDER BY starts_at;

-- Прогресс по предмету: сколько сдано / всего, средний балл.
CREATE OR REPLACE VIEW v_course_progress AS
SELECT
  c.id AS course_id,
  c.user_id,
  c.name,
  count(a.id)                                             AS total_assignments,
  count(a.id) FILTER (WHERE a.status IN ('submitted','graded')) AS done_assignments,
  count(a.id) FILTER (WHERE a.status = 'overdue')         AS overdue_assignments,
  round(avg(a.score / nullif(a.max_score,0)) * 100, 1)    AS avg_percent
FROM courses c
LEFT JOIN assignments a ON a.course_id = c.id
GROUP BY c.id, c.user_id, c.name;

-- ============================================================================
--  Конец схемы.
-- ============================================================================
