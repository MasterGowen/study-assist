# web/ — Web PWA (F3-2)

Vanilla-TypeScript SPA без фреймворка (стек зафиксирован первым коммитом
модуля F3-2): hash-роутинг, DOM-рендер, esbuild-сборка. PWA-обвязка —
минимальная (manifest + service worker; офлайн-сценарии не требуются —
ADR-011). Auth — `PERSONAL_TOKEN` (F0-3). Отображение дат — в
`users.timezone` (ADR-001 п.8); только контракты API §5, прямых обращений
в БД нет.

## Запуск

```sh
npm run build:web   # web/src/main.ts -> web/dist/assets/main.<hash>.js
npm start           # или docker compose up app — сервер сам раздаёт web/dist
```

Сервер раздаёт собранный клиент из `web/dist` (src/api/static.ts):
`/`, `/index.html`, `/manifest.webmanifest`, `/sw.js`, `/icons/*`,
`/assets/*` (immutable, content-hash); `/v1/*` — API. `web/dist` не
коммитится (gitignore); для `docker compose build` сначала выполните
`npm run build:web` (контекст сборки включает готовый dist).

Тесты: `npx vitest run tests/unit/web_date.test.ts` (client-утилиты дат)
и `npx vitest run tests/e2e/web.test.ts` (playwright-core + ms-playwright
chromium, 7 страниц против поднятого бэкенда).

## Страницы ↔ endpoints

| Страница (hash) | Контракты §5 |
|---|---|
| календарь `#/calendar` | `GET /v1/calendar?from&to` (месяц/неделя/день), `GET/POST/PATCH/DELETE /v1/schedule/slots(/:id)`, `GET/POST/PATCH/DELETE /v1/schedule/exceptions(/:id)`, `GET/POST /v1/courses` |
| задания `#/assignments` | `GET /v1/assignments` (overdue, фильтры status/course), `POST /v1/assignments`, `PATCH /v1/assignments/:id` (статус-машина), `POST /v1/assignments/:id/subtasks` + PATCH подзадач, история — `GET /v1/assignments/:id` (progress) |
| план на день `#/plan` | `GET /v1/plans?period=`, `PATCH /v1/plans/:id/items/:iid` (done/skipped/moved) |
| источники `#/sources` | `GET/POST /v1/sources`, `POST /v1/sources/:id/check`, `POST /v1/sources/:id/credentials`, `DELETE /v1/sources/:id`, очередь подтверждений `GET /v1/scraped?status=new` + `POST /v1/scraped/:id` (import/ignore) |
| материалы `#/materials` | `GET /v1/materials` (фильтры course_id/kind/q), `POST /v1/materials` (multipart: title/kind/tags/file), `DELETE /v1/materials/:id`, `GET /v1/materials/:id/file` (download) |
| настройки `#/settings` | `GET/PATCH /v1/notification-settings` (digest/тихие часы), `GET /v1/agents/self/features` + PATCH (функции агента), `PATCH /v1/day-capacity/:date` (ёмкость дня), имя агента — `PATCH /v1/agents/self` |
| статус `#/status` | `GET /v1/status` (F2-5: AgentStatus, расход LLM) |

Оболочка: `GET /v1/auth/token` (проверка PERSONAL_TOKEN), `GET /v1/me`,
live — `GET /v1/ws` (WebSocket).

## Live-обновления (WS)

События `/v1/ws`: `hello`, `notification` (тост), `scraped` (бейдж
очереди подтверждений), `agenda` (reason `schedule`/`plan` —
перечитывание текущей страницы с debounce 500 мс; pending-ре-рендер
отменяется при взаимодействии пользователя, чтобы не срывать
незавершённое действие). Мутации slots/exceptions/plans триггерят
`agenda` на сервере (src/api/routes/schedule.ts, plans.ts) — календарь
отражает правку слота (reconcile) без ручного обновления.

## Структура

```
web/
├── index.html      # app shell (auth-экран, layout, nav, view)
├── sw.js           # service worker: /assets cache-first, навигации network-first, /v1 мимо кэша
├── manifest.webmanifest, icons/
├── tsconfig.json   # DOM lib, Bundler, noEmit
└── src/
    ├── main.ts     # auth, hash-роутер, WS, сериализация рендеров
    ├── api.ts      # fetch-клиент (Bearer PERSONAL_TOKEN, ApiClientError)
    ├── date.ts     # date/TZ-утилиты (чистые; unit — tests/unit/web_date.test.ts)
    ├── util.ts     # DOM-помощники (el/toast) + фасад date.ts
    └── pages/      # calendar, assignments, plan, sources, materials, settings, status
```
