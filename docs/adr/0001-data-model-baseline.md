# ADR-001. Базис модели данных: гибрид DDL ai_02 и сильных мест ai_01

**Статус:** принято
**Дата:** 2026-11-23
**Контекст:** существуют две альтернативные модели данных (ai_01: 12 таблиц, PG 13+, не проверена на живой БД; ai_02: 27 таблиц, PG 15+, DDL и smoke-тест проверены на PostgreSQL 16). Ни одна не закрывает все 8 требований продукта (см. docs/architecture.md §2.2). Силы версий не пересекаются: ai_01 — доверительный контур мониторинга и дайджеста; ai_02 — операционный контур (аудит, доставки, история переходов, plan-vs-fact, повторение, изоляция секретов).
**Решение:** базис — DDL ai_02 с обязательными изменениями:
1. Добавить `scraped_items` (сырой слой мониторинга): дедупликация `UNIQUE (source_id, external_id)`, `extraction_confidence`, `raw_payload`, `error_text`, жизненный цикл `import_status: new → imported | ignored | failed`, связь `imported_assignment_id`. Снять `UNIQUE (source_id, external_id)` с `assignments` — дедупликация живёт на сыром слое.
2. Добавить `daily_digests`: `UNIQUE (user_id, digest_date)`, payload-снимок дня, статусы `pending/sent/failed`. Digest-builder идемпотентен по UNIQUE.
3. Убрать `'overdue'` из `assignment_status` — «просрочено» вычисляется (ADR-003). Целевой статусный набор: `todo, in_progress, submitted, done, graded, canceled`.
4. Контракт материализации расписания: `calendar_events.slot_id` (nullable FK на `schedule_slots`), `UNIQUE (slot_id, starts_at)` для экземпляров из сетки; reconciliation-воркер (ADR-002).
5. Убрать поле `rrule` из `schedule_slots` и `calendar_events` из MVP.
6. Убрать `focus_score` из `study_sessions` (спекуляция); остальное оставить — plan-vs-fact сердце требования №5.
7. Удалить `CREATE EXTENSION pgcrypto` (gen_random_uuid() в core с PG 13), `pg_trgm` и GIN-индексы, `material_chunks`/`embedding` (ADR-009) из MVP.
8. `v_today_agenda` — сервисный срез с границами дня по `users.timezone`, не представление; `v_course_progress` — с вычисленным overdue.
Итог: 28 таблиц + 2 представления.
**Последствия:** минимальный diff от единственного проверенного артефакта; все 8 требований покрыты (таблица соответствия — docs/architecture.md §2.2); целевой DDL — отдельная рабочая задача с smoke-тестом на живом PG (идемпотентность материализации, дедупликация).
**Рассмотренные альтернативы:** базис ai_01 (нужно добавить 10+ таблиц операционного контура при том же результате); третья модель с нуля (стоимость + отсутствие проверенной базы).
