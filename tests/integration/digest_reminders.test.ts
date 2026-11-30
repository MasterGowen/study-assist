/**
 * tests/integration/digest_reminders.test.ts — F2-4 (критерии 1–6):
 *  (1) morning_digest_at (TZ) -> ровно одна daily_digests c payload;
 *      повторный срабатывание таймера в тот же день — 0 новых строк;
 *  (2) сбой доставки -> 'failed' + 1 повтор + алерт к DIGEST_ALERT_TIME
 *      (мок-Bot API 400); успешная доставка -> 'sent';
 *  (3) напоминание: remind_at наступил -> строка notifications + 'sent'
 *      (реальный 30-с цикл); тихие часы -> сдвиг до конца окна;
 *      3 неудачные отправки -> 'failed' + алерт;
 *  (4) задание с дедлайном при создании получает напоминание
 *      (remind_at = due_at - 1 day, channel = default_channels);
 *  (5) LLM-сбой в дайджесте (llm_text включён, LLM недостижим)
 *      -> отправлен шаблонный текст;
 *  (6) утренний цикл: study_plans создан ДО отправки дайджеста,
 *      план присутствует в payload;
 *  + backfill: напоминания для существующих заданий (однократно).
 *
 * Контроль времени: TZ-триггеры устанавливаются в прошлом
 * ('00:00'); «другой день» для сценария сбоя — другой TZ
 * (календарная дата в нём отличается от текущей UTC-даты).
 * ЛLM недостижим по умолчанию (testConfig: 127.0.0.1:9) — сбой.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import type { AppConfig } from "../../src/config.js";
import { Reconciler } from "../../src/services/reconciler.js";
import { createDigestService } from "../../src/services/digest.js";
import { ReminderService, runReminderBackfill } from "../../src/services/reminders.js";
import { dateStrOf, wallClockToUtc, weekdayOf } from "../../src/core/timezones.js";

const TZ = "Europe/Moscow";
const GOOD_CHAT = 555002;
const BAD_CHAT = 666001;

// ---- мок-Bot API (getUpdates/sendMessage) ----
interface TgMessageLike {
  chat_id: number;
  text: string;
  reply_markup?: unknown;
}
let pendingUpdates: unknown[] = [];
let nextUpdateId = 1;
const sentMessages: TgMessageLike[] = [];
let failChat400 = 0;

let tgServer: Server;
let tgPort = 0;

function startMockBotApi(): Promise<void> {
  tgServer = httpCreateServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const body = data ? (JSON.parse(data) as Record<string, unknown>) : undefined;
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname.endsWith("/getUpdates")) {
        const updates = pendingUpdates;
        pendingUpdates = [];
        send(200, { ok: true, result: updates });
        return;
      }
      if (url.pathname.endsWith("/sendMessage")) {
        if (body && failChat400 !== 0 && body.chat_id === failChat400) {
          send(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
          return;
        }
        if (body) sentMessages.push(body as unknown as TgMessageLike);
        send(200, { ok: true, result: { message_id: sentMessages.length, chat: { id: body?.chat_id ?? 0 } } });
        return;
      }
      send(404, { ok: false, error_code: 404, description: "not found" });
    });
  });
  return new Promise<void>((r) => tgServer.listen(0, "127.0.0.1", () => r()));
}

// ---- контекст ----
let cfg: AppConfig = testConfig();
let app: AppHandle;
let base = "";
let userId = "";
let agentId = "";

async function waitFor(fn: () => Promise<boolean>, what: string, timeoutMs = 60000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function tickCycle(name: string): Promise<{ started: boolean; reason?: string }> {
  const res = await fetch(`${base}/v1/internal/cycles/${name}`, {
    method: "POST",
    headers: { "x-internal-token": cfg.internalToken },
  });
  expect(res.status).toBe(202);
  return (await res.json()) as { started: boolean; reason?: string };
}

/** TZ, в котором СЕГОДНЯшняя календарная дата отлична от текущей (UTC+/-12). */
function tzForOtherDay(): string {
  const today = dateStrOf(new Date(), TZ);
  for (const cand of ["Etc/GMT+12", "Etc/GMT-12"]) {
    if (dateStrOf(new Date(), cand) !== today) return cand;
  }
  throw new Error("нет TZ с другой календарной датой (невозможно)");
}

