# ADR — Architecture Decision Records

Статусы: принято (16). Датировка — 2026-11-23. Основа — `docs/architecture.md`
(сравнение моделей данных, целевая архитектура, риски).

Контекст реализации: `docs/01_tech_spec_v1.md` (схемы, интерфейсы, ENV,
API — контракты, которые ADR-ы фиксируют) и `docs/01_backlog_v1.md`
(бэклог v1: каждая задача ссылается на свои ADR). Exit-criteria v1 —
ADR-016 (4-недельный soak после деплоя; деплой и runbook — F4-2,
`README.md` «Runbook (v1)»).

| № | ADR | Статус |
|---|---|---|
| 001 | [Базис модели данных: гибрид DDL ai_02 + сильные места ai_01](0001-data-model-baseline.md) | принято |
| 002 | [Расписание: slots + exceptions, материализованные экземпляры](0002-schedule-representation.md) | принято |
| 003 | [Статусы заданий: «просрочено» вычисляется](0003-assignment-status-semantics.md) | принято |
| 004 | [Мониторинг: http + LLM-извлечение, двухслойный импорт](0004-monitoring-pipeline.md) | принято |
| 005 | [Один агент на пользователя в MVP](0005-one-agent-per-user.md) | принято |
| 006 | [Каталог функций агента: features + настройки per-функция](0006-feature-catalog.md) | принято |
| 007 | [LLM-стек: OpenAI-compatible + ollama, два класса нагрузки](0007-llm-stack.md) | принято |
| 008 | [RLS: не включаем в v1 (единоличная инстанция)](0008-rls-deferred.md) | принято |
| 009 | [RAG/pgvector: отложить](0009-rag-deferred.md) | принято |
| 010 | [Очередь: PostgreSQL-нативная, воркеры в одном процессе](0010-agent-runtime-queue.md) | принято |
| 011 | [Клиенты и каналы: Telegram-бот + минимальный web PWA](0011-clients-and-channels.md) | принято |
| 012 | [PostgreSQL 16](0012-postgres-version.md) | принято |
| 013 | [Файлы: локальный том, S3 — точка расширения](0013-file-storage.md) | принято |
| 014 | [Стек и деплой: TypeScript, один процесс, Docker Compose](0014-tech-stack-deploy.md) | принято |
| 015 | [Планировщик: детерминированный черновик + LLM-подстройка](0015-hybrid-planner.md) | принято |
| 016 | [Scope v1 (MVP)](0016-mvp-scope.md) | принято |

## Связь с ответами владельца (2026-11-23)

- «любые сайты, http + curl + ИИ» → ADR-004
- «openai-compatible api + ollama» → ADR-007
- «клиенты — реши сам» → ADR-011
- «scope — хз» → ADR-016
- «инфра как opencode, но проще, персональный» → ADR-010, 012, 013, 014, 016
- ответы на вопросы сессии (один пользователь, гибридный планнер, язык — TS по решению архитектора) → ADR-005, 008, 014, 015

## Открытые (не блокирующие v1)

1. Порог `extraction_confidence` для автоимпорта — калибруется на реальных источниках (ADR-004).
2. Кто создаёт карточки повторения, когда фича `review` включится (ADR-016).
3. Ретеншн-политики `scraped_items.raw_payload`, `notifications`, `agent_actions` (до partitioning — при росте).
