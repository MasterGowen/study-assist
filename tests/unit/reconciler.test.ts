/**
 * tests/unit/reconciler.test.ts — F1-3 (unit):
 *  - generateSlotInstances: чистая функция генерации экземпляров и
 *    применения исключений (фиксированные даты, TZ Europe/Moscow —
 *    без DST, winter/лето одинаково UTC+3);
 *  - src/core/timezones.ts: wall-clock <-> UTC (включая DST America/New_York),
 *    dayBoundaries, календарная арифметика.
 */
import { describe, expect, it } from "vitest";
import {
  generateSlotInstances,
  type GeneratedInstance,
  type SlotForGeneration,
} from "../../src/services/reconciler.js";
import type { ScheduleExceptionRow } from "../../src/db/schedule.js";
import { addDays, dayBoundaries, timeToSeconds, wallClockToUtc, weekdayOf } from "../../src/core/timezones.js";

const TZ = "Europe/Moscow"; // UTC+3 круглый год (без DST)

const SLOT: SlotForGeneration = {
  id: "slot-1",
  weekday: 1, // понедельник
  start_time: "09:00:00",
  end_time: "10:30:00",
  kind: "lecture",
  location: "ауд. 304",
  valid_from: "2026-11-30",
  valid_to: null,
  course_id: "course-1",
  course_name: "Матанализ",
  user_id: "user-1",
};

const WINDOW = { from: "2026-11-30", to: "2026-12-28" };

function ex(partial: Partial<ScheduleExceptionRow> & { on_date: string; exception_kind: ScheduleExceptionRow["exception_kind"] }): ScheduleExceptionRow {
  return {
    id: `ex-${partial.on_date}`,
    schedule_slot_id: "slot-1",
    new_start: null,
    new_end: null,
    note: null,
    ...partial,
  };
}

function startsOf(instances: GeneratedInstance[]): number[] {
  return instances.map((i) => i.starts_at.getTime()).sort((a, b) => a - b);
}

const MONDAYS = ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"].map((d) =>
  wallClockToUtc(d, "09:00:00", TZ),
);

