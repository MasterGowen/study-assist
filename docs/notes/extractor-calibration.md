# F2-6: калибровка извлечения на реальных источниках

Статус: **офлайн-часть закрыта** (лимиты и пороги зафиксированы в
конфиге, промпт усилен, классы ошибок задокументированы). Часть
«на реальных источниках владельца» (критерий «≥ 90 % на выборке ≥ 20»)
не выполнялась: офлайн-окружение без доступа к источникам владельца и
без LLM-модели для extraction (локальный ollama — только
nomic-embed-text). Ручная проверка по процедуре ниже — при появлении
доступа.

## Зафиксированные значения (дефолты)

| Параметр | Значение | Где |
|---|---|---|
| `auto_import_threshold` | **0.9** | `ImportService.autoImportPolicy` (src/services/monitoring/import.ts) — дефолт, если в `agents.settings.monitoring.auto_import_threshold` нет числа. Диапазон доверия: 0.8–0.95; ниже 0.8 — рост ложных автоимпортов, выше 0.95 — почти всё в подтверждение |
| `EXTRACTION_MAX_RAW_CHARS` | **60 000** символов | ENV (src/config.ts `extractionMaxRawChars`), override на источник — `sources.parser_config.max_raw_chars` (число > 0). ~15k токенов для llama3.1:8b с выходом 4096 — запас под длинную промпт-рамку |
| Выкидываемые блоки | `script`, `style`, `noscript`, `nav`, `footer` | `JUNK_TAG_RE` в `prepareRawText` (src/llm/prompts/extractor.ts). `<main>`/`<article>`/таблицы НЕ трогаем |
| Обрезка | по символам + маркер `…[обрезано: N символов]` | LLM видит маркер и не «додумывает» обрезанную часть (строка в промпте) |
| Даты | `today` (YYYY-MM-DD) передаётся в промпт | относительные даты («завтра», «через 3 дня») LLM пересчитывает в ISO-8601; без однозначного пересчёта deadline не выставляется |

## Порядок подготовки raw-текста (детерминированный, без LLM)

1. `prepareRawText(raw, maxChars)`: выкидывает мусорные блоки →
   схлопывает `[ \t]+` → 1 пробел, 3+ пустых строки → 1 → trim.
2. Если осталось > maxChars — `slice(0, maxChars)` + маркер.
3. Промпт: `buildExtractionPrompt(parser_config, prepared, today)`.

Точка вызова — одна: `Extractor.extract` (src/services/monitoring/
extractor.ts), лимит приходит из config через
`createMonitorWorker` (scheduler.ts).

## Классы ошибок, которые экстрактор НЕ умеет (видно по confidence / last_status)

| Класс | Признак в данных |
|---|---|
| JS-рендер (SPA-LMS без SSR) | fetch успешен (`last_status='ok'`), элементов 0 или `confidence` 0.2–0.4 на «обёрточных» заголовках страницы; в raw — корневой `<div id="app">` без контента |
| Бинарные/PDF-ответы | `fetch: HTTP 200`, в raw — управляющие символы; `parseExtraction`/LLM отвечает мусором → `extract_error`, `confidence` низкие |
| OAuth-только LMS (без cookie) | `fetch: HTTP 401` после ретраев → `last_status='error: fetch: HTTP 401'`, источник молчит |
| Пагинация «пока не всё» | элементы есть, но `count` стабильно малый; видно по `agent_actions monitor` — `items_found` не растёт |
| Даты без года / региональный формат | `deadline` отсутствует при видимой дате или `confidence` 0.5–0.7 у элемента с датой — LLM не уверен в пересчёте; лечить подсказкой `parser_config` (пример формата) |
| Двойные источники-дубли (RSS + сайт) | `scraped_items` с одинаковыми `title`/`body` с разных `source_id`; дедуп только внутри источника (UNIQUE source_id, external_id/hash) — меж-источник вне v1 |

## Ручная процедура спайка (при доступе к источникам владельца)

1. Настроить 2–3 источника: `POST /v1/sources` (url, `parser_config`
   с курс-хинтами и форматом дат; `max_raw_chars` при больших
   страницах).
2. Прогнать: `POST /v1/internal/cycles/monitor` (×N до накопления).
3. Сборка выборки ≥ 20: `scraped_items` (сверить title/dates с
   сайтом вручную), `agent_actions` (`extract_failed`, `llm_call` —
   расход), `sources.last_status`.
4. Подбор порога: доля `confidence ≥ T`, корректных по сверке;
   зафиксировать в `agents.settings.monitoring.auto_import_threshold`
   (`PATCH` API агента) и обновить таблицу выше.
5. При систематическом классе ошибки — добавить строку в таблицу
   «Классы ошибок» и, при необходимости, строку-подсказку в промпт.
