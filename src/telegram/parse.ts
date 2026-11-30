/**
 * src/telegram/parse.ts — F3-1: разбор `/add <текст>` и аргументов дат.
 *
 * parseAddText: заголовок + дедлайн из свободного текста.
 *   1. LLM (профиль generation, opts.llm) — при наличии: промпт требует
 *      JSON {title, deadline ISO|null}; невалидный/сбойный ответ ->
 *      fallback (деградация, принцип LLM-сбоев F2-4);
 *   2. локальный детерминированный парсер (без LLM — офлайн):
 *      «завтра», «послезавтра», «через N дней», «через неделю»,
 *      «сегодня», dd.mm[.yyyy], ISO yyyy-mm-dd, «15 декабря [год]»,
 *      время «18:30». Дата без года — следующее вхождение.
 *      Дедлайн без явного времени — 23:59 в TZ (конец дня).
 *
 * parseDateArg: аргумент команды (/tasks [deadline]) — только
 * абсолютные даты (ISO / dd.mm[.yyyy] / «15 декабря»); мусор -> null.
 */
import { addDays, dateStrOf, wallClockToUtc } from "../core/timezones.js";

export interface ParsedAdd {
  title: string;
  deadline: Date | null;
}

/** ЛLM-обёртка: промпт -> сырой текст ответа (tests: mock). */
export type LlmTextParser = (prompt: string) => Promise<string>;

const RU_MONTHS: Array<[string, number]> = [
  ["январ", 1], ["феврал", 2], ["март", 3], ["апрел", 4], ["ма", 5],
  ["июн", 6], ["июл", 7], ["август", 8], ["сентябр", 9], ["октябр", 10],
  ["ноябр", 11], ["декабр", 12],
];

function buildAddParsePrompt(raw: string, today: string): string {
  return [
    "Извлеки из текста ручное задание: название и дедлайн.",
    "Сегодня: " + today + ". Относительные даты («завтра», «через 3 дня») пересчитывай от этой даты.",
    'Верни СТРОГО JSON: {"title": "<название>", "deadline": "<ISO-8601>" | null}.',
    "Без пояснений, без markdown. Если дедлина нет — null.",
    "--- ТЕКСТ ---",
    raw,
  ].join("\n");
}

/**
 * Локальный разбор /add-текста (детерминированный, без LLM).
 * Чистая функция: now/tz — инъекция (unit-тесты).
 */
