/**
 * tests/integration/status.test.ts — F2-5 (критерии приёмки):
 *  (1) пустая система (нет циклов) -> GET /v1/status 200 с нулями,
 *      не 500;
 *  (2) после прогона monitor+plan+digest-циклов (мок-окружение)
 *      GET /v1/status возвращает все секции с реальными данными
 *      (runs по kind, sources с last_status, дайджесты, LLM-расход
 *      по llm_call-аудиту, pending);
 *  (3) /status в мок-Telegram отвечает той же сводкой (текст
 *      formatStatusText из того же AgentStatus).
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

const GOOD_CHAT = 555003;

// ---- мок-Bot API (getUpdates/sendMessage) ----
interface TgMessageLike {
  chat_id: number;
  text: string;
}
let pendingUpdates: unknown[] = [];
const sentMessages: TgMessageLike[] = [];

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
        if (body) sentMessages.push(body as unknown as TgMessageLike);
        send(200, { ok: true, result: { message_id: sentMessages.length, chat: { id: body?.chat_id ?? 0 } } });
        return;
      }
      send(404, { ok: false, error_code: 404, description: "not found" });
    });
  });
  return new Promise<void>((r) => tgServer.listen(0, "127.0.0.1", () => r()));
}

/** Мок-страница источника мониторинга (F2-2-паттерн). */
let pageServer: Server;
let pagePort = 0;
function startMockPage(): Promise<void> {
  pageServer = httpCreateServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><p>Новое задание: отчёт по матану</p></body></html>");
  });
  return new Promise<void>((r) => pageServer.listen(0, "127.0.0.1", () => r()));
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

