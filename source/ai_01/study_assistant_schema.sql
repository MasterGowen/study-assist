-- ============================================================================
-- СХЕМА ДАННЫХ: ИИ-ассистент для учёбы (PostgreSQL)
-- ============================================================================
-- Версия:        1.0 (2026-11-23)
-- Требования:    PostgreSQL 13+ (используется gen_random_uuid()), расширения
--                не требуются.
-- Применение:    psql -d study_assistant -f study_assistant_schema.sql
--
-- Состав (5 доменов, 12 таблиц):
--   1. Пользователи и агент ....... users, agent_configs
--   2. Предметы и задания ......... subjects, assignments, assignment_subtasks
--   3. Календарь и планирование ... schedule_events, day_loads,
--                                   planned_study_sessions
--   4. Мониторинг учебных сайтов .. monitored_sources, scraped_items
--   5. Напоминания и дайджесты .... reminders, daily_digests
--
-- Конвенции:
--   * PK — uuid (gen_random_uuid);
--   * все 12 таблиц имеют created_at/updated_at (триггер, раздел 6);
--   * все таблицы владения несут user_id (изоляция данных, готовность к RLS);
--   * время — timestamptz, даты — date, часовой пояс — в users.timezone;
--   * статусы (замкнутые машины состояний) — ENUM;
--     классификации (расширяемые списки) — TEXT + CHECK;
--   * updated_at поддерживается триггером set_updated_at (раздел 6).
-- ============================================================================


-- ============================================================================
-- РАЗДЕЛ 0. ПЕРЕЧИСЛЕНИЯ (машины состояний)
-- ============================================================================

CREATE TYPE assignment_status AS ENUM ('todo', 'in_progress', 'submitted', 'done', 'canceled');
CREATE TYPE plan_status       AS ENUM ('planned', 'done', 'moved', 'skipped');
CREATE TYPE reminder_status   AS ENUM ('pending', 'sent', 'failed', 'canceled');
CREATE TYPE digest_status     AS ENUM ('pending', 'sent', 'failed');
CREATE TYPE import_status     AS ENUM ('new', 'imported', 'ignored', 'failed');


-- ============================================================================
-- РАЗДЕЛ 1. ПОЛЬЗОВАТЕЛИ И АГЕНТ
-- ============================================================================

CREATE TABLE users (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email                TEXT NOT NULL UNIQUE
                         CHECK (email = lower(email)),          -- храним в нижнем регистре
    password_hash        TEXT,                                  -- NULL => вход через внешнего провайдера
    telegram_user_id     BIGINT UNIQUE,                         -- авторизация через Telegram (если используется)
    full_name            TEXT,
    timezone             TEXT NOT NULL DEFAULT 'UTC',           -- имя зоны IANA, напр. 'Asia/Yekaterinburg'
    morning_digest_time  TIME NOT NULL DEFAULT '08:00',         -- локальное время утреннего дайджеста
    is_active            BOOLEAN NOT NULL DEFAULT TRUE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  users IS 'Пользователи ассистента. Мультиарендная модель: все данные связаны через user_id.';
COMMENT ON COLUMN users.timezone IS 'IANA-зона пользователя; по ней планируются напоминания и утренний дайджест.';
COMMENT ON COLUMN users.morning_digest_time IS 'Локальное время отправки утреннего дайджеста «дела на сегодня».';

-- Конфигурация агента: «каждый сам для своего агента функционал определяет».
-- 1:1 с users (UNIQUE), отдельная таблица — чтобы позже разрешить несколько агентов.
CREATE TABLE agent_configs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT 'Учебный ассистент',
    features    JSONB NOT NULL DEFAULT '{}'::jsonb,   -- набор включённых функций, напр.
                -- {"monitoring": true, "morning_digest": true, "auto_import": false}
    settings    JSONB NOT NULL DEFAULT '{}'::jsonb,   -- параметры: модель LLM, тон,
                -- каналы уведомлений, горизонт планирования (дни) и т.п.
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  agent_configs IS 'Персональная конфигурация ИИ-агента: включённые функции (features) и настройки (settings) в JSONB.';
COMMENT ON COLUMN agent_configs.features IS 'Флаги функций агента. JSONB выбран сознательно: набор функций у каждого пользователя свой и расширяется без миграций схемы.';


-- ============================================================================
-- РАЗДЕЛ 2. ПРЕДМЕТЫ И ЗАДАНИЯ
-- ============================================================================

CREATE TABLE subjects (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,                     -- «Линейная алгебра»
    teacher_name   TEXT,
    color          TEXT CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),   -- цвет предмета в UI
    academic_term  TEXT,                              -- «Осень 2026»
    is_archived    BOOLEAN NOT NULL DEFAULT FALSE,    -- архив вместо удаления
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, name)
);