export function parseAddLocally(raw: string, now: Date, tz: string): ParsedAdd {
  let text = raw;
  let dayStr: string | null = null; // TZ-день дедлайна
  let deadline: Date | null = null;
  const today = dateStrOf(now, tz);
  const setDay = (days: number): void => {
    dayStr = addDays(today, days);
    deadline = wallClockToUtc(dayStr, "23:59:00", tz);
  };

  // 1. относительные даты (приоритет: самые специфичные)
  let matched: RegExpMatchArray | null;
  if ((matched = text.match(/через\s+(\d+)\s*(?:день|дня|дней|дн\.|сутки|суток)?/i))) {
    setDay(Number.parseInt(matched[1]!, 10));
    text = text.replace(matched[0], " ");
  } else if (/через\s+(?:недел\w*)/i.test(text)) {
    setDay(7);
    text = text.replace(/через\s+(?:недел\w*)/i, " ");
  } else if (/послезавтра/i.test(text)) {
    setDay(2);
    text = text.replace(/послезавтра/i, " ");
  } else if (/завтра/i.test(text)) {
    setDay(1);
    text = text.replace(/завтра/i, " ");
  } else if (/сегодня/i.test(text)) {
    setDay(0);
    text = text.replace(/сегодня/i, " ");
  }

  // 2. абсолютные даты (если относительных не было)
  if (!deadline) {
    let y: number | null = null;
    let mo: number | null = null;
    let d: number | null = null;
    let span = "";
    const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/);
    const dotted = text.match(/(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/);
    const named = text.match(/(\d{1,2})\s*(?:-\s*)?(?:го)?\s+([а-яё]+)/i);
    if (iso) {
      y = Number.parseInt(iso[1]!, 10);
      mo = Number.parseInt(iso[2]!, 10);
      d = Number.parseInt(iso[3]!, 10);
      span = iso[0];
    } else if (dotted) {
      d = Number.parseInt(dotted[1]!, 10);
      mo = Number.parseInt(dotted[2]!, 10);
      y = dotted[3] ? Number.parseInt(dotted[3]!, 10) : null;
      if (y !== null && y < 100) y += 2000;
      span = dotted[0];
    } else if (named) {
      const day = Number.parseInt(named[1]!, 10);
      const monthHit = RU_MONTHS.find(([pfx]) => named![2]!.toLowerCase().startsWith(pfx));
      if (monthHit && day >= 1 && day <= 31) {
        d = day;
        mo = monthHit[1];
        span = named[0];
      }
    }
    if (mo !== null && d !== null && mo >= 1 && mo <= 12) {
      const nowY = now.getUTCFullYear();
      let cand: Date;
      if (y === null) {
        // без года — ближайшее вхождение (текущий или следующий год)
        cand = new Date(Date.UTC(nowY, mo - 1, d));
        const ref = new Date(Date.UTC(nowY, now.getUTCMonth(), now.getUTCDate()));
        if (cand < ref) cand = new Date(Date.UTC(nowY + 1, mo - 1, d));
      } else {
        cand = new Date(Date.UTC(y, mo - 1, d));
      }
      if (!Number.isNaN(cand.getTime())) {
        dayStr = cand.toISOString().slice(0, 10);
        deadline = wallClockToUtc(dayStr, "23:59:00", tz);
        if (span) text = text.replace(span, " ");
      }
    }
  }

  // 3. время (HH:MM) — переопределяет 23:59 (день — TZ-день дедлайна)
  if (deadline && dayStr) {
    const t = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (t) {
      deadline = wallClockToUtc(dayStr, `${t[1]!.padStart(2, "0")}:${t[2]!}:00`, tz);
      text = text.replace(t[0]!, " ");
    }
  }

  // 4. служебные слова дедлайна вырезаем из заголовка
  // (JS \b не учитывает кириллицу — фильтрация по токенам);
  // после вырезания даты/слов остаётся висячая пунктуация — срезаем.
  const title = text
    .split(/\s+/)
    .filter((w) => !/^[«»"']*(дедлайн|deadline|до|в)[«»"']*$/i.test(w))
    .join(" ")
    .replace(/[«»"']/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[,.\s]+|[,.\s]+$/g, "")
    .trim();
  return { title, deadline };
}

/**
 * /add-разбор: LLM (если задан) с деградацией на локальный парсер.
 */
export async function parseAddText(
  raw: string,
  opts: { llm?: LlmTextParser; now?: Date; tz?: string } = {},
): Promise<ParsedAdd> {
  const now = opts.now ?? new Date();
  const tz = opts.tz ?? "UTC";
  if (opts.llm) {
    try {
      const out = await opts.llm(buildAddParsePrompt(raw, dateStrOf(now, tz)));
      const j = JSON.parse(out) as { title?: unknown; deadline?: unknown };
      const title = typeof j.title === "string" && j.title.trim().length > 0 ? j.title.trim() : null;
      let deadline: Date | null = null;
      if (j.deadline != null) {
        if (typeof j.deadline !== "string" || Number.isNaN(Date.parse(j.deadline))) {
          throw new Error("deadline не ISO-8601");
        }
        deadline = new Date(j.deadline);
      }
      if (title) return { title, deadline };
    } catch {
      // невалидный ответ/сбой LLM -> локальный fallback (деградация)
    }
  }
  return parseAddLocally(raw, now, tz);
}

/** Аргумент-дата команд (/tasks [deadline]): только абсолютные даты. */
export function parseDateArg(arg: string, now: Date, tz: string): Date | null {
  const iso = arg.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dotted = arg.match(/^(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?$/);
  const named = arg.match(/^(\d{1,2})\s*(?:-\s*)?(?:го)?\s+([а-яё]+)$/i);
  let y: number | null = null;
  let mo: number | null = null;
  let d: number | null = null;
  if (iso) {
    y = Number.parseInt(iso[1]!, 10);
    mo = Number.parseInt(iso[2]!, 10);
    d = Number.parseInt(iso[3]!, 10);
  } else if (dotted) {
    d = Number.parseInt(dotted[1]!, 10);
    mo = Number.parseInt(dotted[2]!, 10);
    y = dotted[3] ? Number.parseInt(dotted[3]!, 10) : null;
    if (y !== null && y < 100) y += 2000;
  } else if (named) {
    const day = Number.parseInt(named[1]!, 10);
    const monthHit = RU_MONTHS.find(([pfx]) => named![2]!.toLowerCase().startsWith(pfx));
    if (monthHit && day >= 1 && day <= 31) {
      d = day;
      mo = monthHit[1];
    }
  }
  if (mo === null || d === null || mo < 1 || mo > 12) return null;
  const nowY = now.getUTCFullYear();
  let cand: Date;
  if (y !== null) {
    cand = new Date(Date.UTC(y, mo - 1, d));
  } else {
    cand = new Date(Date.UTC(nowY, mo - 1, d));
    const ref = new Date(Date.UTC(nowY, now.getUTCMonth(), now.getUTCDate()));
    if (cand < ref) cand = new Date(Date.UTC(nowY + 1, mo - 1, d));
  }
  if (Number.isNaN(cand.getTime())) return null;
  // граница дня в TZ: до конца этой даты
  return wallClockToUtc(cand.toISOString().slice(0, 10), "23:59:59", tz);
}
