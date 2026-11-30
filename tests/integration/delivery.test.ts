/**
 * tests/integration/delivery.test.ts — F2-3 (критерии 1–4):
 *  1. enqueue -> notifications status='pending'; drain -> 'sent' c sent_at;
 *     перманентная ошибка (400) -> 'failed' + error; 429 -> возврат в
 *     'pending' (повтор на следующем цикле) + audit outbox_deliver;
 *  2. мок-Bot API (локальный HTTP-эмьюлейтор): sendMessage уходит
 *     (text + inline_keyboard); long-polling доставляет callback_query
 *     в handler (ImportService.confirm) + answerCallbackQuery;
 *  3. WS-клиент: hello по токену; enqueue webchat -> событие
 *     'notification'; event 'scraped' доставляется; чужой токен -> 401;
 *  4. линковка: /start в боте -> users.telegram_user_id; CLI
 *     scripts/link-telegram.ts <chatId> -> перелинковка; drain шлёт
 *     именно в привязанный chat.
 *
 * LLM не нужен (confirm работает без извлечения); Bot API — мок.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import type { AppConfig } from "../../src/config.js";

let cfg: AppConfig = testConfig();
const TOKEN = cfg.personalToken;
let app: AppHandle;
let base = "";
let userId = "";
let tgServer: Server;
let tgPort = 0;

// ---- мок-Bot API: очередь updates + лог отправок ----
interface TgUpdateLike {
  update_id: number;
  message?: { message_id: number; chat: { id: number; first_name?: string }; text?: string };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } };
}
let pendingUpdates: TgUpdateLike[] = [];
let nextUpdateId = 1;
const sentMessages: Array<{ chat_id: number; text: string; reply_markup?: { inline_keyboard?: unknown } }> = [];
const answeredCallbacks: Array<{ callback_query_id: string; text: string }> = [];
/** chat_id, для которого sendMessage отвечает 400 (перманентный сбой). */
let failChat400 = 0;
/** chat_id, для которого sendMessage отвечает 429 (flood). */
let floodChat429 = 0;

// ---- ожидания ----
async function waitFor(fn: () => boolean | Promise<boolean>, what: string, timeoutMs = 15000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  // мок-Bot API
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
        if (body && floodChat429 !== 0 && body.chat_id === floodChat429) {
          send(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } });
          return;
        }
        if (body) sentMessages.push(body as unknown as (typeof sentMessages)[number]);
        send(200, { ok: true, result: { message_id: sentMessages.length, chat: { id: body?.chat_id ?? 0 } } });
        return;
      }
      if (url.pathname.endsWith("/answerCallbackQuery")) {
        if (body) answeredCallbacks.push(body as unknown as (typeof answeredCallbacks)[number]);
        send(200, { ok: true, result: true });
        return;
      }
      send(404, { ok: false, error_code: 404, description: "not found" });
    });
  });
  await new Promise<void>((r) => tgServer.listen(0, "127.0.0.1", () => r()));
  tgPort = (tgServer.address() as AddressInfo).port;

  cfg = testConfig({ telegramBaseUrl: `http://127.0.0.1:${tgPort}` });
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
}, 120_000);

afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => tgServer.close(() => r()));
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

function pushUpdate(u: Omit<TgUpdateLike, "update_id">): void {
  pendingUpdates.push({ ...u, update_id: nextUpdateId++ });
}

async function notifRow(id: number) {
  const res = await query("SELECT * FROM notifications WHERE id = $1", [id]);
  return res.rows[0] as
    | { id: number; status: string; error: string | null; sent_at: Date; channel: string; payload: Record<string, unknown> }
    | undefined;
}

async function tgChatId(): Promise<number | null> {
  const res = await query("SELECT telegram_user_id FROM users WHERE id = $1", [userId]);
  const v = (res.rows[0] as { telegram_user_id: string | null }).telegram_user_id;
  // bigint -> string (pg): нормализуем в number (chat_id < 2^53)
  return v == null ? null : Number(v);
}