COMMENT ON TABLE subjects IS 'Учебные предметы пользователя. Удаление с активными заданиями запрещено (RESTRICT в assignments) — вместо удаления используется is_archived.';

CREATE TABLE assignments (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject_id       UUID REFERENCES subjects(id) ON DELETE RESTRICT,  -- NULL = «без предмета»
    title            TEXT NOT NULL,
    description      TEXT,
    assignment_type  TEXT NOT NULL DEFAULT 'homework'
                     CHECK (assignment_type IN ('homework','lab','project','essay',
                                                'presentation','exam','reading','other')),
    deadline         TIMESTAMPTZ,                     -- NULL = без дедлайна
    status           assignment_status NOT NULL DEFAULT 'todo',
    priority         SMALLINT NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
    estimated_hours  NUMERIC(5,2),                    -- оценка трудозатрат для планирования дня
    source_type      TEXT NOT NULL DEFAULT 'manual'
                     CHECK (source_type IN ('manual','monitoring','import')),
    completed_at     TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  assignments IS 'Учебные задания с дедлайнами. Статус «просрочено» НЕ хранится: вычисляется как (deadline < now() AND status IN (todo, in_progress)).';
COMMENT ON COLUMN assignments.estimated_hours IS 'Оценка трудозатрат; используется планировщиком при распределении заданий по дням с учётом нагруженности.';
COMMENT ON COLUMN assignments.source_type IS 'Происхождение задания: введено вручную, импортировано из мониторинга или из файла.';

-- Частичный индекс: главный запрос «активные задания с дедлайнами» (дайджест, планировщик)
CREATE INDEX idx_assignments_active_deadline
    ON assignments (user_id, deadline)
    WHERE deadline IS NOT NULL AND status IN ('todo', 'in_progress');

CREATE INDEX idx_assignments_user_subject
    ON assignments (user_id, subject_id);

-- Прогресс выполнения задания: чек-лист подзадач.
-- Прогресс = доля выполненных подзадач; без подзадач прогресс определяется статусом.
CREATE TABLE assignment_subtasks (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    assignment_id  UUID NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    title          TEXT NOT NULL,
    is_done        BOOLEAN NOT NULL DEFAULT FALSE,
    done_at        TIMESTAMPTZ,
    position       SMALLINT NOT NULL DEFAULT 0,       -- порядок в чек-листе
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE assignment_subtasks IS 'Чек-лист подзадач: источник процента выполнения задания.';

CREATE INDEX idx_subtasks_assignment
    ON assignment_subtasks (assignment_id, position);


-- ============================================================================
-- РАЗДЕЛ 3. КАЛЕНДАРЬ И ПЛАНИРОВАНИЕ
-- ============================================================================

-- Расписание занятий. Хранятся конкретные экземпляры; повторяющиеся пары
-- связываются полем series_id (одинаковый UUID у всех экземпляров серии) —
-- массовые правки серии делаются одним UPDATE по series_id.
CREATE TABLE schedule_events (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject_id    UUID REFERENCES subjects(id) ON DELETE SET NULL,
    title         TEXT NOT NULL,                      -- «Лекция: матрицы»
    event_type    TEXT NOT NULL DEFAULT 'lecture'
                  CHECK (event_type IN ('lecture','seminar','lab','exam',
                                        'consultation','other')),
    starts_at     TIMESTAMPTZ NOT NULL,
    ends_at       TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
    location      TEXT,                               -- аудитория или ссылка на созвон
    series_id     UUID,                               -- группа повторов (недельная серия)
    source_type   TEXT NOT NULL DEFAULT 'manual'
                  CHECK (source_type IN ('manual','monitoring')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  schedule_events IS 'Календарь занятий (пары, экзамены, консультации). Повторяющиеся занятия — конкретные экземпляры с общим series_id.';
COMMENT ON COLUMN schedule_events.series_id IS 'Одинаковый UUID у всех экземпляров повторяющегося занятия: правка серии одним UPDATE, без RRULE-логики в БД.';

CREATE INDEX idx_schedule_user_starts
    ON schedule_events (user_id, starts_at);

CREATE INDEX idx_schedule_series
    ON schedule_events (series_id)
    WHERE series_id IS NOT NULL;

-- Нагруженность дня: вход планировщика («регулирует план с учётом нагруженности»).
CREATE TABLE day_loads (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    load_date        DATE NOT NULL,
    available_hours  NUMERIC(4,2) CHECK (available_hours >= 0),   -- ресурс на учёбу, ч
    energy_level     SMALLINT CHECK (energy_level BETWEEN 1 AND 5),
    notes            TEXT,                              -- «после пары физры продуктивность низкая»
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, load_date)
);

COMMENT ON TABLE day_loads IS 'Нагруженность дня: сколько часов и с какой энергией пользователь готов учиться. Вход для генерации плана.';

-- Сгенерированный (или ручной) план учебных сессий на день.
CREATE TABLE planned_study_sessions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assignment_id  UUID REFERENCES assignments(id) ON DELETE CASCADE,
    subject_id     UUID REFERENCES subjects(id) ON DELETE SET NULL,
    session_date   DATE NOT NULL,
    start_time     TIME,                               -- слот, если известен
    duration_min   SMALLINT NOT NULL CHECK (duration_min > 0),
    status         plan_status NOT NULL DEFAULT 'planned',
    created_by     TEXT NOT NULL DEFAULT 'agent'
                   CHECK (created_by IN ('agent','user')),   -- кто составил план
    notes          TEXT,
    completed_at   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (assignment_id IS NOT NULL OR subject_id IS NOT NULL)  -- сессия к чему-то привязана
);

COMMENT ON TABLE planned_study_sessions IS 'План на день: учебные сессии, расставленные агентом с учётом нагруженности (day_loads) и дедлайнов, либо добавленные вручную.';

CREATE INDEX idx_plans_user_date
    ON planned_study_sessions (user_id, session_date);

CREATE INDEX idx_plans_assignment
    ON planned_study_sessions (assignment_id)
    WHERE assignment_id IS NOT NULL;


-- ============================================================================
-- РАЗДЕЛ 4. МОНИТОРИНГ УЧЕБНЫХ САЙТОВ
-- ============================================================================

-- Источник под наблюдением агента: LMS, сайт вуза, почта, календарь-фид.
CREATE TABLE monitored_sources (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,               -- «LMS университета»
    base_url             TEXT NOT NULL
                         CHECK (base_url ~ '^https?://'),
    source_kind          TEXT NOT NULL DEFAULT 'lms'
                         CHECK (source_kind IN ('lms','university_site','email',
                                                'calendar_feed','other')),
    auth_kind            TEXT NOT NULL DEFAULT 'none'
                         CHECK (auth_kind IN ('none','cookie','token','basic')),
    credentials_enc      TEXT,                        -- ШИФРОТЕКСТ; шифрует приложение
                         -- (KMS/ключ приложения). Открытые пароли в БД запрещены.
    parser_config        JSONB NOT NULL DEFAULT '{}'::jsonb,  -- селекторы/правила извлечения
    check_interval_hours SMALLINT NOT NULL DEFAULT 12
                         CHECK (check_interval_hours >= 1),
    last_checked_at      TIMESTAMPTZ,
    is_active            BOOLEAN NOT NULL DEFAULT TRUE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, base_url)
);

COMMENT ON TABLE  monitored_sources IS 'Учебные сайты, за которыми следит агент: где смотреть, как часто, как парсить.';
COMMENT ON COLUMN monitored_sources.credentials_enc IS 'Только шифротекст. Ключи хранятся вне БД; пароли в открытом виде не хранятся никогда.';

-- Индекс для планировщика проверок: «какие активные источники давно не проверялись»
CREATE INDEX idx_sources_due
    ON monitored_sources (last_checked_at)
    WHERE is_active;

-- Сырые элементы, собранные агентом с источников. Дедупликация — по паре
-- (source_id, external_id). Если у сайта нет устойчивого ID, приложение
-- подставляет в external_id хэш нормализованного содержимого.
CREATE TABLE scraped_items (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_id              UUID NOT NULL REFERENCES monitored_sources(id) ON DELETE CASCADE,
    external_id            TEXT NOT NULL,              -- ID на источнике (или хэш содержимого)
    item_kind              TEXT NOT NULL
                           CHECK (item_kind IN ('assignment','deadline','schedule_event',
                                                'grade','announcement')),
    title                  TEXT NOT NULL,
    url                    TEXT,
    deadline               TIMESTAMPTZ,                -- извлечённый дедлайн (если найден)
    raw_payload            JSONB NOT NULL,             -- сырой снимок (что реально распарсилось)
    extraction_confidence  NUMERIC(3,2),               -- 0.00–1.00: уверенность распознавания
    import_status          import_status NOT NULL DEFAULT 'new',
    imported_assignment_id UUID REFERENCES assignments(id) ON DELETE SET NULL,
    error_text             TEXT,                       -- причина статуса failed
    processed_at           TIMESTAMPTZ,
    first_seen_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_id)
);

