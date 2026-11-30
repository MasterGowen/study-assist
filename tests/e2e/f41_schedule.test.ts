/**
 * tests/e2e/f41_schedule.test.ts — F4-1 сценарий (2): расписание через
 * публичные UI/бот-контракты (дублирует F1-3, но только HTTP §5 —
 * именно то, что использует web-UI и бот; глубинная семантика
 * Reconciler — в tests/integration/calendar.test.ts).
 *
 * (a) слот -> материализованные экземпляры (GET /v1/calendar + calendar_events);
 * (b) отмена: exception 'cancelled' -> экземпляр остаётся СТРОКОЙ со
 *     status='canceled' (контракт ADR-002: «отменённая пара = строка,
 *     а не отсутствие») и видна в GET /v1/schedule/exceptions;
 * (c) перенос: exception 'moved' -> старый 'moved', новый 'planned'
 *     на new_start/new_end;
 * (d) valid_to: смена границы -> экземпляры после даты исчезают.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "../integration/helpers.js";
import { testConfig } from "../integration/config.js";
import { dateStrOf, wallClockToUtc } from "../../src/core/timezones.js";

const TZ = "Europe/Moscow";
const TOKEN = testConfig().personalToken;

let app: AppHandle;
let base = "";
let userId = "";
let slotId = "";
/** Дата цели: +3 дня от «сегодня» в TZ пользователя (в пределах reconcile-окна). */
let target = "";
let weekday = 1;

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T | null }> {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : null };
}

async function eventsOn(date: string): Promise<Array<{ status: string; starts_at: Date; ends_at: Date | null }>> {
  const start = wallClockToUtc(date, "00:00:00", TZ).toISOString();
  const end = wallClockToUtc(date, "00:00:00", TZ);
  end.setUTCHours(end.getUTCHours() + 24);
  const r = await query("SELECT status, starts_at, ends_at FROM calendar_events WHERE user_id = $1 AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at", [
    userId,
    start,
    end.toISOString(),
  ]);
  return r.rows as Array<{ status: string; starts_at: Date; ends_at: Date | null }>;
}

beforeAll(async () => {
  const cfg = testConfig();
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
  target = dateStrOf(new Date(Date.now() + 3 * 864e5), TZ);
  const dow0 = new Date(`${target}T12:00:00Z`).getUTCDay(); // 0=Вс
  weekday = ((dow0 + 6) % 7) + 1; // 1=Пн..7=Вс
  const course = await api<{ id: string }>("POST", "/v1/courses", { name: "E2E-курс" });
  expect(course.status).toBe(201);
  const r = await api<{ id: string }>("POST", "/v1/schedule/slots", {
    course_id: course.json!.id,
    weekday,
    start_time: "10:00",
    end_time: "11:00",
    valid_from: dateStrOf(new Date(Date.now() - 864e5), TZ),
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  slotId = r.json!.id;
}, 120_000);

afterAll(async () => {
  await app.close();
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F4-1 (2): расписание через публичные контракты (UI/бот)", () => {
  it("(a) слот: экземпляры материализованы; календарь API отвечает", async () => {
    const ev = await eventsOn(target);
    expect(ev.length).toBeGreaterThanOrEqual(1);
    expect(ev[0]!.status).toBe("planned");
    const cal = await api<Array<{ kind: string; title: string }>>("GET", `/v1/calendar?date=${target}`);
    expect(cal.status).toBe(200);
    expect(cal.json!.some((i) => i.kind === "class")).toBe(true);
  }, 60_000);

  it("(b) отмена: экземпляр = строка status='canceled' (не отсутствие); виден в exceptions API", async () => {
    const r = await api("POST", "/v1/schedule/exceptions", {
      schedule_slot_id: slotId,
      on_date: target,
      exception_kind: "cancelled",
      note: "e2e: отмена",
    });
    expect(r.status).toBe(201);
    const ev = await eventsOn(target);
    const canceled = ev.filter((e) => e.status === "canceled");
    expect(canceled.length).toBe(1);
    // строка НА МЕСТЕ (контракт ADR-002)
    expect(ev.length).toBeGreaterThanOrEqual(1);
    // публичный список исключений (UI редактирует их)
    const list = await api<Array<{ exception_kind: string; on_date: string }>>("GET", "/v1/schedule/exceptions");
    expect(list.status).toBe(200);
    expect(list.json!.some((e) => e.exception_kind === "cancelled" && e.on_date === target)).toBe(true);
  }, 60_000);

  it("(c) перенос: старый экземпляр 'moved', новый 'planned' на new_start/new_end", async () => {
    // отменяем предшествующую отмену (один вид исключения на дату — обновляем)
    const list = await query("SELECT id FROM schedule_exceptions WHERE schedule_slot_id = $1 AND on_date = $2", [slotId, target]);
    if (list.rows.length > 0) {
      await query("DELETE FROM schedule_exceptions WHERE id = $1", [list.rows[0]!.id]);
    }
    const newStart = wallClockToUtc(target, "14:00:00", TZ).toISOString();
    const newEnd = wallClockToUtc(target, "15:00:00", TZ).toISOString();
    const r = await api("POST", "/v1/schedule/exceptions", {
      schedule_slot_id: slotId,
      on_date: target,
      exception_kind: "moved",
      new_start: newStart,
      new_end: newEnd,
    });
    expect(r.status).toBe(201);
    const ev = await eventsOn(target);
    expect(ev.some((e) => e.status === "moved")).toBe(true);
    const moved = ev.find((e) => e.status === "planned" && e.starts_at.toISOString() === newStart);
    expect(moved, "новый экземпляр на new_start").toBeTruthy();
  }, 60_000);

  it("(d) valid_to: экземпляры после даты исчезают", async () => {
    // ближайшая дата ПОСЛЕ target с тем же weekday (в пределах reconcile-окна)
    let d = new Date(Date.now() + 4 * 864e5);
    for (;;) {
      const ds = dateStrOf(d, TZ);
      if (((new Date(`${ds}T12:00:00Z`).getUTCDay() + 6) % 7) + 1 === weekday) {
        const before = await eventsOn(ds);
        expect(before.some((e) => e.status === "planned"), "экземпляр после target есть до изменения").toBe(true);
        const r = await api("PATCH", `/v1/schedule/slots/${slotId}`, { valid_to: target });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        const after = await eventsOn(ds);
        expect(after.filter((e) => e.status === "planned").length).toBe(0);
        // в окне до valid_to расписание на месте
        const evTarget = await eventsOn(target);
        expect(evTarget.length).toBeGreaterThanOrEqual(1);
        return;
      }
      d = new Date(d.getTime() + 864e5);
      if (d.getTime() > Date.now() + 60 * 864e5) throw new Error("не найдена дата с weekday слота после target");
    }
  }, 60_000);
});