describe("generateSlotInstances: генерация", () => {
  it("экземпляры только по weekdays слота, в TZ пользователя (09:00 MSK = 06:00Z)", () => {
    const instances = generateSlotInstances(SLOT, [], WINDOW, TZ);
    expect(instances).toHaveLength(5);
    expect(startsOf(instances)).toEqual(MONDAYS.map((d) => d.getTime()));
    for (const i of instances) {
      expect(i.status).toBe("planned");
      expect(i.starts_at.getUTCHours()).toBe(6); // 09:00 в TZ, а не в UTC
      expect(i.ends_at?.getUTCHours()).toBe(7);
      expect(i.ends_at?.getUTCMinutes()).toBe(30);
    }
  });

  it("окно ограничено validity: valid_to срезает будущие даты", () => {
    const slot = { ...SLOT, valid_to: "2026-12-08" };
    const instances = generateSlotInstances(slot, [], WINDOW, TZ);
    expect(startsOf(instances)).toEqual(MONDAYS.slice(0, 2).map((d) => d.getTime()));
  });

  it("valid_from позже окна — генерация начинается с первого валидного weekday", () => {
    const slot = { ...SLOT, valid_from: "2026-12-01" };
    const instances = generateSlotInstances(slot, [], WINDOW, TZ);
    expect(startsOf(instances)).toEqual(MONDAYS.slice(1).map((d) => d.getTime()));
  });

  it("детерминированность: два прогона — идентичный результат", () => {
    const a = generateSlotInstances(SLOT, [], WINDOW, TZ);
    const b = generateSlotInstances(SLOT, [], WINDOW, TZ);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("generateSlotInstances: исключения", () => {
  it("cancelled: строка остаётся, status='canceled' (контракт ADR-002)", () => {
    const instances = generateSlotInstances(SLOT, [ex({ on_date: "2026-12-07", exception_kind: "cancelled" })], WINDOW, TZ);
    expect(instances).toHaveLength(5);
    const canceled = instances.find((i) => i.starts_at.getTime() === MONDAYS[1]!.getTime())!;
    expect(canceled.status).toBe("canceled");
    expect(instances.filter((i) => i.status === "planned")).toHaveLength(4);
  });

  it("moved: исходный 'moved' + новый 'planned' на new_start/new_end", () => {
    const instances = generateSlotInstances(
      SLOT,
      [
        ex({
          on_date: "2026-12-14",
          exception_kind: "moved",
          new_start: new Date("2026-12-15T08:00:00Z"),
          new_end: new Date("2026-12-15T09:30:00Z"),
        }),
      ],
      WINDOW,
      TZ,
    );
    expect(instances).toHaveLength(6);
    const original = instances.find((i) => i.starts_at.getTime() === MONDAYS[2]!.getTime())!;
    expect(original.status).toBe("moved");
    const fresh = instances.find((i) => i.starts_at.getTime() === new Date("2026-12-15T08:00:00Z").getTime())!;
    expect(fresh.status).toBe("planned");
    expect(fresh.ends_at?.toISOString()).toBe("2026-12-15T09:30:00.000Z");
  });

  it("moved без new_start: строка 'moved', дубля нет (UNIQUE slot_id+starts_at)", () => {
    const instances = generateSlotInstances(
      SLOT,
      [ex({ on_date: "2026-12-21", exception_kind: "moved" })],
      WINDOW,
      TZ,
    );
    expect(instances).toHaveLength(5);
    const original = instances.find((i) => i.starts_at.getTime() === MONDAYS[3]!.getTime())!;
    expect(original.status).toBe("moved");
  });

  it("moved без new_end: ends = new_start + длительность слота (90 мин)", () => {
    const instances = generateSlotInstances(
      SLOT,
      [ex({ on_date: "2026-12-14", exception_kind: "moved", new_start: new Date("2026-12-16T10:00:00Z") })],
      WINDOW,
      TZ,
    );
    const fresh = instances.find((i) => i.starts_at.getTime() === new Date("2026-12-16T10:00:00Z").getTime())!;
    expect(fresh.ends_at?.toISOString()).toBe("2026-12-16T11:30:00.000Z");
  });

  it("extra: дополнительный экземпляр, оригинал не трогается", () => {
    const instances = generateSlotInstances(
      SLOT,
      [ex({ on_date: "2026-12-28", exception_kind: "extra", new_start: new Date("2026-12-29T18:00:00Z") })],
      WINDOW,
      TZ,
    );
    expect(instances).toHaveLength(6);
    const original = instances.find((i) => i.starts_at.getTime() === MONDAYS[4]!.getTime())!;
    expect(original.status).toBe("planned");
    const extra = instances.find((i) => i.starts_at.getTime() === new Date("2026-12-29T18:00:00Z").getTime())!;
    expect(extra.status).toBe("planned");
  });

  it("исключение вне validity (после valid_to) не применяется", () => {
    const slot = { ...SLOT, valid_to: "2026-12-08" };
    const instances = generateSlotInstances(
      slot,
      [ex({ on_date: "2026-12-14", exception_kind: "cancelled" })],
      WINDOW,
      TZ,
    );
    expect(instances).toHaveLength(2);
    expect(instances.every((i) => i.status === "planned")).toBe(true);
  });
});

describe("timezones: wall-clock <-> UTC", () => {
  it("DST: America/New_York лето (EDT, UTC-4) и зима (EST, UTC-5)", () => {
    expect(wallClockToUtc("2026-07-01", "09:00:00", "America/New_York").toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(wallClockToUtc("2026-11-01", "09:00:00", "America/New_York").toISOString()).toBe("2026-11-01T14:00:00.000Z");
  });

  it("Europe/Moscow (без DST): 09:00 MSK = 06:00Z", () => {
    expect(wallClockToUtc("2026-11-30", "09:00:00", TZ).toISOString()).toBe("2026-11-30T06:00:00.000Z");
  });

  it("dayBoundaries: [00:00, 00:00+1) в TZ", () => {
    const b = dayBoundaries("2026-12-01", TZ);
    expect(b.start.toISOString()).toBe("2026-11-30T21:00:00.000Z");
    expect(b.end.toISOString()).toBe("2026-12-01T21:00:00.000Z");
  });

  it("addDays: календарное сложение через границу года", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
  });

  it("weekdayOf: 1=Пн..7=Вс (конвенция schedule_slots)", () => {
    expect(weekdayOf("2026-11-30")).toBe(1); // Пн
    expect(weekdayOf("2026-12-06")).toBe(7); // Вс
    expect(weekdayOf("2026-12-07")).toBe(1); // Пн
  });

  it("timeToSeconds: парсинг HH:MM:SS", () => {
    expect(timeToSeconds("09:00:00")).toBe(9 * 3600);
    expect(timeToSeconds("23:59:59")).toBe(23 * 3600 + 59 * 60 + 59);
  });
});
