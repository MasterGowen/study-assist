/**
 * tests/e2e/f41_degradation.test.ts — F4-1 сценарий (4): деградации.
 *
 * (1) LLM-даун (500, 3 попытки адаптера):
 *     - monitor: extract_error, элементы НЕ создаются (принцип 6);
 *     - plan: финал = дет-черновик (LLM-вызов в аудите с ошибкой);
 *     - digest: шаблонный текст (LLM-сбой -> fallback);
 *     процесс жив (health 200) на всех этапах.
 * (2) Telegram-даун:
 *     - Bot API 500 (транзиентный сбой): уведомление остаётся pending
 *       (повтор по backoff), процесс жив;
 *     - Bot API 400 (перманентный сбой чата): уведомление failed,
 *       процесс жив (контракт F2-3: 4xx -> failed, 429/5xx/сеть -> повтор).
 *
 * Реальный процесс-сервер (workers: true) + реальный PG + моки (mocks/).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "../integration/helpers.js";
import { testConfig } from "../integration/config.js";
import { createMockLlm, type MockLlm } from "./mocks/llm.js";
import { createMockTelegram, type MockTelegram } from "./mocks/telegram.js";
import { createMockSource, type MockSource } from "./mocks/source.js";

const TZ = "Europe/Moscow";
const BOT_CHAT = 910_101;
const baseCfg = testConfig();

let llmExtract: MockLlm;
let llmGen: MockLlm;
let tg: MockTelegram;
let source: MockSource;
let app: AppHandle;
let base = "";
let userId = "";

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T | null }> {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${baseCfg.personalToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : null };
}

async function tick(name: string): Promise<{ started: boolean; reason?: string }> {
  const res = await fetch(`${base}/v1/internal/cycles/${name}`, {
    method: "POST",
    headers: { "x-internal-token": baseCfg.internalToken, "content-type": "application/json" },
  });
  const text = await res.text();
  expect(res.status, `tick ${name} -> ${res.status}: ${text}`).toBe(202);
  return JSON.parse(text);
}

async function processAlive(): Promise<boolean> {
  try {
    const r = await fetch(`${base}/v1/health`);
    return r.ok;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  llmExtract = await createMockLlm();
  llmGen = await createMockLlm();
  tg = await createMockTelegram();
  source = await createMockSource("<html><body>degradation-e2e</body></html>");
  const cfg = {
    ...baseCfg,
    llmExtraction: { ...baseCfg.llmExtraction, baseUrl: `${llmExtract.url}/v1` },
    llmGeneration: { ...baseCfg.llmGeneration, baseUrl: `${llmGen.url}/v1` },
    telegramBaseUrl: tg.url,
    workerDispatchSeconds: 3600,
    monitorCronMinutes: 3600,
  };
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  app = await startServer(cfg, 0, () => {}, { workers: true });
  base = `http://127.0.0.1:${app.port}`;
  tg.sendUserMessage(BOT_CHAT, "/start");
  // линковка обязательна: без telegram_user_id доставка -> failed («нет линковки»)
  const t0 = Date.now();
  for (;;) {
    // bigint -> string (pg): нормализуем в number (chat_id < 2^53)
    const row = (await query("SELECT telegram_user_id FROM users WHERE id = $1", [userId])).rows[0] as { telegram_user_id: string | null };
    if (row.telegram_user_id !== null && Number(row.telegram_user_id) === BOT_CHAT) break;
    if (Date.now() - t0 > 30_000) throw new Error("бот не линкуется: /start не обработан");
    await new Promise((r) => setTimeout(r, 250));
  }
}, 180_000);

afterAll(async () => {
  await app.close();
  await Promise.all([llmExtract.stop(), llmGen.stop(), tg.stop(), source.stop()]);
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F4-1 (4): деградации (LLM-даун / Telegram-даун), процесс жив", () => {
  it("LLM-даун: monitor -> extract_error, 0 элементов", async () => {
    const r = await api<{ id: string }>("POST", "/v1/sources", { kind: "site", title: "Deg-src", url: source.url, check_interval: 1 });
    expect(r.status).toBe(201);
    llmExtract.setDown(true);
    const t = await tick("monitor");
    expect(t.started, JSON.stringify(t)).toBe(true);
    const src = (await query("SELECT last_status FROM sources WHERE id = $1", [r.json!.id])).rows[0] as { last_status: string | null };
    expect(src.last_status, "extract_error-статус источника").toContain("extract_error");
    const items = singleRow(await query("SELECT count(*)::int AS n FROM scraped_items WHERE source_id = $1", [r.json!.id])).n as number;
    expect(items).toBe(0);
    expect(await processAlive()).toBe(true);
    llmExtract.setDown(false);
  }, 120_000);

  it("LLM-даун: план = черновик (items созданы, llm_call с ошибкой в аудите)", async () => {
    llmGen.setDown(true);
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status) VALUES ($1, 'Deg-отчёт', now() + interval '5 days', 'todo')`,
      [userId],
    );
    await query(
      `UPDATE agents SET settings = (COALESCE(settings, '{}'::jsonb) || $2::jsonb) WHERE user_id = $1`,
      [userId, JSON.stringify({ planner: { run_at: "00:00" }, digest: { llm_text: true } })],
    );
    const t = await tick("plan");
    expect(t.started, JSON.stringify(t)).toBe(true);
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const plans = singleRow(await query("SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1 AND period_start = $2::date", [userId, today])).n as number;
    expect(plans).toBeGreaterThanOrEqual(1); // финал = дет-черновик: план НЕ потерялся
    const items = singleRow(
      await query(`SELECT count(*)::int AS n FROM study_plan_items spi JOIN study_plans sp ON sp.id = spi.plan_id WHERE sp.user_id = $1`, [userId]),
    ).n as number;
    expect(items).toBeGreaterThanOrEqual(1);
    const failedLlm = singleRow(await query(`SELECT count(*)::int AS n FROM agent_actions WHERE action = 'llm_call' AND payload->>'ok' = 'false'`)).n as number;
    expect(failedLlm).toBeGreaterThanOrEqual(1);
    expect(await processAlive()).toBe(true);
  }, 120_000);

  it("LLM-даун: дайджест = шаблонный текст (fallback), строка создана", async () => {
    // llmGen всё ещё down (выше) — дайджест должен деградировать на шаблон
    await query("UPDATE notification_settings SET morning_digest_at = '00:00' WHERE user_id = $1", [userId]);
    const t = await tick("digest-check");
    expect(t.started, JSON.stringify(t)).toBe(true);
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const row = (await query("SELECT * FROM daily_digests WHERE user_id = $1 AND digest_date = $2::date", [userId, today])).rows[0] as {
      status: string;
      payload: { text: string };
    };
    expect(row).toBeTruthy();
    expect(row.payload.text.startsWith("Доброе утро! Дайджест на"), "шаблонный текст (LLM down)").toBe(true);
    expect(await processAlive()).toBe(true);
    llmGen.setDown(false);
  }, 120_000);

  it("Telegram-даун (500): уведомление в pending (повтор), процесс жив", async () => {
    tg.setAllFail500(true);
    const rem = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'E2E deg: 500')
       RETURNING id`,
      [userId],
    );
    const remId = (rem.rows[0] as { id: string }).id;
    await tick("reminders");
    const notif = (await query("SELECT status FROM notifications WHERE reminder_id = $1 ORDER BY sent_at DESC LIMIT 1", [remId])).rows[0] as
      | { status: string }
      | undefined;
    expect(notif, "уведомление создано попыткой доставки").toBeTruthy();
    expect(notif!.status).toBe("pending"); // транзиентный сбой -> повтор (не failed)
    const remRow = (await query("SELECT status FROM reminders WHERE id = $1", [remId])).rows[0] as { status: string };
    expect(remRow.status).toBe("pending");
    expect(await processAlive()).toBe(true);
    tg.setAllFail500(false);
    await query("UPDATE reminders SET status = 'cancelled' WHERE id = $1", [remId]);
  }, 120_000);

  it("Telegram 400 (перманентно): уведомление failed, процесс жив", async () => {
    tg.setChatFail400(BOT_CHAT);
    const rem = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'E2E deg: 400')
       RETURNING id`,
      [userId],
    );
    const remId = (rem.rows[0] as { id: string }).id;
    await tick("reminders");
    const notif = (await query("SELECT status FROM notifications WHERE reminder_id = $1 ORDER BY sent_at DESC LIMIT 1", [remId])).rows[0] as
      | { status: string }
      | undefined;
    expect(notif, "уведомление создано попыткой доставки").toBeTruthy();
    expect(notif!.status).toBe("failed"); // 4xx -> перманентный сбой (контракт F2-3)
    expect(await processAlive()).toBe(true);
    tg.setChatFail400(0);
    await query("UPDATE reminders SET status = 'cancelled' WHERE id = $1", [remId]);
  }, 120_000);
});
