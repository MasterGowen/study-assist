/**
 * src/llm/prompts/extractor.ts — контракт Extractor (tech spec §3.2, ADR-004).
 *
 * `extract(raw, parserConfig)` -> LLM (профиль extraction, temperature 0)
 * -> строгий JSON-массив ExtractedItem[]. `parser_config` источника —
 * подсказки (что искать, формат дат, курс/предмет). Выход с валидацией
 * схемы; невалидный JSON/схема -> ExtractorError (agent_actions
 * 'extract_failed', элементы НЕ создаются — принцип 6).
 *
 * external_id: LLM выставляет, только если устойчивый идентификатор
 * виден в содержимом (id задания на странице/в URL); иначе поле
 * отсутствует -> stable hashContent (body || title) на слое persist.
 */

export const EXTRACTED_KINDS = ["assignment", "deadline", "schedule_event", "grade", "announcement"] as const;
export type ExtractedKind = (typeof EXTRACTED_KINDS)[number];

export interface WeekPattern {
  /** Дни недели 1..7 (1=Пн). */
  weekdays: number[];
  start_time: string; // "HH:MM"
  end_time: string; // "HH:MM"
  location?: string | null;
  kind?: "lecture" | "seminar" | "lab";
}

export interface ExtractedItem {
  item_kind: ExtractedKind;
  title: string;
  external_id?: string | null;
  url: string | null;
  /** ISO-8601, если дедлайн извлечён. */
  deadline?: string | null;
  course_hint?: string | null;
  /** Только для item_kind='schedule_event'. */
  week_pattern?: WeekPattern | null;
  estimated_hours?: number | null;
  /** Только для item_kind='grade': числовая оценка (обязательно). */
  score?: number | null;
  /** Уверенность 0..1 (обязательно). */
  confidence: number;
  /** Фрагмент содержимого элемента (для хэша, если external_id нет). */
  body?: string | null;
}

export class ExtractorError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "ExtractorError";
  }
}

/** Промпт извлечения (§3.2): роль + parser_config-подсказки + raw-текст.
 * `today` (YYYY-MM-DD, F2-6): позволяет LLM пересчитать относительные даты
 * («завтра», «через 3 дня») в ISO-8601. */
export function buildExtractionPrompt(
  parserConfig: Record<string, unknown> | null | undefined,
  rawText: string,
  today?: string,
): string {
  const hints =
    parserConfig && Object.keys(parserConfig).length > 0 ? JSON.stringify(parserConfig) : "(без подсказок)";
  const lines = [
    "Ты — извлекатель учебных элементов из содержимого источника (LMS, сайт кафедры, RSS, API).",
    "Верни СТРОГО валидный JSON-массив без пояснений, без markdown, без комментариев.",
    "Каждый элемент: {item_kind, title, confidence, ...}.",
    "item_kind одно из: assignment (задано/домашка), deadline (дедлайн без задания), schedule_event (занятие/расписание), grade (оценка), announcement (объявление).",
    "Поля (если извлечены): external_id (устойчивый ID элемента на источнике, ТОЛЬКО если явно виден в содержимом), url, deadline (ISO-8601), course_hint, estimated_hours (число часов), body (короткий фрагмент содержимого элемента).",
    "Для grade обязателен score — числовая оценка.",
    "Для schedule_event обязателен week_pattern: {weekdays: [1..7, 1=Пн], start_time: 'HH:MM', end_time: 'HH:MM', location?, kind?}.",
    "Если содержимое обрезано (маркер «[обрезано]»), не додумывай элементы из отсутствующей части.",
  ];
  if (today) {
    lines.push(`Сегодня: ${today}. Относительные даты в содержимом («завтра», «через 3 дня», «до пятницы») пересчитывай в ISO-8601 от этой даты; без однозначного пересчёта поле deadline не выставляй.`);
  }
  lines.push("confidence — число 0..1: уверенность, что элемент реально существует и поля извлечены верно. Если элементов нет — верни пустой массив [].");
  lines.push(`Подсказки parser_config источника: ${hints}`);
  lines.push("--- СОДЕРЖИМОЕ ИСТОЧНИКА ---");
  lines.push(rawText);
  return lines.join("\n");
}

// ---------------- подготовка raw-текста (F2-6: лимиты входа LLM) ----------------

/**
 * Мусорные HTML-блоки: навигация/подвалы/служебное (F2-6 п.3 — «что
 * выкидывать: навигацию/подвалы»). Консервативный набор: content-блоки
 * <main>/<article> НЕ трогаем.
 */
const JUNK_TAG_RE = /<(script|style|noscript|nav|footer)\b[\s\S]*?<\/\1\s*>/gi;

