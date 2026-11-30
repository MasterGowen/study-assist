/**
 * web/src/date.ts — F3-2: клиентские date-утилиты (чистые, без DOM —
 * unit-тесты в tests/unit/web_date.test.ts). TZ — users.timezone (ADR-001
 * п.8); даты API — ISO (UTC), отображение — в TZ пользователя.
 */

let userTz = "Europe/Moscow";
export function setTz(tz: string): void {
  if (tz) userTz = tz;
}
export function tz(): string {
  return userTz;
}

const DOW = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
export const DOW_NAMES = DOW;

/** ISO -> «ЧЧ:ММ» в TZ. */
export function fmtTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: userTz }).format(new Date(iso));
  } catch {
    return "??:??";
  }
}

/** ISO -> «ЧЧ:ММ–ЧЧ:ММ» в TZ. */
export function fmtRange(startIso: string, endIso: string | null): string {
  const s = fmtTime(startIso);
  return endIso ? `${s}–${fmtTime(endIso)}` : s;
}

/** ISO -> «ЧЧ:ММ, ЧЧ:ММ» или «весь день» (all_day). */
export function fmtAgendaTime(startIso: string, endIso: string | null, allDay: boolean): string {
  if (allDay) return "весь день";
  return fmtRange(startIso, endIso);
}

/** Длинная дата: «1 декабря, Пн». */
export function fmtDateLong(d: Date): string {
  return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", weekday: "short", timeZone: userTz }).format(d);
}

/** Текущая «местная» (TZ) дата строкой YYYY-MM-DD. */
export function todayStr(now = new Date()): string {
  return dateStrOf(now, userTz);
}

/** Дата (в TZ) -> YYYY-MM-DD. */
export function dateStrOf(d: Date, tzName: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tzName }).format(d);
  return parts; // en-CA даёт YYYY-MM-DD
}

/** YYYY-MM-DD (+N дней) -> YYYY-MM-DD. */
export function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Матрица месяца для YYYY-MM: 6 недель × 7 дней (Date, UTC-полдень). */
export function monthMatrix(year: number, month1: number): Date[] {
  const first = new Date(Date.UTC(year, month1 - 1, 1));
  // Пн=0..Вс=6
  const dow = (first.getUTCDay() + 6) % 7;
  const start = new Date(first);
  start.setUTCDate(1 - dow);
  const cells: Date[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setUTCDate(start.getUTCDate() + i);
    cells.push(d);
  }
  return cells;
}

export function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function isToday(dateStr: string): boolean {
  return dateStr === todayStr();
}

/** ISO (due_at) -> «дд.мм (время)» в TZ; null -> «—». */
export function fmtDue(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit", timeZone: userTz }).format(d);
  const time = fmtTime(iso);
  if (time === "23:59") return date;
  return `${date} ${time}`;
}

export function relTime(iso: string | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return "только что";
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ч назад`;
  return `${Math.round(h / 24)} дн назад`;
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function fmtMinutes(min: number): string {
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}
