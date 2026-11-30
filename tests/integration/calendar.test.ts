/**
 * tests/integration/calendar.test.ts — F1-3 (интеграция, сценарии приёмки):
 *  (1) создание слота -> экземпляры в окне со status='planned';
 *  (2) cancelled-исключение -> экземпляр со status='canceled', строка на месте;
 *  (3) moved -> старый 'moved' + новый 'planned' на new_start/new_end;
 *  (4) extra -> дополнительный экземпляр, оригинал не трогается;
 *  (5) смена valid_to на середине горизонта -> экземпляры после даты исчезают;
 *  (6) двойной reconcileAll -> 0 изменения строк (идемпотентность);
 *  (7) dayAgenda для даты с классом и дедлайном: оба в ленте, TZ-границы
 *      НЕ UTC (Europe/Moscow: 09:00 локально = 06:00Z).
 * + удаление исключения (regenerate), удаление слота (экземпляры удаляются),
 *   POST /v1/calendar (manual-события), валидации 400/404.
 *
 * TZ пользователя — Europe/Moscow (testConfig.userTimezone), UTC+3 круглый
 * год, поэтому 06:00Z-ассерты детерминированы в любой момент прогона.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { Reconciler } from "../../src/services/reconciler.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

const cfg = testConfig();
const TOKEN = cfg.personalToken;
let app: AppHandle;
let base = "";
let userId = "";
let courseId = "";
let slotId = "";
let canceledExceptionId = "";

const authHeaders = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function j(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

interface EventRow {
  starts_at: Date;
  ends_at: Date | null;
  status: string;
  title: string;
  location: string | null;
}

async function slotEvents(slotIdVal: string): Promise<EventRow[]> {
  const res = await query(
    "SELECT starts_at, ends_at, status, title, location FROM calendar_events WHERE slot_id = $1 AND kind = 'class' ORDER BY starts_at ASC",
    [slotIdVal],
  );
  return res.rows as unknown as EventRow[];
}

async function slotEventAt(slotIdVal: string, isoStart: string): Promise<EventRow | null> {
  const res = await query(
    "SELECT starts_at, ends_at, status, title, location FROM calendar_events WHERE slot_id = $1 AND starts_at = $2",
    [slotIdVal, isoStart],
  );
  return (res.rows[0] as unknown as EventRow) ?? null;
}

beforeAll(async () => {
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  courseId = crypto.randomUUID();
  await query("INSERT INTO courses (id, user_id, name) VALUES ($1, $2, 'Матанализ')", [courseId, userId]);
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app.close();
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F1-3 сценарий 1: создание слота -> материализация", () => {
  it("POST /v1/schedule/slots: 201; в окне — понедельники 09:00-10:30 MSK (06:00Z), status='planned'", async () => {
    const r = await j("POST", "/v1/schedule/slots", {
      course_id: courseId,
      weekday: 1,
      start_time: "09:00",
      end_time: "10:30",
      location: "ауд. 304",
      kind: "lecture",
      valid_from: "2026-11-30",
    });
    expect(r.status).toBe(201);
    slotId = (r.json as { id: string }).id;

    const events = await slotEvents(slotId);
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const e of events) {
      expect(e.status).toBe("planned");
      expect(e.title).toBe("Матанализ (lecture)");
      expect(e.location).toBe("ауд. 304");
      expect(e.starts_at.getUTCHours()).toBe(6); // 09:00 в TZ пользователя, НЕ UTC
      expect(e.ends_at?.getUTCHours()).toBe(7);
      expect(e.ends_at?.getUTCMinutes()).toBe(30);
    }
    // конкретный экземпляр: 30.11.2026 (Пн) 09:00 MSK
    const first = await slotEventAt(slotId, "2026-11-30T06:00:00.000Z");
    expect(first).toBeTruthy();
    expect(first!.status).toBe("planned");
  });

  it("валидации: weekday вне 1..7, end<start, valid_to<valid_from — 400; чужой курс — 404", async () => {
    expect(
      (
        await j("POST", "/v1/schedule/slots", {
          course_id: courseId,
          weekday: 8,
          start_time: "09:00",
          end_time: "10:30",
          valid_from: "2026-11-30",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/schedule/slots", {
          course_id: courseId,
          weekday: 1,
          start_time: "10:30",
          end_time: "09:00",
          valid_from: "2026-11-30",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/schedule/slots", {
          course_id: courseId,
          weekday: 1,
          start_time: "09:00",
          end_time: "10:30",
          valid_from: "2026-12-01",
          valid_to: "2026-11-01",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/schedule/slots", {
          course_id: crypto.randomUUID(),
          weekday: 1,
          start_time: "09:00",
          end_time: "10:30",
          valid_from: "2026-11-30",
        })
      ).status,
    ).toBe(404);
  });
});

describe("F1-3 сценарий 2: cancelled", () => {
  it("исключение cancelled -> экземпляр 07.12.2026 со status='canceled', строка на месте", async () => {
    const r = await j("POST", "/v1/schedule/exceptions", {
      schedule_slot_id: slotId,
      on_date: "2026-12-07",
      exception_kind: "cancelled",
      note: "праздник",
    });
    expect(r.status).toBe(201);
    canceledExceptionId = (r.json as { id: string }).id;

    const e = await slotEventAt(slotId, "2026-12-07T06:00:00.000Z");
    expect(e).toBeTruthy(); // «отменённая пара = строка, а не отсутствие»
    expect(e!.status).toBe("canceled");
  });

  it("extra без new_start — 400; невалидный kind — 400; чужой слот — 404", async () => {
    expect(
      (
        await j("POST", "/v1/schedule/exceptions", {
          schedule_slot_id: slotId,
          on_date: "2026-12-21",
          exception_kind: "extra",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/schedule/exceptions", {
          schedule_slot_id: slotId,
          on_date: "2026-12-21",
          exception_kind: "teleported",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/schedule/exceptions", {
          schedule_slot_id: crypto.randomUUID(),
          on_date: "2026-12-21",
          exception_kind: "cancelled",
        })
      ).status,
    ).toBe(404);
  });
});

describe("F1-3 сценарий 3: moved", () => {
  it("moved: исходный 14.12.2026 -> 'moved'; новый 15.12.2026 08:00Z-09:30Z -> 'planned'", async () => {
    const r = await j("POST", "/v1/schedule/exceptions", {
      schedule_slot_id: slotId,
      on_date: "2026-12-14",
      exception_kind: "moved",
      new_start: "2026-12-15T08:00:00Z",
      new_end: "2026-12-15T09:30:00Z",
    });
    expect(r.status).toBe(201);

    const original = await slotEventAt(slotId, "2026-12-14T06:00:00.000Z");
    expect(original!.status).toBe("moved");
    const fresh = await slotEventAt(slotId, "2026-12-15T08:00:00.000Z");
    expect(fresh).toBeTruthy();
    expect(fresh!.status).toBe("planned");
    expect(fresh!.ends_at?.toISOString()).toBe("2026-12-15T09:30:00.000Z");
  });
});

describe("F1-3 сценарий 4: extra", () => {
  it("extra: дополнительный экземпляр 22.12.2026 18:00Z; оригинал 21.12.2026 не тронут", async () => {
    const r = await j("POST", "/v1/schedule/exceptions", {
      schedule_slot_id: slotId,
      on_date: "2026-12-21",
      exception_kind: "extra",
      new_start: "2026-12-22T18:00:00Z",
    });
    expect(r.status).toBe(201);

    const original = await slotEventAt(slotId, "2026-12-21T06:00:00.000Z");
    expect(original!.status).toBe("planned");
    const extra = await slotEventAt(slotId, "2026-12-22T18:00:00.000Z");
    expect(extra!.status).toBe("planned");
  });
});

describe("F1-3 сценарий 5: сужение valid_to", () => {
  it("PATCH valid_to=2026-12-05 -> экземпляры после даты исчезают, 30.11.2026 остаётся", async () => {
    const r = await j("PATCH", `/v1/schedule/slots/${slotId}`, { valid_to: "2026-12-05" });
    expect(r.status).toBe(200);

    const events = await slotEvents(slotId);
    expect(events).toHaveLength(1);
    expect(events[0]!.starts_at.toISOString()).toBe("2026-11-30T06:00:00.000Z");
    expect(events[0]!.status).toBe("planned");
    // canceled/moved/extra-строки за 12-05 удалены
    expect(await slotEventAt(slotId, "2026-12-07T06:00:00.000Z")).toBeNull();
    expect(await slotEventAt(slotId, "2026-12-14T06:00:00.000Z")).toBeNull();
    expect(await slotEventAt(slotId, "2026-12-15T08:00:00.000Z")).toBeNull();
    expect(await slotEventAt(slotId, "2026-12-22T18:00:00.000Z")).toBeNull();
  });
});

describe("F1-3 сценарий 6: идемпотентность reconcileAll", () => {
  it("повторный reconcileAll -> 0 изменения строк (count + содержимое)", async () => {
    const before = await slotEvents(slotId);
    const totalBefore = await singleRowCount();
    const reconciler = new Reconciler(cfg.reconcileWindowWeeks);
    await reconciler.reconcileAll();
    const after = await slotEvents(slotId);
    expect(after).toEqual(before);
    expect(await singleRowCount()).toBe(totalBefore);
  });

  async function singleRowCount(): Promise<number> {
    const res = await query("SELECT count(*)::int AS n FROM calendar_events");
    return (res.rows[0] as { n: number }).n;
  }
});

describe("F1-3 сценарий 7: повестка дня (TZ-границы)", () => {
  it("GET /v1/calendar?date=2026-11-30: класс (06:00Z, не UTC) и дедлайн; сортировка по starts_at; overdue", async () => {
    // дедлайн 08:00 MSK (05:00Z) того же дня, статус todo
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'Контрольная по матанализу', '2026-11-30T05:00:00Z', 'todo')`,
      [userId],
    );

    const r = await j("GET", "/v1/calendar?date=2026-11-30");
    expect(r.status).toBe(200);
    const agenda = r.json as Array<{
      kind: string;
      title: string;
      starts_at: string;
      overdue: boolean;
    }>;
    expect(agenda.length).toBeGreaterThanOrEqual(2);

    // сортировка: дедлайн 05:00Z раньше класса 06:00Z
    expect(agenda[0]!.kind).toBe("deadline");
    expect(agenda[0]!.starts_at).toBe("2026-11-30T05:00:00.000Z");
    // дедлайн уже в прошлом на момент прогона (после 05:00Z 30.11.2026)
    expect(agenda[0]!.overdue).toBe(true);

    const cls = agenda.find((a) => a.kind === "class");
    expect(cls).toBeTruthy();
    expect(cls!.title).toBe("Матанализ (lecture)");
    expect(cls!.starts_at).toBe("2026-11-30T06:00:00.000Z"); // 09:00 MSK — TZ не UTC
    expect(cls!.overdue).toBe(false);
  });

  it("GET /v1/calendar: без параметров — 400; только from без to — 400", async () => {
    expect((await j("GET", "/v1/calendar")).status).toBe(400);
    expect((await j("GET", "/v1/calendar?from=2026-11-30")).status).toBe(400);
  });
});

describe("F1-3: удаление исключения (regenerate)", () => {
  it("DELETE исключения cancelled -> 07.12.2026 снова 'planned' (после восстановления valid_to)", async () => {
    // возвращаем горизонт (сценарий 5 сузил valid_to)
    const restore = await j("PATCH", `/v1/schedule/slots/${slotId}`, { valid_to: null });
    expect(restore.status).toBe(200);
    // после регенерации строка 07.12.2026 снова 'canceled' (исключение на месте)
    let e = await slotEventAt(slotId, "2026-12-07T06:00:00.000Z");
    expect(e!.status).toBe("canceled");

    const del = await j("DELETE", `/v1/schedule/exceptions/${canceledExceptionId}`);
    expect(del.status).toBe(200);
    e = await slotEventAt(slotId, "2026-12-07T06:00:00.000Z");
    expect(e!.status).toBe("planned");
  });
});

describe("F1-3: удаление слота", () => {
  it("DELETE слота -> все его экземпляры удалены", async () => {
    const r = await j("POST", "/v1/schedule/slots", {
      course_id: courseId,
      weekday: 2,
      start_time: "12:00",
      end_time: "13:30",
      valid_from: "2026-11-30",
    });
    expect(r.status).toBe(201);
    const secondSlotId = (r.json as { id: string }).id;
    const events = await slotEvents(secondSlotId);
    expect(events.length).toBeGreaterThanOrEqual(1);

    const del = await j("DELETE", `/v1/schedule/slots/${secondSlotId}`);
    expect(del.status).toBe(200);
    expect(await slotEvents(secondSlotId)).toHaveLength(0);
  });

  it("DELETE несуществующего слота — 404", async () => {
    expect((await j("DELETE", `/v1/schedule/slots/${crypto.randomUUID()}`)).status).toBe(404);
  });
});

describe("F1-3: POST /v1/calendar (manual-события)", () => {
  it("personal-событие: 201 и попадает в повестку дня", async () => {
    const r = await j("POST", "/v1/calendar", {
      kind: "personal",
      title: "Совещание",
      starts_at: "2026-11-30T12:00:00Z",
      ends_at: "2026-11-30T13:00:00Z",
      location: "каб. 12",
    });
    expect(r.status).toBe(201);

    const agendaRes = await j("GET", "/v1/calendar?date=2026-11-30");
    const agenda = agendaRes.json as Array<{ kind: string; title: string }>;
    expect(agenda.find((a) => a.kind === "personal" && a.title === "Совещание")).toBeTruthy();
  });

  it("kind='assignment' — 400 (дедлайны только из assignments); ends_at <= starts_at — 400", async () => {
    expect(
      (
        await j("POST", "/v1/calendar", {
          kind: "assignment",
          title: "x",
          starts_at: "2026-11-30T12:00:00Z",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await j("POST", "/v1/calendar", {
          kind: "personal",
          title: "x",
          starts_at: "2026-11-30T13:00:00Z",
          ends_at: "2026-11-30T12:00:00Z",
        })
      ).status,
    ).toBe(400);
  });
});