/**
 * Обрезка raw-текста до входа в LLM (F2-6 п.3): детерминированная,
 * без LLM. (1) выкидывает мусор (см. JUNK_TAG_RE); (2) схлопывает
 * пробельные пустоты (HTML-индентация, множественные переносы);
 * (3) обрезает по maxChars с маркером, чтобы LLM знала об урезании.
 * Для JSON/RSS (без тегов) — фактически только схлопывание и обрезка.
 */
export function prepareRawText(rawText: string, maxChars: number): string {
  let text = rawText.replace(JUNK_TAG_RE, " ");
  text = text.replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
  if (text.length <= maxChars) return text;
  const dropped = text.length - maxChars;
  return text.slice(0, maxChars) + `\n…[обрезано: ${dropped} символов]`;
}

/**
 * Разрешение лимита обрезки: parser_config.max_raw_chars (число > 0)
 * переопределяет глобальный default (F2-6 п.3: «по parser_config»).
 */
export function resolveMaxRawChars(
  parserConfig: Record<string, unknown> | null | undefined,
  defaultMax: number,
): number {
  const v = parserConfig?.["max_raw_chars"];
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
  return defaultMax;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Строгая валидация распарсенного LLM-ответа -> ExtractedItem[].
 * Бросает ExtractorError при любой невалидности (элементы не создаются).
 */
export function parseExtraction(value: unknown): ExtractedItem[] {
  if (!Array.isArray(value)) throw new ExtractorError(`extract: expected JSON array, got ${typeof value}`);
  return value.map((raw, i) => {
    if (!isRecord(raw)) throw new ExtractorError(`extract: item[${i}] is not an object`);
    const kind = raw["item_kind"];
    if (typeof kind !== "string" || !(EXTRACTED_KINDS as readonly string[]).includes(kind)) {
      throw new ExtractorError(`extract: item[${i}].item_kind invalid: ${String(kind)}`);
    }
    const title = raw["title"];
    if (typeof title !== "string" || title.trim().length === 0) {
      throw new ExtractorError(`extract: item[${i}].title missing`);
    }
    const confidence = raw["confidence"];
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new ExtractorError(`extract: item[${i}].confidence must be number 0..1`);
    }
    const item: ExtractedItem = {
      item_kind: kind as ExtractedKind,
      title: title.trim(),
      external_id: typeof raw["external_id"] === "string" && raw["external_id"].length > 0 ? raw["external_id"] : null,
      url: typeof raw["url"] === "string" ? raw["url"] : null,
      deadline: null,
      course_hint: typeof raw["course_hint"] === "string" ? raw["course_hint"] : null,
      week_pattern: null,
      estimated_hours: typeof raw["estimated_hours"] === "number" && Number.isFinite(raw["estimated_hours"]) ? raw["estimated_hours"] : null,
      score: null,
      confidence,
      body: typeof raw["body"] === "string" ? raw["body"] : null,
    };
    if (raw["deadline"] != null) {
      if (typeof raw["deadline"] !== "string" || Number.isNaN(Date.parse(raw["deadline"]))) {
        throw new ExtractorError(`extract: item[${i}].deadline is not ISO-8601`);
      }
      item.deadline = new Date(raw["deadline"]).toISOString();
    }
    if (raw["week_pattern"] != null) {
      const wp = raw["week_pattern"];
      if (!isRecord(wp)) throw new ExtractorError(`extract: item[${i}].week_pattern is not an object`);
      const weekdays = Array.isArray(wp["weekdays"])
        ? (wp["weekdays"] as unknown[]).map((d) => (typeof d === "number" && Number.isInteger(d) && d >= 1 && d <= 7 ? d : NaN))
        : [];
      if (weekdays.length === 0 || weekdays.some((d) => Number.isNaN(d))) {
        throw new ExtractorError(`extract: item[${i}].week_pattern.weekdays must be non-empty [1..7]`);
      }
      const tm = (v: unknown): string => {
        if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new ExtractorError(`extract: item[${i}].week_pattern time invalid`);
        return v;
      };
      item.week_pattern = {
        weekdays,
        start_time: tm(wp["start_time"]),
        end_time: tm(wp["end_time"]),
        location: typeof wp["location"] === "string" ? wp["location"] : null,
        kind: wp["kind"] === "lecture" || wp["kind"] === "seminar" || wp["kind"] === "lab" ? wp["kind"] : "lecture",
      };
    }
    if (raw["score"] != null) {
      if (typeof raw["score"] !== "number" || !Number.isFinite(raw["score"]) || raw["score"] < 0) {
        throw new ExtractorError(`extract: item[${i}].score must be a number >= 0`);
      }
      item.score = raw["score"];
    }
    if (item.item_kind === "grade" && item.score == null) {
      throw new ExtractorError(`extract: item[${i}] grade requires score`);
    }
    if (item.item_kind === "schedule_event" && !item.week_pattern) {
      throw new ExtractorError(`extract: item[${i}] schedule_event requires week_pattern`);
    }
    return item;
  });
}