COMMENT ON TABLE  scraped_items IS 'Собранные с учебных сайтов задания/дедлайны/расписание. Ничего не удаляется агентом: элементы проходят жизненный цикл new -> imported | ignored | failed.';
COMMENT ON COLUMN scraped_items.external_id IS 'Ключ дедупликации: UNIQUE (source_id, external_id). При отсутствии ID на сайте приложение подставляет хэш содержимого.';
COMMENT ON COLUMN scraped_items.extraction_confidence IS 'Уверенность LLM/парсера при извлечении. Низкая уверенность — повод показать элемент пользователю до импорта.';

CREATE INDEX idx_scraped_user_status
    ON scraped_items (user_id, import_status);

CREATE INDEX idx_scraped_source_seen
    ON scraped_items (source_id, last_seen_at DESC);


-- ============================================================================
-- РАЗДЕЛ 5. НАПОМИНАНИЯ И УТРЕННИЕ ДАЙДЖЕСТЫ
-- ============================================================================

-- Напоминания («напоминал о всяком»). Ссылка на объект — полиморфная:
-- target_kind + target_id; целостность поддерживает приложение (см. документ).
CREATE TABLE reminders (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_kind  TEXT NOT NULL
                 CHECK (target_kind IN ('assignment','schedule_event','custom')),
    target_id    UUID,                       -- полиморфная ссылка (без FK)
    title        TEXT NOT NULL,              -- текст напоминания
    remind_at    TIMESTAMPTZ NOT NULL,
    channel      TEXT NOT NULL DEFAULT 'push'
                 CHECK (channel IN ('push','telegram','email','inapp')),
    status       reminder_status NOT NULL DEFAULT 'pending',
    sent_at      TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  reminders IS 'Напоминания. Диспетчер выбирает их запросом по частичному индексу idx_reminders_due.';
COMMENT ON COLUMN reminders.target_id IS 'Полиморфная ссылка на assignment / schedule_event / произвольный объект. Внешнего ключа нет — корректность проверяет приложение.';

-- Главный запрос диспетчера: что пора отправить
CREATE INDEX idx_reminders_due
    ON reminders (remind_at)
    WHERE status = 'pending';

-- Утренний дайджест «дела на сегодня». Один на пользователя в день;
-- payload хранит снимок того, что реально показали (история).
CREATE TABLE daily_digests (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    digest_date  DATE NOT NULL,
    payload      JSONB NOT NULL,    -- снимок: занятия, дедлайны, план на день
    status       digest_status NOT NULL DEFAULT 'pending',
    sent_at      TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, digest_date)
);

