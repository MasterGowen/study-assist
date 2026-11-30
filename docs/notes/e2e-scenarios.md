# e2e-сценарии F4-1 (tests/e2e/f41_*)

Полные сценарии доверия v1 против реального стека: реальный PG16 (compose),
реальный HTTP (сервер, источник), реальный процесс (spawn/kill -9).
LLM и Telegram — фиксированные моки (`tests/e2e/mocks/{llm,telegram,source}.ts`):
поведение управляемо, ответы детерминированы — прогоны воспроизводимы
(«без ручных правок состояния между прогонами» — каждый тест стартует с
`TRUNCATE users CASCADE`).

Время — управляемое паттерном F2-4 (без виртуального clock в проде):
`morning_digest_at` / `planner.run_at` ставятся в «уже прошло»,
циклы запускаются ручными тиками `POST /v1/internal/cycles/:name`
(внешний триггер ADR-010, тот же механизм, что pg_cron).

## f41_full_cycle.test.ts — полный цикл доверия

источник (мок-HTTP, 3 элемента) → обход (цикл `monitor`) →
подтверждение 2 шт. (1 через БОТА: inline-кнопка «Импорт» в Telegram
→ callback_query → `ImportService.confirm`; 1 через WEB:
`POST /v1/scraped/:id {decision: import}`) → задания →
утренний план (дет-черновик + мок-LLM-подстройка, no-op-патч:
валидация патча ADR-015, финал = черновик) → дайджест
(идемпотентно, LLM-текст) → напоминание по дедлайну
(с тихими часами: `remind_at` сдвигается до конца окна, отправки нет)
→ статус (`GET /v1/status` + `/status` в боте).

Контракты/ADR, которые гарантирует сценарий:

- ADR-004 (мониторинг): извлечение → `scraped_items` (упсерт по
  `external_id`); автоимпорт ТОЛЬКО при `monitoring.auto_import=true`
  и `confidence >= 0.9`, иначе очередь подтверждения
  (notifications + inline-кнопки, F2-3); `extract_error` — элементы
  не создаются (принцип 6).
- ADR-010 (рантайм): циклы — `agent_runs` (running→ok/error),
  advisory-лок, `recoverInFlight`; ручной тик = внешний триггер.
- ADR-015 (гибрид-планировщик): LLM-патч строго валидируется
  (бюджет/ссылки/диапазоны); сбой → черновик без изменений.
- ADR-001 п.8 (TZ): календарные даты — в `users.timezone`;
  тихие часы — в TZ пользователя.
- F2-4 (дайджест/напоминания): дайджест — одна строка в день
  (идемпотентность), план в payload; напоминания — Outbox-доставка,
  тихие часы сдвигают `remind_at`.
- F3-1 (бот как клиент): `/start` — линковка, `/status` — сводка
  `StatusService`, inline-подтверждения — тот же контракт, что
  `POST /v1/scraped/:id`.

## f41_schedule.test.ts — расписание через публичные контракты

Дублирует F1-3, но только через HTTP §5 (то, что используют web-UI
и бот): создание слота → материализованные экземпляры;
отмена (`exception_kind=cancelled`) → экземпляр остаётся СТРОКОЙ со
`status='canceled'` (контракт ADR-002 «отменённая пара = строка, а не
отсутствие») и виден в `GET /v1/schedule/exceptions`; перенос
(`moved`) → старый `moved` + новый `planned` на `new_start/new_end`;
смена `valid_to` → экземпляры после даты исчезают (reconcile в той же
транзакции мутации, §3.3.1). Глубинная семантика Reconciler
(идемпотентность reconcileAll, TZ-границы повестки) — в
`tests/integration/calendar.test.ts` (F1-3).

## f41_restart.test.ts — идемпотентность рестарта (kill -9)

Реальный процесс (`spawn tsx src/server.ts`, своя процессная группа —
`kill -9` группы; паттерн `tests/integration/workers.test.ts`):
цикл `monitor` запущен с `delayMs` (run `running`) → kill -9 ВО ВРЕМЯ
цикла → рестарт → `recoverInFlight` при старте (критерий F2-1 №2):
нет строк `agent_runs` со статусом `running` (остатки → `error`).
Повторные обходы: те же `external_id` → UPSERT `scraped_items`,
`calendar_events` (unique `(slot_id, starts_at)`, ADR-002),
`daily_digests` (unique `user_id+digest_date`) и `notifications`
без дублей — счётчики таблиц не меняются.

## f41_degradation.test.ts — деградации, процесс жив

- LLM-даун (мок возвращает 500; `LLMAdapter` — 3 попытки,
  ADR-007): `monitor` → `last_status='extract_error'`, 0 элементов
  (принцип 6); `plan` → финал = дет-черновик, LLM-сбой в аудите
  `llm_call` (ADR-015); `digest` → шаблонный текст (fallback F2-4).
- Telegram-даун (контракт F2-3): Bot API 500 (транзиентный сбой)
  → уведомление возвращается в `pending` (повтор по backoff цикла
  dispatch); Bot API 400 (перманентный сбой чата) → уведомление
  `failed` (повтор бессмыслен). Процесс жив на всех этапах
  (health 200, нет неуправляемых сбоев — бот-поллинг и воркеры
  глотают ошибки доставки).

## Запуск

```sh
npx vitest run tests/e2e/f41_full_cycle.test.ts tests/e2e/f41_schedule.test.ts \
  tests/e2e/f41_restart.test.ts tests/e2e/f41_degradation.test.ts
```

f41-сценарии не требуют `npm run build:web` (web-UI не участвует) и
браузера. `npm run build:web` + `npx vitest run tests/e2e` — для полного
e2e-пакета (включая F3-2 PWA).

Стек: PG (compose) должен быть поднят. LLM/Telegram/источник — локальные
моки, внешняя сеть не нужна. restart-сценарий поднимает реальный процесс
(`tsx src/server.ts`) на случайном порту — других процессов не трогает.
