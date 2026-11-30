/**
 * tests/e2e/f41_restart.test.ts — F4-1 сценарий (3): идемпотентность
 * рестарта. kill -9 процесса ВО ВРЕМЯ цикла (monitor, holdMs) ->
 * рестарт -> recoverInFlight (agent_runs без 'running'-навечно) ->
 * повторные обходы -> 0 дублей (scraped_items / calendar_events /
 * daily_digests / notifications).
 *
 * Реальный процесс (spawn tsx src/server.ts, своя процессная группа —
 * kill -9 группы; паттерн tests/integration/workers.test.ts) + реальный PG
 * (compose) + моки LLM/источник (tests/e2e/mocks).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "../integration/helpers.js";
import { testConfig } from "../integration/config.js";
import { createMockLlm, type MockLlm } from "./mocks/llm.js";
import { createMockSource, type MockSource } from "./mocks/source.js";

const REPO = "/projects/study-assist";
const STARTUP_MARKER = "[workers] registered: reconcile-safety"; // пишется ПОСЛЕ recoverInFlight
const baseCfg = testConfig();

let llm: MockLlm;
let source: MockSource;
let proc: ChildProcess | null = null;
let base = "";

async function groupAlive(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function childEnv(port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: baseCfg.databaseUrl,
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    APP_PORT: String(port),
    USER_NAME: "E2E Restart Student",
    USER_TIMEZONE: "Europe/Moscow",
    CRYPTO_KEY: baseCfg.cryptoKey,
    PERSONAL_TOKEN: baseCfg.personalToken,
    TELEGRAM_BOT_TOKEN: baseCfg.telegramBotToken,
    TELEGRAM_API_BASE_URL: "http://127.0.0.1:9", // недостижимо: бот-поллинг падает тихо (не критично)
    INTERNAL_TOKEN: baseCfg.internalToken,
    LLM_EXTRACTION_BASE_URL: `${llm.url}/v1`,
    LLM_EXTRACTION_API_KEY: "test",
    LLM_EXTRACTION_MODEL: "mock",
    // таймеры-помехи не участвуют: только ручные тики
    WORKER_DISPATCH_SECONDS: "3600",
    MONITOR_CRON_MINUTES: "3600",
  };
}

async function startChild(port: number): Promise<{ proc: ChildProcess; out: () => string }> {
  const p = spawn("node_modules/.bin/tsx", ["src/server.ts"], {
    cwd: REPO,
    env: childEnv(port),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // своя процессная группа: kill -9 группы целиком
  });
  let out = "";
  p.stdout?.on("data", (d) => (out += d.toString()));
  p.stderr?.on("data", (d) => (out += d.toString()));
  p.on("error", (err) => (out += `\n[spawn error] ${err.message}`));
  proc = p;
  const b = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (p.exitCode !== null) throw new Error(`child exited early code=${p.exitCode}. out: ${out.slice(0, 3000)}`);
    if (out.includes(STARTUP_MARKER)) return { proc: p, out: () => out }; // recoverInFlight выполнен
    try {
      const r = await fetch(`${b}/v1/health`);
      if (r.ok) {
        // health уже отвечает: дождаемся маркер в следующем витке (recover идёт до стартового лога)
      }
    } catch {
      /* ещё стартует */
    }
    if (Date.now() > deadline) throw new Error(`child start timeout. out: ${out.slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function killChild(): Promise<void> {
  const p = proc;
  if (!p || p.exitCode !== null) return;
  if (await groupAlive(p.pid)) process.kill(-p.pid!, "SIGKILL");
  await new Promise((r) => setTimeout(r, 1000));
  if (await groupAlive(p.pid)) {
    // процессная группа не умерла: ждём ещё (SIGKILL гарантирован, но даём ядру время)
    await new Promise((r) => setTimeout(r, 2000));
  }
  proc = null;
}

async function tick(name: string, delayMs?: number): Promise<{ started: boolean; reason?: string; runIds?: number[] }> {
  const res = await fetch(`${base}/v1/internal/cycles/${name}`, {
    method: "POST",
    headers: { "x-internal-token": baseCfg.internalToken, "content-type": "application/json" },
    body: JSON.stringify(delayMs !== undefined ? { delayMs } : {}),
  });
  const text = await res.text();
  expect(res.status, `tick ${name} -> ${res.status}: ${text}`).toBe(202);
  return JSON.parse(text);
}

async function count(table: string): Promise<number> {
  return (singleRow(await query(`SELECT count(*)::int AS n FROM ${table}`)) as { n: number }).n;
}

beforeAll(async () => {
  llm = await createMockLlm();
  source = await createMockSource("<html><body>restart-e2e source</body></html>");
  getPool();
  await query("TRUNCATE users CASCADE");
}, 60_000);

afterAll(async () => {
  await killChild();
  await Promise.all([llm.stop(), source.stop()]);
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F4-1 (3): kill -9 mid-цикла -> restart -> 0 дублей", () => {
  it("обход запущен (holdMs) и процесс убит kill -9 во время цикла", async () => {
    const port = 20000 + Math.floor(Math.random() * 9000);
    const { proc: p } = await startChild(port);
    base = `http://127.0.0.1:${port}`;
    // источник + LLM-контент: 2 уникальных external_id
    const src = await fetch(`${base}/v1/sources`, {
      method: "POST",
      headers: { authorization: `Bearer ${baseCfg.personalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "site", title: "Restart-src", url: source.url, check_interval: 1 }),
    });
    expect(src.status).toBe(201);
    llm.setContent(
      JSON.stringify([
        { item_kind: "assignment", title: "R-dup-1", external_id: "e2e-restart-1", confidence: 0.5 },
        { item_kind: "announcement", title: "R-dup-2", external_id: "e2e-restart-2", confidence: 0.5 },
      ]),
    );
    // тик идёт 8 c (hold): забираем результат НЕ дожидаясь — процесс умрёт раньше
    const tickPromise = tick("monitor", 8000).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, r: e }),
    );
    await new Promise((r) => setTimeout(r, 2500));
    // kill -9 ВО ВРЕМЯ цикла (в run, в hold-фазе)
    if (await groupAlive(p.pid)) process.kill(-p.pid!, "SIGKILL");
    await new Promise((r) => setTimeout(r, 1500));
    expect(await groupAlive(p.pid)).toBe(false);
    proc = null;
    const t = await tickPromise;
    if (t.ok) expect(t.r.started, JSON.stringify(t.r)).toBe(true);
    // иначе — разрыв соединения (процесс убит) — именно ожидаемый исход
    // остаток: строка 'running' без finished_at (состояние kill -9)
    const running = singleRow(await query("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'")).n as number;
    expect(running).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("рестарт: recoverInFlight — нет 'running'-навечно (строки -> error)", async () => {
    const port = 20000 + Math.floor(Math.random() * 9000);
    const { out } = await startChild(port);
    base = `http://127.0.0.1:${port}`;
    const running = singleRow(await query("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'")).n as number;
    expect(running).toBe(0);
    const errored = singleRow(await query("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'error'")).n as number;
    expect(errored).toBeGreaterThanOrEqual(1);
    void out;
  }, 180_000);

  it("повторные обходы: 0 дублей (scraped/notifications/calendar_events/daily_digests)", async () => {
    const t1 = await tick("monitor");
    expect(t1.started, JSON.stringify(t1)).toBe(true);
    await new Promise((r) => setTimeout(r, 1000)); // persist внутри цикла; тик ждёт завершение
    const scraped1 = await count("scraped_items");
    expect(scraped1).toBe(2);
    const snap1 = {
      scraped: scraped1,
      notifications: await count("notifications"),
      calendarEvents: await count("calendar_events"),
      digests: await count("daily_digests"),
    };
    expect(snap1.calendarEvents).toBe(0);
    expect(snap1.digests).toBe(0);
    // повторный обход: те же external_id -> UPSERT, 0 новых
    const t2 = await tick("monitor");
    expect(t2.started, JSON.stringify(t2)).toBe(true);
    await new Promise((r) => setTimeout(r, 1000));
    const snap2 = {
      scraped: await count("scraped_items"),
      notifications: await count("notifications"),
      calendarEvents: await count("calendar_events"),
      digests: await count("daily_digests"),
    };
    expect(snap2).toEqual(snap1);
  }, 180_000);
});
