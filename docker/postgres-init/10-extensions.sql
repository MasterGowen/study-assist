-- ============================================================================
-- tech spec §6 шаг 1: CREATE EXTENSION pg_cron в init-скрипте postgres.
--
-- ГАРД: pg_cron — отдельный модуль, в СТАНДАРТНом образе postgres:16 его НЕТ.
-- Если модуль доступен в образе (кастомный/встроенный) — расширение создаётся.
-- Иначе — предупреждение: в офлайн-окружении все циклы агента ведут
-- in-process таймеры (тех-спецификация допускает «pg_cron ИЛИ/ИЛИ in-process
-- timers», §3.2 WorkerRuntime). Переход на pg_cron — только замена
-- расписания (обработчики циклов не меняются, см. F2-1 internal-endpoint).
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
    RAISE NOTICE 'pg_cron: created';
  ELSE
    RAISE WARNING 'pg_cron: not available in this image — using in-process timers for agent cycles';
  END IF;
END $$;
