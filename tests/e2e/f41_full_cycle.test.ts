/**
 * tests/e2e/f41_full_cycle.test.ts — F4-1 сценарий (1): ПОЛНЫЙ цикл доверия.
 *
 * источник (мок-HTTP, 3 элемента) -> обход (цикл 'monitor') ->
 * подтверждение 2 шт. (1 через бота: inline-кнопка в Telegram,
 * 1 через web: POST /v1/scraped/:id) -> задания -> утренний план
 * (черновик + мок-LLM-подстройка) -> дайджест (идемпотентно, LLM-текст) ->
 * напоминание по дедлайну (с тихими часами) -> статус (GET /v1/status
 * + /status в боте).
 *
 * Инфраструктура: реальный процесс-сервер (startServer, workers: true),
 * реальный PG (compose), моки LLM/Telegram/источник — tests/e2e/mocks.
 * Время — управляемое (паттерн F2-4: morning_digest_at/planner.run_at
 * ставятся в «уже прошло», циклы — ручные тики POST /v1/internal/cycles).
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
const BOT_CHAT = 910_001;
const DIGEST_LLM_TEXT = "E2E-LLM-дайджест: день под контролем";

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
    headers: { authorization: `Bearer ${testConfig().personalToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : null };
}

async function tickCycle(name: string): Promise<{ started: boolean; reason?: string }> {
  const res = await fetch(`${base}/v1/internal/cycles/${name}`, {
    method: "POST",
    headers: { "x-internal-token": testConfig().internalToken },
  });
  const text = await res.text();
  expect(res.status, `tick ${name} -> ${res.status}: ${text}`).toBe(202);
  return JSON.parse(text) as { started: boolean; reason?: string };
}

async function waitFor(fn: () => Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function assignmentCount(): Promise<number> {
  return singleRow(await query("SELECT count(*)::int AS n FROM assignments WHERE user_id = $1", [userId])).n as number;
}

beforeAll(async () => {
  llmExtract = await createMockLlm();
  llmGen = await createMockLlm();
  tg = await createMockTelegram();
  source = await createMockSource("<html><body>кафедра: 3 новых элемента</body></html>");
  const baseCfg = testConfig();
  const cfg = {
    ...baseCfg,
    llmExtraction: { ...baseCfg.llmExtraction, baseUrl: `${llmExtract.url}/v1` },
    llmGeneration: { ...baseCfg.llmGeneration, baseUrl: `${llmGen.url}/v1` },
    telegramBaseUrl: tg.url,
    // таймеры-помехи глушим: ручные тики ниже дают детерминированный порядок
    workerDispatchSeconds: 3600,
    monitorCronMinutes: 3600,
  };
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  // дайджест-таймер не должен сработать раньше manual-тика: время в будущем
  await query("UPDATE notification_settings SET morning_digest_at = '23:59' WHERE user_id = $1", [userId]);
  // автоимпорт: confidence >= 0.9 (элемент №3 ниже). Настройка фичи — в
  // agent_features.settings (FeatureService), НЕ в agents.settings.
  await query(
    `INSERT INTO agent_features (agent_id, feature_key, enabled, settings)
     SELECT a.id, 'monitoring', true, '{"auto_import":true}'::jsonb
     FROM agents a WHERE a.user_id = $1 AND a.is_active
     ON CONFLICT (agent_id, feature_key)
     DO UPDATE SET enabled = true, settings = agent_features.settings || EXCLUDED.settings`,
    [userId],
  );
  app = await startServer(cfg, 0, () => {}, { workers: true });
  base = `http://127.0.0.1:${app.port}`;
  // линковка бота: /start -> users.telegram_user_id (F3-1)
  tg.sendUserMessage(BOT_CHAT, "/start");
}, 180_000);

afterAll(async () => {
  await app.close();
  await Promise.all([llmExtract.stop(), llmGen.stop(), tg.stop(), source.stop()]);
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F4-1 (1): полный цикл доверия (мок-источник -> ... -> статус)", () => {
  it("бот линкуется: /start -> telegram_user_id; источник создан", async () => {
    await waitFor(
      async () => {
        // bigint -> string (pg): нормализуем в number (chat_id < 2^53)
        const row = (await query("SELECT telegram_user_id FROM users WHERE id = $1", [userId])).rows[0] as { telegram_user_id: string | null };
        return row.telegram_user_id !== null && Number(row.telegram_user_id) === BOT_CHAT;
      },
      "/start -> линковка",
    );
    const r = await api("POST", "/v1/sources", { kind: "site", title: "Кафедра", url: source.url, check_interval: 1 });
    expect(r.status).toBe(201);
  }, 60_000);

  it("обход: 3 элемента (2 в очередь подтверждения, 1 автоимпорт >= 0.9)", async () => {
    // 2 элемента < 0.9 (очередь подтверждения), 1 элемент 0.95 (автоимпорт)
    llmExtract.setContent(
      JSON.stringify([
        { item_kind: "assignment", title: "ДЗ-бот-1", external_id: "e2e-hw-1", confidence: 0.8 },
        { item_kind: "assignment", title: "ДЗ-web-1", external_id: "e2e-hw-2", confidence: 0.8 },
        { item_kind: "assignment", title: "ДЗ-авто-1", external_id: "e2e-hw-3", confidence: 0.95 },
      ]),
    );
    const t = await tickCycle("monitor");
    expect(t.started, JSON.stringify(t)).toBe(true);
    const cnt = singleRow(await query("SELECT count(*)::int AS n FROM scraped_items")).n as number;
    expect(cnt).toBe(3);
    // автоимпорт: задание создано сразу, item imported
    const auto = await query("SELECT import_status FROM scraped_items WHERE external_id = 'e2e-hw-3'");
    expect((auto.rows[0] as { import_status: string }).import_status).toBe("imported");
    const pending = await query("SELECT count(*)::int AS n FROM scraped_items WHERE import_status = 'new'");
    expect(pending.rows[0]!.n as number).toBe(2);
    // очередь подтверждения: уведомления в TG с inline-кнопками (Outbox -> drain)
    await tickCycle("dispatch");
    await waitFor(() => Promise.resolve(tg.inlineCallbacks().some((c) => c.startsWith("scraped:") && c.endsWith(":import"))), "TG: кнопки подтверждения");
  }, 120_000);

  it("подтверждение через БОТА: inline-кнопка -> задание", async () => {
    const itemRow = (await query("SELECT id FROM scraped_items WHERE external_id = 'e2e-hw-1'")).rows[0] as { id: string };
    const cb = tg
      .inlineCallbacks()
      .find((c) => c.startsWith("scraped:") && c.endsWith(":import") && c.includes(itemRow.id));
    expect(cb, "кнопка для e2e-hw-1").toBeTruthy();
    const before = await assignmentCount();
    tg.sendCallbackQuery("cb-e2e-1", cb!);
    await waitFor(async () => (await assignmentCount()) === before + 1, "бот: импорт задания");
    const st = (await query("SELECT import_status FROM scraped_items WHERE external_id = 'e2e-hw-1'")).rows[0] as { import_status: string };
    expect(st.import_status).toBe("imported");
  }, 120_000);

  it("подтверждение через WEB: POST /v1/scraped/:id -> задание", async () => {
    const row = (await query("SELECT id FROM scraped_items WHERE external_id = 'e2e-hw-2'")).rows[0] as { id: string };
    const before = await assignmentCount();
    const r = await api("POST", `/v1/scraped/${row.id}`, { decision: "import" });
    expect(r.status).toBe(200);
    await waitFor(async () => (await assignmentCount()) === before + 1, "web: импорт задания");
  }, 60_000);

  it("утренний план: черновик + мок-LLM-подстройка (no-op patch -> финал=черновик, refined)", async () => {
    // дедлайн в будущем: источник блоков дет-черновика
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status) VALUES ($1, 'Отчёт-план', now() + interval '5 days', 'todo')`,
      [userId],
    );
    await query(
      `UPDATE agents SET settings = (COALESCE(settings, '{}'::jsonb) || $2::jsonb) WHERE user_id = $1`,
      [userId, JSON.stringify({ planner: { run_at: "00:00" }, digest: { llm_text: true } })],
    );
    // valid no-op patch: подстройка прошла, изменения нулевые
    llmGen.setPlanRefine(JSON.stringify({ moves: [], skips: [], merges: [], explanations: [] }));
    const t = await tickCycle("plan");
    expect(t.started, JSON.stringify(t)).toBe(true);
    await waitFor(async () => {
      const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
      const r = await query("SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1 AND period_start = $2::date", [userId, today]);
      return (r.rows[0]!.n as number) >= 1;
    }, "study_plans: план дня");
    const items = singleRow(
      await query(`SELECT count(*)::int AS n FROM study_plan_items spi JOIN study_plans sp ON sp.id = spi.plan_id WHERE sp.user_id = $1`, [userId]),
    ).n as number;
    expect(items).toBeGreaterThanOrEqual(1);
    // LLM-вызов (generation) зафиксирован в аудите
    const llmAudit = singleRow(await query(`SELECT count(*)::int AS n FROM agent_actions WHERE action = 'llm_call' AND payload->>'ok' = 'true'`)).n as number;
    expect(llmAudit).toBeGreaterThanOrEqual(1);
    // идемпотентность: повторный тик — 0 новых строк
    const before = singleRow(await query("SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1", [userId])).n as number;
    await tickCycle("plan");
    const after = singleRow(await query("SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1", [userId])).n as number;
    expect(after).toBe(before);
  }, 120_000);

  it("дайджест: одна строка, LLM-текст, план в payload; повтор — 0 дублей", async () => {
    llmGen.setContent(DIGEST_LLM_TEXT);
    await query("UPDATE notification_settings SET morning_digest_at = '00:00' WHERE user_id = $1", [userId]);
    await tickCycle("digest-check");
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    await waitFor(async () => {
      const r = await query("SELECT count(*)::int AS n FROM daily_digests WHERE user_id = $1 AND digest_date = $2::date", [userId, today]);
      return (r.rows[0]!.n as number) >= 1;
    }, "daily_digests: строка");
    const row = (await query("SELECT * FROM daily_digests WHERE user_id = $1 AND digest_date = $2::date", [userId, today])).rows[0] as {
      status: string;
      payload: { agenda: Array<{ kind: string }>; text: string };
    };
    expect(row.status).toBe("sent");
    expect(row.payload.text).toBe(DIGEST_LLM_TEXT);
    expect(row.payload.agenda.map((a) => a.kind)).toContain("study_block");
    // идемпотентность
    await tickCycle("digest-check");
    const total = singleRow(await query("SELECT count(*)::int AS n FROM daily_digests WHERE user_id = $1", [userId])).n as number;
    expect(total).toBe(1);
    // доставка: TG получил дайджест
    await waitFor(() => Promise.resolve(tg.sentMessages.some((m) => m.text.includes(DIGEST_LLM_TEXT))), "TG: дайджест доставлен");
  }, 120_000);

  it("напоминание по дедлайну: remind_at наступил -> доставка (цикл 'reminders')", async () => {
    const rem = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'E2E: дедлайн наступил')
       RETURNING id`,
      [userId],
    );
    const remId = (rem.rows[0] as { id: string }).id;
    await tickCycle("reminders");
    await waitFor(async () => (await query("SELECT status FROM reminders WHERE id = $1", [remId])).rows[0]!.status === "sent", "reminders: sent");
    const notif = singleRow(await query("SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1 AND status = 'sent'", [remId])).n as number;
    expect(notif).toBeGreaterThanOrEqual(1);
    await waitFor(() => Promise.resolve(tg.sentMessages.some((m) => m.text.includes("E2E: дедлайн наступил"))), "TG: напоминание");
  }, 120_000);

  it("тихие часы: remind_at сдвигается до конца окна, отправки нет", async () => {
    await query("UPDATE notification_settings SET quiet_hours = '[0,24)'::int4range WHERE user_id = $1", [userId]);
    const rem2 = await query(
      `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, channel, message)
       VALUES ($1, 'assignment', gen_random_uuid(), now() - interval '1 minute', 'telegram', 'E2E: тихие часы')
       RETURNING id`,
      [userId],
    );
    const rem2Id = (rem2.rows[0] as { id: string }).id;
    await tickCycle("reminders");
    await waitFor(async () => {
      const row = (await query("SELECT remind_at, status FROM reminders WHERE id = $1", [rem2Id])).rows[0] as { remind_at: Date; status: string };
      return row.remind_at.getTime() > Date.now() && row.status === "pending";
    }, "сдвиг в тихие часы");
    const notif = singleRow(await query("SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1", [rem2Id])).n as number;
    expect(notif).toBe(0);
    // восстановление
    await query("UPDATE notification_settings SET quiet_hours = NULL WHERE user_id = $1", [userId]);
    await query("UPDATE reminders SET status = 'cancelled' WHERE id = $1", [rem2Id]);
  }, 120_000);

  it("статус: GET /v1/status с реальными данными; /status в боте — текстом", async () => {
    const r = await api<{ sources: unknown[]; digests: { total: number }; runs: { by_kind: unknown[] } }>("GET", "/v1/status");
    expect(r.status).toBe(200);
    expect(r.json!.sources.length).toBeGreaterThanOrEqual(1);
    expect(r.json!.digests.total).toBeGreaterThanOrEqual(1);
    expect(r.json!.runs.by_kind.length).toBeGreaterThanOrEqual(1);
    // бот: /status -> сводка текстом (formatStatusText)
    tg.sendUserMessage(BOT_CHAT, "/status");
    await waitFor(
      () => Promise.resolve(tg.sentMessages.some((m) => m.chat_id === BOT_CHAT && m.text.includes("Дайджесты") && m.text.includes("Источники"))),
      "TG: /status сводка",
    );
  }, 120_000);
});