async function getStatus(): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/v1/status`, { headers: { authorization: `Bearer ${cfg.personalToken}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  await startMockBotApi();
  await startMockPage();
  tgPort = (tgServer.address() as AddressInfo).port;
  pagePort = (pageServer.address() as AddressInfo).port;
  cfg = testConfig({
    telegramBaseUrl: `http://127.0.0.1:${tgPort}`,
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
  await new Promise<void>((r) => pageServer.close(() => r()));
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F2-5: /v1/status и /status бота", () => {
  it("(1) пустая система: 200 с нулями, не 500", async () => {
    const s = (await getStatus()) as {
      agent: { id: string; timezone: string; features: Record<string, boolean> };
      runs: { by_kind: unknown[] };
      sources: unknown[];
      digests: { total: number };
      llm: { last_24h: { calls: number }; last_7d: { calls: number } };
      pending: { scraped_new: number; notifications: number };
    };
    expect(s.agent.id).toBe(agentId);
    expect(s.agent.features.planner).toBe(true);
    expect(s.agent.features.reminders).toBe(true);
    // циклы ещё не прогонялись (первый таймерный прогон — через 30/60 c)
    expect(s.runs.by_kind).toEqual([]);
    expect(s.sources).toEqual([]);
    expect(s.digests.total).toBe(0);
    expect(s.llm.last_24h.calls).toBe(0);
    expect(s.llm.last_7d.calls).toBe(0);
    expect(s.pending).toEqual({ scraped_new: 0, notifications: 0 });
  });

  it("(2) после monitor+plan+digest-циклов: все секции с реальными данными", async () => {
    // источник мониторинга (мок-страница) + тик monitor
    const srcRes = await fetch(`${base}/v1/sources`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "site", title: "ИЛС (мок)", url: `http://127.0.0.1:${pagePort}/`, check_interval: 1 }),
    });
    expect(srcRes.status).toBe(201);
    const source = (await srcRes.json()) as { id: string };

    const tm = await tickCycle("monitor");
    expect(tm.started, JSON.stringify(tm)).toBe(true);

    // план: задание с дедлайном +3 дня -> дет-черновик непуст -> LLM-попытка
    // (llm_call-аудит; LLM недостижим в testConfig -> ok=false)
    await query(
      `INSERT INTO assignments (user_id, title, due_at, status)
       VALUES ($1, 'Отчёт по матану', now() + interval '3 days', 'todo')`,
      [userId],
    );
    await query(
      `UPDATE agents SET settings =
         jsonb_set(jsonb_set(COALESCE(settings, '{}'::jsonb), '{planner,run_at}', '"00:00"'::jsonb),
                   '{digest,llm_text}', 'true'::jsonb)
       WHERE user_id = $1`,
      [userId],
    );
    await query("UPDATE notification_settings SET morning_digest_at = '00:00' WHERE user_id = $1", [userId]);
    await query("UPDATE users SET telegram_user_id = $1 WHERE id = $2", [GOOD_CHAT, userId]);

    const tp = await tickCycle("plan");
    expect(tp.started, JSON.stringify(tp)).toBe(true);
    const t2 = await tickCycle("digest-check");
    expect(t2.started, JSON.stringify(t2)).toBe(true);

    // pending: элемент мониторинга, ожидающий подтверждения
    await query(
      `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload)
       VALUES ($1, $2, 'ext-1', 'announcement', 'Новое задание: отчёт по матану', '{}'::jsonb)`,
      [userId, source.id],
    );

    // ---- контракт ответа ----
    const s = (await getStatus()) as {
      agent: { id: string; timezone: string; features: Record<string, boolean> };
      runs: { window_days: number; by_kind: Array<{ run_kind: string; total: number; ok: number; error: number; last_started_at: string | null; last_status: string | null }> };
      sources: Array<{ id: string; title: string; is_enabled: boolean; check_interval: string; last_checked_at: string | null; last_status: string | null; silent: boolean }>;
      digests: { window_days: number; total: number; sent: number; failed: number; pending: number; last_digest_date: string | null; last_status: string | null };
      llm: { last_24h: { calls: number; ok: number; failed: number; tokens_in: number; tokens_out: number }; last_7d: { calls: number } };
      pending: { scraped_new: number; notifications: number };
    };
    // runs: monitor (LLM-сбой -> error), plan и digest (ok)
    const kinds = Object.fromEntries(s.runs.by_kind.map((k) => [k.run_kind, k]));
    expect(kinds.monitor, JSON.stringify(s.runs.by_kind)).toBeDefined();
    expect(kinds.monitor!.total).toBeGreaterThanOrEqual(1);
    expect(kinds.plan).toBeDefined();
    expect(kinds.plan!.total).toBeGreaterThanOrEqual(1);
    expect(kinds.plan!.last_status).toBe("ok");
    expect(kinds.digest).toBeDefined();
    expect(kinds.digest!.last_status).toBe("ok");
    expect(s.runs.window_days).toBe(7);
    // sources: источник с last_status (LLM-сбой обхода зафиксирован)
    expect(s.sources.length).toBe(1);
    expect(s.sources[0]!.id).toBe(source.id);
    expect(s.sources[0]!.is_enabled).toBe(true);
    expect(typeof s.sources[0]!.last_status).toBe("string");
    expect(s.sources[0]!.silent).toBe(false);
    // digests: утренний дайджест доставлен
    expect(s.digests.total).toBe(1);
    expect(s.digests.sent).toBe(1);
    expect(s.digests.last_status).toBe("sent");
    expect(typeof s.digests.last_digest_date).toBe("string");
    // llm: попытки план-подстройки и дайджест-текста (LLM недостижим)
    expect(s.llm.last_24h.calls).toBeGreaterThanOrEqual(1);
    expect(s.llm.last_24h.failed).toBeGreaterThanOrEqual(1);
    expect(s.llm.last_7d.calls).toBeGreaterThanOrEqual(1);
    // pending
    expect(s.pending.scraped_new).toBe(1);
    expect(s.agent.timezone).toBe("Europe/Moscow");
  });

  it("(3) /status в Telegram: та же сводка текстом", async () => {
    pendingUpdates.push({ message: { message_id: 1, chat: { id: GOOD_CHAT }, text: "/status" } });
    await waitFor(
      async () => sentMessages.some((m) => typeof m.text === "string" && m.text.includes("LLM 24ч") && m.text.includes("Дайджесты (7д)")),
      "/status ответ в мок-Bot API",
      60_000,
    );
    const reply = sentMessages.find((m) => m.text.includes("LLM 24ч"))!;
    expect(reply.chat_id).toBe(GOOD_CHAT);
    expect(reply.text).toContain("Агент:");
    expect(reply.text).toContain("Цикл plan:");
    expect(reply.text).toContain("Источники: 1");
    expect(reply.text).toContain("подтверждения 1");
  }, 90_000);
});
