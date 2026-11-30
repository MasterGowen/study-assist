/**
 * src/core/timezones.ts — часовые расчёты (ADR-001 п.8, tech spec §3.1/§3.3.1).
 *
 * Все календарные расчёты пользователя (Reconciler, повестка дня) — в TZ
 * пользователя (users.timezone), а не сервера. Серверный час — UTC;
 * «часовой пояс» пользователя реконструируется через Intl (full-icu).
 *
 *   - wallClockToUtc(date, time, tz) — момент, когда в tz показывают
 *     date time (wall-clock -> timestamptz);
 *   - dayBoundaries(date, tz) — [00:00, 00:00 следующего дня) календарного
 *     дня в tz (границы дня повестки, НЕ server-local);
 *   - addDays/weekdayOf — календарная арифметика по «YYYY-MM-DD»
 *     (не подвержена DST); weekday — 1=Пн..7=Вс (конвенция schedule_slots).
 */

export interface DayBoundary {
  start: Date; // включительно
  end: Date; // исключительно
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function partsAt(utcMs: number, tz: string): { y: number; m: number; d: number; h: number; min: number; s: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") out[p.type] = Number.parseInt(p.value, 10);
  }
  const h = out.hour === 24 ? 0 : (out.hour ?? 0);
  return {
    y: out.year ?? 1970,
    m: out.month ?? 1,
    d: out.day ?? 1,
    h,
    min: out.minute ?? 0,
    s: out.second ?? 0,
  };
}

/** Смещение tz относительно UTC (мс) на момент utcMs. */
export function tzOffsetMs(utcMs: number, tz: string): number {
  const p = partsAt(utcMs, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return asUtc - (utcMs - (utcMs % 1000));
}

/**
 * Wall-clock в tz («YYYY-MM-DD» + «HH:MM:SS») -> момент (Date, UTC).
 * Две итерации смещения покрывают DST-границы.
 */
export function wallClockToUtc(dateStr: string, timeStr: string, tz: string): Date {
  const guess = Date.parse(`${dateStr}T${timeStr}Z`);
  if (Number.isNaN(guess)) throw new Error(`timezones: bad wall clock ${dateStr}T${timeStr}`);
  let utc = guess - tzOffsetMs(guess, tz);
  utc = guess - tzOffsetMs(utc, tz);
  return new Date(utc);
}

/** Календарный день в tz: [00:00, 00:00 следующего дня). */
export function dayBoundaries(dateStr: string, tz: string): DayBoundary {
  return {
    start: wallClockToUtc(dateStr, "00:00:00", tz),
    end: wallClockToUtc(addDays(dateStr, 1), "00:00:00", tz),
  };
}

/** «YYYY-MM-DD» даты в TZ (wall-clock календарная дата момента). */
export function dateStrOf(date: Date, tz: string): string {
  const p = partsAt(date.getTime(), tz);
  return `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Календарная дата «сегодня» в TZ (для period_start плана). */
export function currentDateStr(tz: string): string {
  return dateStrOf(new Date(), tz);
}

/** «HH:MM» момента в TZ (для контекста подстройки плана). */
export function timeStrOf(date: Date, tz: string): string {
  const p = partsAt(date.getTime(), tz);
  return `${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")}`;
}

/** Календарное сложение дат «YYYY-MM-DD» (без влияния DST). */
export function addDays(dateStr: string, n: number): string {
  const [y, m, d] = parseDateParts(dateStr);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** День недели «YYYY-MM-DD»: 1=Пн..7=Вс (как schedule_slots.weekday). */
export function weekdayOf(dateStr: string): number {
  const [y, m, d] = parseDateParts(dateStr);
  const jsDay = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay(); // полдень — без DST-краёв
  return jsDay === 0 ? 7 : jsDay;
}

function parseDateParts(dateStr: string): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw new Error(`timezones: bad date ${dateStr}`);
  return [Number(m[1]!), Number(m[2]!), Number(m[3]!)];
}

/** «HH:MM:SS» -> секунды от полуночи (wall-clock). */
export function timeToSeconds(timeStr: string): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(timeStr);
  if (!m) throw new Error(`timezones: bad time ${timeStr}`);
  return Number(m[1]!) * 3600 + Number(m[2]!) * 60 + Number(m[3]!);
}