COMMENT ON TABLE daily_digests IS 'Утренние оповещения «дела на сегодня». payload — снимок дайджеста на момент отправки (занятия, дедлайны, план).';


-- ============================================================================
-- РАЗДЕЛ 6. СЛУЖЕБНЫЕ ТРИГГЕРЫ: поддержка updated_at
-- ============================================================================

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_users_updated          BEFORE UPDATE ON users                 FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_agent_configs_updated  BEFORE UPDATE ON agent_configs         FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_subjects_updated       BEFORE UPDATE ON subjects              FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_assignments_updated    BEFORE UPDATE ON assignments           FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_subtasks_updated       BEFORE UPDATE ON assignment_subtasks   FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_schedule_updated       BEFORE UPDATE ON schedule_events       FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_day_loads_updated      BEFORE UPDATE ON day_loads             FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_plans_updated          BEFORE UPDATE ON planned_study_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_sources_updated        BEFORE UPDATE ON monitored_sources     FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_scraped_updated        BEFORE UPDATE ON scraped_items         FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_reminders_updated      BEFORE UPDATE ON reminders             FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_digests_updated       BEFORE UPDATE ON daily_digests          FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- ============================================================================
-- РАЗДЕЛ 7. СПРАВОЧНО: ЖИЗНЕННЫЕ ЦИКЛЫ СТАТУСОВ
-- ============================================================================
-- assignment_status : todo -> in_progress -> submitted -> done; canceled
-- plan_status       : planned -> done | moved | skipped
-- reminder_status   : pending -> sent | failed | canceled
-- digest_status     : pending -> sent | failed
-- import_status     : new -> imported | ignored | failed
--
-- Конвенция: ENUM — для замкнутых машин состояний;
--            TEXT + CHECK — для расширяемых классификаций
--            (assignment_type, event_type, source_kind, item_kind, channel...).


-- ============================================================================
-- РАЗДЕЛ 8. КОММЕНТАРИИ К ТИПАМ (справочно)
-- ============================================================================
COMMENT ON TYPE assignment_status IS 'Жизненный цикл задания: todo/in_progress/submitted/done/canceled. «Просрочено» — производное состояние, не хранится.';
COMMENT ON TYPE import_status     IS 'Жизненный цикл собранного элемента: new -> imported | ignored | failed.';


-- ============================================================================
-- КОНЕЦ СХЕМЫ
-- ============================================================================
