/**
 * tests/integration/telegram_client.test.ts — F3-1 (критерии приёмки):
 *  (1) /today — повестка дня (занятия + дедлайны + план) с учётом TZ;
 *  (2) /add — задание (+progress, +авто-напоминание при включённой фиче);
 *  (3) callback «добавить» импортирует pending-элемент, «пропустить» — игнорирует;
 *  (4) /status — сводка F2-5;
 *  (5) дайджест (F2-4) приходит ботом без дублей (повторный тик — 0 сообщений).
 *
 * Мок-Bot API (локальный HTTP): getUpdates/sendMessage/answerCallbackQuery.
 * ЛLM в /add недостижим (testConfig) -> детерминированный локальный парсер.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import { wallClockToUtc, dateStrOf, addDays } from "../../src/core/timezones.js";
import type { AppConfig } from "../../src/config.js";

const GOOD_CHAT = 555004;
const TZ = "Europe/Moscow";

// ---- мок-Bot API ----
interface TgMsgLike {
  chat_id?: number;
  text?: string;
}
interface TgCbLike {
  callback_query_id?: string;
  text?: string;
}
let pendingUpdates: unknown[] = [];
const sentMessages: TgMsgLike[] = [];
const callbackAnswers: TgCbLike[] = [];

let tgServer: Server;

function startMockBotApi(): Promise<void> {
  tgServer = httpCreateServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const body = data ? (JSON.parse(data) as Record<string, unknown>) : undefined;
      const send = (payload: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname.endsWith("/getUpdates")) {
        const updates = pendingUpdates;
        pendingUpdates = [];
        send({ ok: true, result: updates });
        return;
      }
      if (url.pathname.endsWith("/sendMessage")) {
        if (body) sentMessages.push(body as unknown as TgMsgLike);
        send({ ok: true, result: { message_id: sentMessages.length, chat: { id: body?.chat_id ?? 0 } } });
        return;
      }
      if (url.pathname.endsWith("/answerCallbackQuery")) {
        if (body) callbackAnswers.push(body as unknown as TgCbLike);
        send({ ok: true, result: true });
        return;
      }
      send({ ok: false, error_code: 404, description: "not found" });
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

async function waitFor(fn: () => Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function tickCycle(name: string): Promise<void> {
  // inFlight-гонка с фоновым тиком допустима: эффект проверяется waitFor'ом
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${base}/v1/internal/cycles/${name}`, {
      method: "POST",
      headers: { "x-internal-token": cfg.internalToken },
    });
    if (res.status !== 202) throw new Error(`tick ${name}: HTTP ${res.status}`);
    const out = (await res.json()) as { started: boolean; reason?: string };
    if (out.started) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  // все попытки «уже идёт» — цикл всё равно отработает фоновым тиком;
  // эффект проверит waitFor вызывающего
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status >= 400) throw new Error(`api ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

beforeAll(async () => {
  await startMockBotApi();
  const tgPort = (tgServer.address() as AddressInfo).port;
  cfg = testConfig({ telegramBaseUrl: `http://127.0.0.1:${tgPort}` });
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  const agentRes = await query("SELECT id FROM agents WHERE user_id = $1", [userId]);
  agentId = (agentRes.rows[0] as { id: string }).id;
  await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [GOOD_CHAT, userId]);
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

describe("F3-1: Telegram-бот как клиент", () => {
  it("(1) /today: повестка дня (занятия + дедлайны + план) с учётом TZ", async () => {
    const today = dateStrOf(new Date(), TZ);
    // занятие сегодня 10:00 в TZ пользователя
    await api(
      "POST",
      "/v1/calendar",
      {
        kind: "class",
        title: "Матан: контрольная",
        starts_at: wallClockToUtc(today, "10:00:00", TZ).toISOString(),
        ends_at: wallClockToUtc(today, "12:00:00", TZ).toISOString(),
        location: "ауд. 301",
      },
    );
    // просроченный дедлайн: гарантированно В окне повестки (>= 00:00 сегодня)
    // И в прошлом (overdue). now()-1h ломалось после полуночи (падало на вчера);
    // берём середину [startOfToday, now) — всегда оба условия.
    const startOfToday = wallClockToUtc(today, "00:00:00", TZ).getTime();
    const nowMs = Date.now();
    const overdueDue = new Date(
      startOfToday + Math.max(1, Math.floor((nowMs - startOfToday) / 2)),
    ).toISOString();
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'Старый отчёт', $2, 'todo')`,
      [userId, overdueDue],
    );
    // план-блок на сегодня
    await query(
      `INSERT INTO study_plans (user_id, agent_id, period_start, period_end)
       VALUES ($1, $2, $3::date, $4::date)`,
      [userId, agentId, today, addDays(today, 7)],
    );
    const planRes = await query("SELECT id FROM study_plans WHERE user_id = $1 ORDER BY period_start DESC LIMIT 1", [userId]);
    const planId = (planRes.rows[0] as { id: string }).id;
    await query(
      `INSERT INTO study_plan_items (plan_id, day, title, planned_minutes, status)
       VALUES ($1, $2::date, 'Блок: подготовка к контрольной', 60, 'planned')`,
      [planId, today],
    );

    pendingUpdates.push({ message: { message_id: 1, chat: { id: GOOD_CHAT }, text: "/today" } });
    await waitFor(
      async () => sentMessages.some((m) => typeof m.text === "string" && m.text.includes("Повестка")),
      "/today ответ",
    );
    const reply = sentMessages.find((m) => m.text?.includes("Повестка"))!;
    expect(reply.chat_id).toBe(GOOD_CHAT);
    expect(reply.text).toContain("Матан: контрольная");
    expect(reply.text).toContain("ауд. 301");
    expect(reply.text).toContain("Старый отчёт");
    expect(reply.text).toContain("[Просрочено]");
    expect(reply.text).toContain("Блок: подготовка к контрольной");
  }, 90_000);

  it("(2) /add: задание + авто-напоминание (фича включена)", async () => {
    pendingUpdates.push({
      message: { message_id: 2, chat: { id: GOOD_CHAT }, text: "/add Отчёт по матану, дедлайн 15.12" },
    });
    await waitFor(
      async () => sentMessages.some((m) => typeof m.text === "string" && m.text?.startsWith("✅")),
      "/add ответ",
      90_000,
    );
    const reply = sentMessages.find((m) => m.text?.startsWith("✅"))!;
    expect(reply.text).toContain("Отчёт по матану");
    // локальный парсер (LLM недостижим в testConfig): 15.12 -> 2026-12-15 23:59 TZ
    const a = await query(
      `SELECT due_at, status FROM assignments WHERE title = 'Отчёт по матану' AND user_id = $1`,
      [userId],
    );
    expect(a.rowCount).toBe(1);
    expect((a.rows[0] as { due_at: Date }).due_at.toISOString()).toBe("2026-12-15T20:59:00.000Z");
    // авто-напоминание (хук F2-4, фича 'reminders' включена по умолчанию)
    const rem = await query(
      `SELECT r.remind_at FROM reminders r
       JOIN assignments a ON a.id = r.entity_id
       WHERE a.title = 'Отчёт по матану' AND r.user_id = $1 AND r.entity_type = 'assignment'`,
      [userId],
    );
    expect(rem.rowCount).toBe(1);
  }, 120_000);

  it("(3) callback: «добавить» импортирует, «пропустить» игнорирует", async () => {
    // источник + два pending-элемента
    const src = await api<{ id: string }>("POST", "/v1/sources", {
      kind: "site",
      title: "ИЛС (мок F3-1)",
      url: "http://127.0.0.1:1/never",
    });
    const itemRes = await query(
      `INSERT INTO scraped_items
         (user_id, source_id, external_id, item_kind, title, deadline, raw_payload)
       VALUES
         ($1, $2, 'ext-import', 'assignment', 'Лаба по физике', now() + interval '2 days', '{"src":"test"}'::jsonb),
         ($1, $2, 'ext-ignore', 'announcement', 'Объявление без ценности', NULL, '{"src":"test"}'::jsonb)
       RETURNING id, external_id`,
      [userId, src.id],
    );
    const rows = itemRes.rows as Array<{ id: string; external_id: string }>;
    const importItem = rows.find((r) => r.external_id === "ext-import")!;
    const ignoreItem = rows.find((r) => r.external_id === "ext-ignore")!;

    pendingUpdates.push({
      callback_query: {
        id: "cb-import",
        data: `scraped:${importItem.id}:import`,
        from: { id: 1, is_bot: false, first_name: "t" },
        message: { message_id: 3, chat: { id: GOOD_CHAT }, text: "n" },
      },
    });
    pendingUpdates.push({
      callback_query: {
        id: "cb-ignore",
        data: `scraped:${ignoreItem.id}:ignore`,
        from: { id: 1, is_bot: false, first_name: "t" },
        message: { message_id: 4, chat: { id: GOOD_CHAT }, text: "n" },
      },
    });
    await waitFor(
      async () => callbackAnswers.length >= 2,
      "answerCallbackQuery ×2",
      90_000,
    );
    expect(callbackAnswers.some((c) => c.text === "✅ Импортировано")).toBe(true);
    expect(callbackAnswers.some((c) => c.text === "🗑️ Пропущено")).toBe(true);
    const imp = await query("SELECT import_status FROM scraped_items WHERE id = $1", [importItem.id]);
    expect((imp.rows[0] as { import_status: string }).import_status).toBe("imported");
    const ign = await query("SELECT import_status FROM scraped_items WHERE id = $1", [ignoreItem.id]);
    expect((ign.rows[0] as { import_status: string }).import_status).toBe("ignored");
    const created = await query("SELECT count(*)::int AS n FROM assignments WHERE title = 'Лаба по физике' AND user_id = $1", [userId]);
    expect((created.rows[0] as { n: number }).n).toBe(1);
  }, 120_000);

  it("(4) /status: сводка F2-5", async () => {
    pendingUpdates.push({ message: { message_id: 5, chat: { id: GOOD_CHAT }, text: "/status" } });
    await waitFor(
      async () => sentMessages.some((m) => typeof m.text === "string" && m.text?.includes("LLM 24ч")),
      "/status ответ",
      60_000,
    );
    const reply = sentMessages.find((m) => m.text?.includes("LLM 24ч"))!;
    expect(reply.text).toContain("Агент:");
    expect(reply.text).toContain("Источники: 1");
    expect(reply.text).toContain("подтверждения");
  }, 90_000);

  it("(5) дайджест ботом — ровно 1 доставка, повторный тик — 0", async () => {
    // дайджест-время наступило: 00:00 всегда в прошлом
    await query(`UPDATE notification_settings SET morning_digest_at = '00:00' WHERE user_id = $1`, [userId]);
    const before = sentMessages.filter((m) => m.text?.includes("Дайджест на")).length;
    await tickCycle("digest-check");
    await tickCycle("digest-check");
    await waitFor(
      async () => sentMessages.filter((m) => m.text?.includes("Дайджест на")).length >= before + 1,
      "дайджест-сообщение",
      120_000,
    );
    // анти-дубль: daily_digests ON CONFLICT + enqueue только при новой строке
    await new Promise((r) => setTimeout(r, 5_000));
    expect(sentMessages.filter((m) => m.text?.includes("Дайджест на")).length).toBe(before + 1);
    // напоминание (F2-4) тем же путём: задание с due now+1d -> remind_at=now
    await api(
      "POST",
      "/v1/assignments",
      {
        title: "Срочная лаба",
        due_at: new Date(Date.now() + 86_400_000).toISOString(),
        type: "homework",
      },
    );
    const remBefore = sentMessages.filter((m) => m.text?.includes("Скоро дедлайн: «Срочная лаба»")).length;
    await tickCycle("reminders");
    await waitFor(
      async () => sentMessages.filter((m) => m.text?.includes("Скоро дедлайн: «Срочная лаба»")).length >= remBefore + 1,
      "напоминание",
      120_000,
    );
    await new Promise((r) => setTimeout(r, 5_000));
    expect(sentMessages.filter((m) => m.text?.includes("Скоро дедлайн: «Срочная лаба»")).length).toBe(remBefore + 1);
  }, 300_000);
});