describe("F2-3: доставка (Outbox + Telegram + WS)", () => {
  it("(1) enqueue -> pending; drain -> sent + sent_at; 400 -> failed; 429 -> pending (повтор)", async () => {
    // webchat: enqueue -> строка pending; drain -> sent
    const row = await app.outbox.enqueue(undefined, userId, "webchat", { type: "test", msg: "hello" });
    expect(row.status).toBe("pending");
    let r = await app.outbox.drainForUser(userId);
    expect(r).toEqual({ sent: 1, failed: 0, retried: 0 });
    const sent = await notifRow(row.id);
    expect(sent!.status).toBe("sent");
    expect(sent!.sent_at).toBeInstanceOf(Date);
    expect(sent!.error).toBeNull();

    // telegram, chat без ответа (400) -> failed + error
    await query("UPDATE users SET telegram_user_id = 424242 WHERE id = $1", [userId]);
    failChat400 = 424242;
    const tgRow = await app.outbox.enqueue(undefined, userId, "telegram", { type: "test", msg: "permanently broken" });
    r = await app.outbox.drainForUser(userId);
    expect(r).toEqual({ sent: 0, failed: 1, retried: 0 });
    const failed = await notifRow(tgRow.id);
    expect(failed!.status).toBe("failed");
    expect(failed!.error).toContain("chat not found");
    failChat400 = 0;

    // 429 (flood) -> возврат в pending (повтор на следующем цикле dispatch)
    await query("UPDATE users SET telegram_user_id = 555001 WHERE id = $1", [userId]);
    floodChat429 = 555001;
    const flRow = await app.outbox.enqueue(undefined, userId, "telegram", { type: "test", msg: "flooded" });
    r = await app.outbox.drainForUser(userId);
    expect(r).toEqual({ sent: 0, failed: 0, retried: 1 });
    const retried = await notifRow(flRow.id);
    expect(retried!.status).toBe("pending");
    expect(retried!.error).toContain("429");
    floodChat429 = 0;

    // повтор после «восстановления»: та же pending-строка доставлена
    r = await app.outbox.drainForUser(userId);
    expect(r).toEqual({ sent: 1, failed: 0, retried: 0 });
    const delivered = await notifRow(flRow.id);
    expect(delivered!.status).toBe("sent");
    // каждый след: audit outbox_deliver (принцип 4)
    const audit = await query(
      "SELECT count(*)::int AS n FROM agent_actions WHERE action = 'outbox_deliver' AND payload->>'channel' = 'telegram'",
    );
    expect(singleRow(audit).n).toBeGreaterThanOrEqual(3);

    // drain пустой очереди — ноль
    r = await app.outbox.drainForUser(userId);
    expect(r).toEqual({ sent: 0, failed: 0, retried: 0 });
  });

  it("(2) мок-Bot API: sendMessage c inline-клавиатурой + callback_query -> handler (confirm)", async () => {
    // (2a) прямой вызов адаптера: text + inline уходит в Bot API
    const before = sentMessages.length;
    await app.telegram!.sendMessage(
      777001,
      "тест с кнопками",
      [[{ text: "✅ Импорт", callback_data: "scraped:abc-123:import" }]],
    );
    expect(sentMessages.length).toBe(before + 1);
    const m = sentMessages[before]!;
    expect(m.chat_id).toBe(777001);
    expect(m.text).toBe("тест с кнопками");
    expect(m.reply_markup!.inline_keyboard).toEqual([[{ text: "✅ Импорт", callback_data: "scraped:abc-123:import" }]]);

    // (2b) callback_query через long polling: scraped item -> confirm(import)
    const srcRes = await query(
      `INSERT INTO sources (user_id, kind, title, check_interval, is_enabled)
       VALUES ($1, 'manual', 'manual-src', '1 hour', true) RETURNING id`,
      [userId],
    );
    const sourceId = (srcRes.rows[0] as { id: string }).id;
    const itemRes = await query(
      `INSERT INTO scraped_items
         (user_id, source_id, external_id, item_kind, title, raw_payload, extraction_confidence, import_status)
       VALUES ($1, $2, 'cb-test-1', 'assignment', 'ДЗ из callback', '{}', 0.8, 'new')
       RETURNING id`,
      [userId, sourceId],
    );
    const itemId = (itemRes.rows[0] as { id: string }).id;

    pushUpdate({
      callback_query: {
        id: "cbq-1",
        from: { id: 777001 },
        data: `scraped:${itemId}:import`,
        message: { message_id: 10, chat: { id: 777001 } },
      },
    });
    await waitFor(
      async () => (await query("SELECT import_status FROM scraped_items WHERE id = $1", [itemId])).rows[0]!.import_status === "imported",
      "callback -> import",
    );
    const a = await query("SELECT count(*)::int AS n FROM assignments WHERE title = 'ДЗ из callback'");
    expect(singleRow(a).n).toBe(1);
    // answerCallbackQuery ушёл в Bot API
    await waitFor(() => answeredCallbacks.some((x) => x.callback_query_id === "cbq-1"), "answerCallbackQuery");
    const ans = answeredCallbacks.find((x) => x.callback_query_id === "cbq-1")!;
    expect(ans.text).toContain("Импортировано");
  });

  it("(3) WS: hello, событие 'notification' при enqueue webchat, 'scraped'; чужой токен -> 401", async () => {
    // корректный токен: hello + события
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/v1/ws?token=${TOKEN}`);
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const hello = await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no hello (401?)")), 5000);
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data)) as { event: string; data: Record<string, unknown> };
        events.push(msg);
        if (msg.event === "hello") {
          clearTimeout(t);
          resolve();
        }
      });
      ws.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
    void hello;
    expect(app.webChannel.connectedCount(userId)).toBe(1);

    // enqueue webchat -> событие notification (data: {notification_id, payload})
    await app.outbox.enqueue(undefined, userId, "webchat", { type: "ws-test", id: 99 });
    await waitFor(
      () =>
        events.some(
          (e) => e.event === "notification" && (e.data as { payload?: { id?: number } }).payload?.id === 99,
        ),
      "ws notification",
    );

    // event 'scraped' (то, что шлёт MonitorWorker для новых элементов)
    await app.outbox.enqueue(undefined, userId, "telegram", { type: "scraped_item", item_id: "x-1" }, null, {
      event: "scraped",
      data: { type: "scraped_item", item_id: "x-1" },
    });
    await waitFor(() => events.some((e) => e.event === "scraped"), "ws scraped");
    ws.close();
    await waitFor(() => app.webChannel.connectedCount(userId) === 0, "ws close");

    // чужой токен: хендшейк 401, hello не приходит
    const bad = new WebSocket(`ws://127.0.0.1:${app.port}/v1/ws?token=wrong-token`);
    const badResult = await new Promise<string>((resolve) => {
      const t = setTimeout(() => resolve("timeout"), 5000);
      bad.on("message", () => {
        clearTimeout(t);
        resolve("got-message");
      });
      bad.on("error", () => {
        clearTimeout(t);
        resolve("error");
      });
      bad.on("close", () => {
        clearTimeout(t);
        resolve("closed");
      });
    });
    expect(["error", "closed"]).toContain(badResult);
  });

  it("(4) линковка: /start -> telegram_user_id; CLI link-telegram -> перелинковка; drain -> именно этот chat", async () => {
    // (4a) /start в боте: long-polling доставляет message, линкуем чат
    pushUpdate({ message: { message_id: 20, chat: { id: 424242, first_name: "Test" }, text: "/start" } });
    await waitFor(async () => (await tgChatId()) === 424242, "/start link");
    const linked = sentMessages.find((m) => m.chat_id === 424242);
    expect(linked).toBeDefined(); // ответ бота на /start
    expect(linked!.text).toContain("424242");
    // audit telegram_linked (принцип 4)
    const audit = await query("SELECT count(*)::int AS n FROM agent_actions WHERE action = 'telegram_linked'");
    expect(singleRow(audit).n).toBeGreaterThanOrEqual(1);

    // (4b) CLI: scripts/link-telegram.ts <chatId> -> перелинковка
    const cli = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/link-telegram.ts", "777001"], {
        cwd: "/projects/study-assist",
        env: {
          ...process.env,
          DATABASE_URL: process.env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study",
          CRYPTO_KEY: cfg.cryptoKey,
          PERSONAL_TOKEN: cfg.personalToken,
          TELEGRAM_BOT_TOKEN: cfg.telegramBotToken,
        },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (out += String(d)));
      child.on("close", (code) => resolve({ code, out }));
    });
    expect(cli.code, cli.out).toBe(0);
    expect(cli.out).toContain("777001");
    expect(await tgChatId()).toBe(777001);

    // (4c) drain шлёт в привязанный chat (777001), а не в старый
    await app.outbox.drainForUser(userId); // расчистка pending-строк предыдущих тестов
    await app.outbox.enqueue(undefined, userId, "telegram", { type: "route-test", to: "linked" });
    const r = await app.outbox.drainForUser(userId);
    expect(r.sent).toBe(1);
    const last = sentMessages[sentMessages.length - 1]!;
    expect(last.chat_id).toBe(777001);
    expect(String(last.text)).toContain("route-test");
  });

  it("GET /v1/notifications: feed (status, limit, чужой status -> 400)", async () => {
    const res = await fetch(`${base}/v1/notifications?limit=100`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ id: string; channel: string; status: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(Number(rows[0]!.id)).toBeGreaterThan(0);
    const bad = await fetch(`${base}/v1/notifications?status=bogus`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(bad.status).toBe(400);
  });
});
