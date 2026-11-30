/**
 * tests/unit/web_date.test.ts — F3-2: клиентские date-утилиты (web/src/date.ts).
 * Бэклок F3-2: «unit для клиентского парсинга дат/фильтров». Чистые функции,
 * фиксированные входы; TZ-границы (полуночь) и DST — явными кейсами.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  dateStrOf,
  esc,
  fmtMinutes,
  fmtRange,
  fmtTime,
  isToday,
  monthMatrix,
  setTz,
  todayStr,
  ymd,
} from "../../web/src/date.js";

beforeAll(() => setTz("Europe/Moscow")); // без DST: UTC+3 круглый год

describe("F3-2: клиентские date-утилиты", () => {
  it("dateStrOf: календарная дата в TZ, полуночная граница", () => {
    // 21:00 UTC = 00:00 MSK следующего дня
    expect(dateStrOf(new Date("2026-11-30T20:59:00Z"), "Europe/Moscow")).toBe("2026-11-30");
    expect(dateStrOf(new Date("2026-11-30T21:01:00Z"), "Europe/Moscow")).toBe("2026-12-01");
    // тот же момент, другой TZ — другая календарная дата
    expect(dateStrOf(new Date("2026-11-30T21:01:00Z"), "UTC")).toBe("2026-11-30");
    expect(dateStrOf(new Date("2026-11-30T06:00:00Z"), "Asia/Tokyo")).toBe("2026-11-30");
    expect(dateStrOf(new Date("2026-11-30T22:00:00Z"), "Pacific/Kiritimati")).toBe("2026-12-01");
  });

  it("fmtTime/fmtRange: ISO -> ЧЧ:ММ в TZ", () => {
    expect(fmtTime("2026-11-30T21:30:00Z")).toBe("00:30");
    expect(fmtTime("2026-12-01T12:00:00Z")).toBe("15:00");
    expect(fmtRange("2026-12-01T07:00:00Z", "2026-12-01T09:00:00Z")).toBe("10:00–12:00");
    expect(fmtRange("2026-12-01T07:00:00Z", null)).toBe("10:00");
  });

  it("DST: сдвиг летнего/зимнего времени (America/New_York)", () => {
    setTz("America/New_York");
    try {
      expect(fmtTime("2026-07-01T12:00:00Z")).toBe("08:00"); // EDT (UTC-4)
      expect(fmtTime("2026-01-15T12:00:00Z")).toBe("07:00"); // EST (UTC-5)
    } finally {
      setTz("Europe/Moscow");
    }
  });

  it("addDays: календарная арифметика (без DST-эффектов)", () => {
    expect(addDays("2026-12-01", 7)).toBe("2026-12-08");
    expect(addDays("2026-12-25", -3)).toBe("2026-12-22");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("monthMatrix: 6×7, первая ячейка — понедельник первой недели", () => {
    const cells = monthMatrix(2026, 12);
    expect(cells).toHaveLength(42);
    // 2026-12-01 — вторник -> матрица начинается с 2026-11-30 (пн)
    expect(ymd(cells[0]!)).toBe("2026-11-30");
    expect(ymd(cells[1]!)).toBe("2026-12-01");
    // последняя ячейка — воскресенье
    expect(cells[41]!.getUTCDay()).toBe(0);
  });

  it("todayStr/isToday: сегодняшняя дата в TZ пользователя", () => {
    const t = todayStr();
    expect(t).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(isToday(t)).toBe(true);
    expect(isToday(addDays(t, 1))).toBe(false);
  });

  it("esc: HTML-экранирование; fmtMinutes", () => {
    expect(esc('<a href="x">&</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    expect(esc(null)).toBe("");
    expect(fmtMinutes(45)).toBe("45 мин");
    expect(fmtMinutes(95)).toBe("1 ч 35 мин");
    expect(fmtMinutes(120)).toBe("2 ч");
  });
});