beforeAll(async () => {
  await startMockBotApi();
  tgPort = (tgServer.address() as AddressInfo).port;
  cfg = testConfig({
    telegramBaseUrl: `http://127.0.0.1:${tgPort}`,
    // алерт «не доставлен к DIGEST_ALERT_TIME» срабатывает немедленно,
    // если дайджест не доставлен (критерий №2)
    digestAlertTime: "00:00",
  });
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  const agentRes = await query("SELECT id FROM agents WHERE user_id = $1", [userId]);
  agentId = (agentRes.rows[0] as { id: string }).id;
  app = await startServer(cfg, 0, () => {}, { workers: true });
  base = `http://127.0.0.1:${app.port}`;
}, 180_000);

afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => tgServer.close(() => r()));
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F2-4: дайджест, напоминания, утренний план", () => {
  it("(6+1+5) утро: план создан ДО дайджеста; дайджест — одна строка, план в payload, LLM-сбой -> шаблон, идемпотентно", async () => {
    // триггеры «уже прошли» (управляемое время).
    // NB: jsonb_set НЕ создаёт промежуточные объекты (PG): вложенные ключи
    // ставим явным jsonb-объёмом через || (bootstrap создаёт settings='{}').
    await query("UPDATE notification_settings SET morning_digest_at = '00:00' WHERE user_id = $1", [userId]);
    await query(
      `UPDATE agents SET settings = (COALESCE(settings, '{}'::jsonb) || $2::jsonb) WHERE user_id = $1`,
      [userId, JSON.stringify({ planner: { run_at: "00:00" }, digest: { llm_text: true } })],
    );

    // сид: занятие на сегодня (курс + слот + reconcile) и задание с дедлайном
    const today = dateStrOf(new Date(), TZ);
    const courseRes = await query("INSERT INTO courses (user_id, name) VALUES ($1, 'Матанализ') RETURNING id", [
      userId,
    ]);
    const courseId = (courseRes.rows[0] as { id: string }).id;
    await query(
      `INSERT INTO schedule_slots (course_id, weekday, start_time, end_time, valid_from)
       VALUES ($1, $2, '10:00', '11:00', $3)`,
      [courseId, weekdayOf(today), today],
    );
    await new Reconciler(8).reconcileAll();
    // дедлайн НА СЕГОДНЯ (dayAgenda включает дедлайны только дня):
    // попадёт в payload дайджеста (критерий №6: состав повестки)
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'ДЗ по матану', $2, 'todo')`,
      [userId, wallClockToUtc(today, "23:00:00", TZ).toISOString()],
    );
    // задание с дедлайном +3 дня: источник план-блоков (дет-черновик
    // планировщика — только дедлайны, день планирования < дедлайна)
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'Отчёт по практике', now() + interval '3 days', 'todo')`,
      [userId],
    );
    // telegram: здоровый чат (мок принимает)
    await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [GOOD_CHAT, userId]);

    // (6a) утренний план: study_plans + items созданы циклом 'plan'
    const t1 = await tickCycle("plan");
    expect(t1.started, JSON.stringify(t1)).toBe(true);
    const planCnt = await query(
      "SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1 AND period_start = $2::date",
      [userId, today],
    );
    expect(singleRow(planCnt).n).toBeGreaterThanOrEqual(1);
    const itemCnt = await query(
      `SELECT count(*)::int AS n FROM study_plan_items spi
       JOIN study_plans sp ON sp.id = spi.plan_id WHERE sp.user_id = $1`,
      [userId],
    );
    expect(singleRow(itemCnt).n).toBeGreaterThanOrEqual(1);
    // идемпотентность плана: повторный тик — без новых строк
    await tickCycle("plan");
    const planCnt2 = await query(
      "SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1 AND period_start = $2::date",
      [userId, today],
    );
    expect(singleRow(planCnt2).n).toBe(singleRow(planCnt).n);

    // (1) дайджест: ровно одна строка; (6b) план в payload; (5) LLM-сбой -> шаблон
    const t2 = await tickCycle("digest-check");
    expect(t2.started, JSON.stringify(t2)).toBe(true);
    const dig = await query(
      "SELECT * FROM daily_digests WHERE user_id = $1 AND digest_date = $2::date",
      [userId, today],
    );
    expect(dig.rows.length).toBe(1);
    const row = dig.rows[0] as { status: string; sent_at: Date; payload: Record<string, unknown> };
    expect(row.status).toBe("sent");
    expect(row.sent_at).toBeInstanceOf(Date);
    const payload = row.payload as {
      date: string;
      agenda: Array<{ kind: string }>;
      pending_confirms: number;
      alerts: unknown[];
      text: string;
    };
    expect(payload.date).toBe(today);
    const kinds = payload.agenda.map((a) => a.kind);
    expect(kinds).toContain("class"); // занятие (реконсилияция)
    expect(kinds).toContain("study_block"); // (6) план дня в payload
    expect(kinds).toContain("deadline"); // дедлайн
    expect(typeof payload.pending_confirms).toBe("number");
    expect(Array.isArray(payload.alerts)).toBe(true);
    // (5) LLM недостижим (testConfig) -> шаблонный текст (деградация)
    expect(payload.text).toContain(`Дайджест на ${today}`);
    // при успешной доставке алерта нет
    const noAlert = await query("SELECT count(*)::int AS n FROM agent_actions WHERE action = 'digest_alert'");
    expect(singleRow(noAlert).n).toBe(0);
    // доставка через Outbox: строки notifications (telegram + webchat)
    const notifs = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE payload->>'type' = 'digest' AND status = 'sent'",
    );
    expect(singleRow(notifs).n).toBeGreaterThanOrEqual(1);

    // (1) повторный срабатывание таймера в тот же день — 0 новых строк
    await tickCycle("digest-check");
    const total = await query("SELECT count(*)::int AS n FROM daily_digests WHERE user_id = $1", [userId]);
    expect(singleRow(total).n).toBe(1);
  });

  it("(2) сбой доставки: failed + 1 повтор + алерт к DIGEST_ALERT_TIME", async () => {
    // «другой день» — другой TZ (календарная дата отлична)
    const otherTz = tzForOtherDay();
    const otherToday = dateStrOf(new Date(), otherTz);
    try {
      await query("UPDATE users SET timezone = $1 WHERE id = $2", [otherTz, userId]);
      // telegram -> чат с гарантированным 400
      await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [BAD_CHAT, userId]);
      failChat400 = BAD_CHAT;

      const t = await tickCycle("digest-check");
      expect(t.started, JSON.stringify(t)).toBe(true);
      const dig2 = await query(
        "SELECT * FROM daily_digests WHERE user_id = $1 AND digest_date = $2::date",
        [userId, otherToday],
      );
      expect(dig2.rows.length).toBe(1);
      const failed = dig2.rows[0] as { id: string; status: string };
      expect(failed.status).toBe("failed");

      // алерт (к DIGEST_ALERT_TIME нет sent): audit + уведомление
      // (>=1: фоновый 60-с цикл теоретически может отправить параллельно;
      // анти-спам «1/день» закреплён hasDigestAlert + unit-логикой)
      const alertAudit = await query(
        "SELECT count(*)::int AS n FROM agent_actions WHERE action = 'digest_alert' AND payload->>'digest_date' = $1",
        [otherToday],
      );
      expect(singleRow(alertAudit).n).toBeGreaterThanOrEqual(1);
      const alertNotif = await query(
        "SELECT count(*)::int AS n FROM notifications WHERE payload->>'type' = 'digest_alert' AND payload->>'digest_date' = $1",
        [otherToday],
      );
      expect(singleRow(alertNotif).n).toBeGreaterThanOrEqual(1);

      // повтор: ровно 1 (после retryDelayMs), затем отдача; дублей строк нет
      const ds = createDigestService(cfg, { outbox: app.outbox, retryDelayMs: 1, digestAlertTime: "00:00" });
      const agent = { id: agentId, user_id: userId, tz: otherTz };
      await new Promise((r) => setTimeout(r, 50));
      const r2 = await ds.runForAgent(agent);
      expect(r2.status).toBe("failed"); // вторая попытка тоже провалилась
      const failedCnt = await query(
        "SELECT count(*)::int AS n FROM notifications WHERE payload->>'digest_id' = $1 AND status = 'failed'",
        [failed.id],
      );
      expect(singleRow(failedCnt).n).toBeGreaterThanOrEqual(2);
      const r3 = await ds.runForAgent(agent);
      expect(r3.skipped).toContain("retry exhausted"); // третий запуск — без отправки
      const total = await query("SELECT count(*)::int AS n FROM daily_digests WHERE user_id = $1", [userId]);
      expect(singleRow(total).n).toBe(2);
    } finally {
      // восстановление (даже при падении assert — изоляция следующих тестов)
      failChat400 = 0;
      await query("UPDATE users SET telegram_user_id = $1, timezone = $2 WHERE id = $3", [GOOD_CHAT, TZ, userId]);
    }
  });

  it("(3a) напоминание: remind_at наступил -> 30-с цикл доставляет (notifications + sent)", async () => {
    // защита от «утечшего» состояния предыдущих тестов
    failChat400 = 0;
    await query("UPDATE users SET telegram_user_id = $1, timezone = $2 WHERE id = $3", [GOOD_CHAT, TZ, userId]);
    await query("UPDATE notification_settings SET quiet_hours = NULL WHERE user_id = $1", [userId]);
    const remRes = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'тест: срок наступил')
       RETURNING id`,
      [userId],
    );
    const remId = (remRes.rows[0] as { id: string }).id;
    // реальный 30-секундный таймер цикла 'reminders' (не ручной тик)
    await waitFor(
      async () => (await query("SELECT status FROM reminders WHERE id = $1", [remId])).rows[0]!.status === "sent",
      "30s-цикл доставляет напоминание",
      90_000,
    );
    const notif = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1 AND status = 'sent'",
      [remId],
    );
    expect(singleRow(notif).n).toBeGreaterThanOrEqual(1);
  }, 150_000);

  it("(3b) тихие часы: remind_at сдвигается до конца окна, отправки нет", async () => {
    await query("UPDATE notification_settings SET quiet_hours = '[0,24)'::int4range WHERE user_id = $1", [userId]);
    const rem2 = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'тихие часы')
       RETURNING id`,
      [userId],
    );
    const rem2Id = (rem2.rows[0] as { id: string }).id;
    const rs = new ReminderService({ outbox: app.outbox, log: () => {} });
    await rs.tickForAgent({ id: agentId, user_id: userId, tz: TZ });
    // ожидание: сдвиг выполнен (нашим тиком или фоновым 30-с — эффект один)
    await waitFor(
      async () => {
        const r = await query("SELECT remind_at, status FROM reminders WHERE id = $1", [rem2Id]);
        const row = r.rows[0] as { remind_at: Date; status: string };
        return row.remind_at.getTime() > Date.now() && row.status === "pending";
      },
      "сдвиг в тихие часы",
      60_000,
    );
    const notif = await query("SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1", [rem2Id]);
    expect(singleRow(notif).n).toBe(0);
    // восстановление
    await query("UPDATE notification_settings SET quiet_hours = NULL WHERE user_id = $1", [userId]);
    await query("UPDATE reminders SET status = 'cancelled' WHERE id = $1", [rem2Id]);
  }, 120_000);

  it("(3c) 3 неудачные отправки -> failed + алерт", async () => {
    await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [BAD_CHAT, userId]);
    failChat400 = BAD_CHAT;
    const rem3 = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'fail x3')
       RETURNING id`,
      [userId],
    );
    const rem3Id = (rem3.rows[0] as { id: string }).id;
    const rsFail = new ReminderService({ outbox: app.outbox, backoffMs: [1, 1, 1], maxAttempts: 3, log: () => {} });
    const agent = { id: agentId, user_id: userId, tz: TZ };
    await rsFail.tickForAgent(agent);
    await new Promise((r) => setTimeout(r, 30));
    await rsFail.tickForAgent(agent);
    await new Promise((r) => setTimeout(r, 30));
    await rsFail.tickForAgent(agent);
    const row = await query("SELECT status FROM reminders WHERE id = $1", [rem3Id]);
    expect((row.rows[0] as { status: string }).status).toBe("failed");
    const failedNotif = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1 AND status = 'failed'",
      [rem3Id],
    );
    expect(singleRow(failedNotif).n).toBeGreaterThanOrEqual(3);
    const alert = await query(
      "SELECT count(*)::int AS n FROM agent_actions WHERE action = 'reminder_delivery_failed' AND entity_id = $1",
      [rem3Id],
    );
    expect(singleRow(alert).n).toBeGreaterThanOrEqual(1);
    // восстановление
    failChat400 = 0;
    await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [GOOD_CHAT, userId]);
  });

  it("(3d) rrule FREQ=DAILY: после отправки remind_at = следующее срабатывание, статус pending", async () => {
    const rem4 = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message, rrule)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'ежедневно', 'FREQ=DAILY')
       RETURNING id, remind_at`,
      [userId],
    );
    const { id: rem4Id, remind_at: oldAt } = rem4.rows[0] as { id: string; remind_at: Date };
    // доставка — фоновым 30-с циклом (без ручного тика: гонка исключена);
    // эффект один: sent + сдвиг remind_at на +1 день, статус pending
    await waitFor(
      async () => {
        const r = await query("SELECT status, remind_at FROM reminders WHERE id = $1", [rem4Id]);
        const row = r.rows[0] as { status: string; remind_at: Date };
        const diff = row.remind_at.getTime() - oldAt.getTime();
        return row.status === "pending" && diff > 20 * 3600_000 && diff < 28 * 3600_000;
      },
      "rrule-сдвиг на следующее срабатывание",
      90_000,
    );
    const notif = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1 AND status = 'sent'",
      [rem4Id],
    );
    expect(singleRow(notif).n).toBeGreaterThanOrEqual(1);
    await query("UPDATE reminders SET status = 'cancelled' WHERE id = $1", [rem4Id]);
  }, 120_000);

  it("(4) задание с дедлайном при создании получает напоминание (due_at - 1 day, default-канал)", async () => {
    const dueAt = new Date(Date.now() + 3 * 86400_000);
    const res = await fetch(`${base}/v1/assignments`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "ДЗ с дедлайном", due_at: dueAt.toISOString() }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };
    const rem = await query(
      "SELECT channel, remind_at FROM reminders WHERE entity_type = 'assignment' AND entity_id = $1",
      [created.id],
    );
    expect(rem.rows.length).toBe(1);
    const r = rem.rows[0] as { channel: string; remind_at: Date };
    expect(r.channel).toBe("telegram");
    expect(Math.abs(r.remind_at.getTime() - (dueAt.getTime() - 86400_000))).toBeLessThan(1000);
  });

  it("backfill: напоминания для существующих заданий, однократно", async () => {
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'Старое ДЗ без напоминания', now() + interval '5 days', 'todo')`,
      [userId],
    );
    const created = await runReminderBackfill(true);
    expect(created).toBeGreaterThanOrEqual(1);
    const rem = await query(
      `SELECT r.id FROM reminders r
       JOIN assignments a ON a.id = r.entity_id
       WHERE a.title = 'Старое ДЗ без напоминания'`,
    );
    expect(rem.rows.length).toBe(1);
    // повтор без --force: гвард (agent_actions) — 0 созданных
    const again = await runReminderBackfill(false);
    expect(again).toBe(0);
  });
});
