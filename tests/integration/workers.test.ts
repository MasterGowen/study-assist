/**
 * tests/integration/workers.test.ts — F2-1 (интеграция, реальный процесс):
 *  (1) любой зарегистрированный цикл создаёт строку agent_runs
 *      (running → ok) даже при пустой работе; фаза 'running' наблюдаема
 *      (delayMs) и завершается ok;
 *  (2) kill -9 процесса ВО ВРЕМЯ цикла → после рестарта recoverInFlight
 *      помечает строку 'error', повторный запуск цикла проходит (ok);
 *  (3) выключенная функция (agent_features.enabled=false) → цикл не
 *      стартует: нет строк agent_runs по его run_kind;
 *  (4) двойные запуски исключены: process-local in-flight guard
 *      ('already running') + БД-замок (advisory lock из другого
 *      соединения — эквивалент внешнего держателя/pg_cron) —
 *      'locked by another holder', строк нет.
 *  + стартовый лог зарегистрированных циклов (docstring runtime).
 *
 * Все сценарии — на РЕАЛЬНОМ процессе (spawn tsx src/server.ts, kill -9,
 * restart), как требует критерий F2-1. Изоляция: уникальный порт на
 * каждый запуск (никакого переиспользования между запусками/прогонами —
 * осиротевший процесс не может перехватить пинги), startChild требует
 * живого дочернего процесса (exitCode === null) и строк регистрации в
 * stdout — они пишутся ПОСЛЕ recoverInFlight, так что к моменту возврата
 * startChild восстановление уже выполнено.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { closePool, getPool } from "../../src/db/pool.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { query, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

const cfg = testConfig();
const INTERNAL_TOKEN = "workers-f21-internal-token";
// уникальный базовый порт на прогон vitest (смещение +1/+2 на запуски)
const BASE_PORT = 18400 + (process.pid % 100);

const spawned: ChildProcess[] = [];
let child: ChildProcess | null = null;
let agentId = "";

// safety-net: если vitest обрывает прогон (unhandled rejection и т.п.),
// дети не должны осиротевать и захватывать порты/БД-lock'и
process.on("exit", () => {
  for (const p of spawned) {
    try {
      if (groupAlive(p.pid)) process.kill(-p.pid!, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
});

function childEnv(port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study",
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    APP_PORT: String(port),
    USER_NAME: "Student",
    USER_TIMEZONE: "Europe/Moscow",
    CRYPTO_KEY: cfg.cryptoKey,
    PERSONAL_TOKEN: cfg.personalToken,
    TELEGRAM_BOT_TOKEN: cfg.telegramBotToken,
    INTERNAL_TOKEN,
    // таймеры не мешают тестам: интервалы — час (digest-check 1 мин —
    // учтено: лишние 'digest'-строки не влияют на assertions по kind)
    WORKER_DISPATCH_SECONDS: "3600",
    MONITOR_CRON_MINUTES: "3600",
  };
}

/** Последний лог-маркер: пишется ПОСЛЕ recoverInFlight (см. runtime.start). */
const STARTUP_MARKER = "[workers] registered: reconcile-safety";

async function startChild(port: number): Promise<{ proc: ChildProcess; base: string; out: () => string }> {
  const proc = spawn("node_modules/.bin/tsx", ["src/server.ts"], {
    cwd: "/projects/study-assist",
    env: childEnv(port),
    stdio: ["ignore", "pipe", "pipe"],
    // СВОЯ процессная группа: tsx CLI реранит скрипт в дочернем node
    // (preflight/loader) — kill только CLI-обёртки оставляет сервер
    // осиротевшим (держит порт/БД-соединения/advisory-lock'и).
    // detached => группа убивается целиком: process.kill(-pid, SIGKILL).
    detached: true,
  });
  spawned.push(proc);
  let out = "";
  proc.stdout?.on("data", (d) => (out += d.toString()));
  proc.stderr?.on("data", (d) => (out += d.toString()));
  proc.on("error", (err) => (out += `\n[spawn error] ${err.message}`));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`child exited early code=${proc.exitCode}. output: ${out.slice(0, 3000)}`);
    }
    if (out.includes(STARTUP_MARKER)) break; // recoverInFlight уже выполнен
    try {
      await fetch(`${base}/v1/health`);
    } catch {
      /* ещё не поднялся */
    }
    if (Date.now() > deadline) throw new Error(`child startup timeout. output: ${out.slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return { proc, base, out: () => out };
}

/** Жива ли процессная группа (tsx CLI + его node-дети). signal 0 = проверка существования. */
function groupAlive(pid: number | undefined): boolean {
  if (pid == null) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false; // ESRCH — группы больше нет
  }
}

/** SIGKILL всей процессной группы + ожидание её фактического исчезновения. */
async function killChildAndWait(proc: ChildProcess): Promise<void> {
  if (!groupAlive(proc.pid)) return;
  try {
    process.kill(-proc.pid!, "SIGKILL");
  } catch {
    /* группа уже исчезла */
  }
  const deadline = Date.now() + 8000;
  while (groupAlive(proc.pid)) {
    if (Date.now() > deadline) throw new Error(`process group ${proc.pid} still alive after SIGKILL`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function internalTick(base: string, name: string, body?: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/v1/internal/cycles/${name}`, {
    method: "POST",
    headers: { "x-internal-token": INTERNAL_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

async function findRunningRun(kind: string, timeoutMs = 20_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await query(
      `SELECT id FROM agent_runs WHERE agent_id = $1 AND run_kind = $2 AND status = 'running' AND finished_at IS NULL
       ORDER BY id DESC LIMIT 1`,
      [agentId, kind],
    );
    const row = res.rows[0] as { id: number } | undefined;
    if (row) return row.id;
    if (Date.now() > deadline) throw new Error(`no running agent_runs row for kind=${kind}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForRunStatus(runId: number, status: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await query("SELECT status FROM agent_runs WHERE id = $1", [runId]);
    const st = (res.rows[0] as { status: string } | undefined)?.status;
    if (st === status) return;
    if (Date.now() > deadline) throw new Error(`run ${runId}: status '${st}' != '${status}'`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runCount(kind: string): Promise<number> {
  const res = await query("SELECT count(*)::int AS n FROM agent_runs WHERE agent_id = $1 AND run_kind = $2", [agentId, kind]);
  return (res.rows[0] as { n: number }).n;
}

interface LiveApp {
  base: string;
  out: () => string;
}

let app: LiveApp;

beforeAll(async () => {
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  agentId = bs.agentId;
  const first = await startChild(BASE_PORT + 1);
  child = first.proc;
  app = { base: first.base, out: first.out };
}, 90_000);

afterAll(async () => {
  for (const p of spawned) await killChildAndWait(p);
  const alive = spawned.filter((p) => groupAlive(p.pid));
  expect(alive).toHaveLength(0); // осиротевший child = брак чистки
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F2-1: ядро воркеров (реальный процесс)", () => {
  it("стартовый лог зарегистрированных циклов (health-уровень)", () => {
    for (const name of ["dispatch", "monitor", "digest-check", "reconcile-safety"]) {
      expect(app.out()).toContain(`[workers] registered: ${name}`);
    }
  });

  it("GET /v1/internal/cycles: реестр; без токена — 401", async () => {
    expect((await fetch(`${app.base}/v1/internal/cycles`)).status).toBe(401);
    const res = await fetch(`${app.base}/v1/internal/cycles`, { headers: { "x-internal-token": INTERNAL_TOKEN } });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ name: string; runKind: string }>;
    const names = list.map((c) => c.name);
    for (const name of ["dispatch", "monitor", "digest-check", "reconcile-safety"]) {
      expect(names).toContain(name);
    }
  });

  it("(1) зарегистрированный цикл: строка agent_runs (running → ok) даже при пустой работе", async () => {
    for (const [name, kind] of [
      ["dispatch", "dispatch"],
      ["digest-check", "digest"],
      ["reconcile-safety", "reconcile"],
    ] as const) {
      const res = await internalTick(app.base, name);
      expect(res.status).toBe(202);
      const body = (await res.json()) as { started: boolean; runIds: number[] };
      expect(body.started, name).toBe(true);
      expect(body.runIds).toHaveLength(1);
      const row = (await query("SELECT status, finished_at FROM agent_runs WHERE id = $1", [body.runIds[0]!])).rows[0] as {
        status: string;
        finished_at: Date;
      };
      expect(row.status).toBe("ok");
      expect(row.finished_at).toBeInstanceOf(Date);
    }
  });

  it("(1b) фаза 'running' наблюдаема: delayMs -> running, затем ok", async () => {
    const inFlight = internalTick(app.base, "monitor", { delayMs: 2500 });
    inFlight.catch(() => {}); // если сервер умрёт — не роняем прогон
    const runId = await findRunningRun("monitor");
    const res = await inFlight;
    expect(res.status).toBe(202);
    const body = (await res.json()) as { started: boolean };
    expect(body.started).toBe(true);
    await waitForRunStatus(runId, "ok");
  });

  it("(2) kill -9 во время цикла -> recoverInFlight помечает error; повторный цикл проходит", async () => {
    const inFlight = internalTick(app.base, "monitor", { delayMs: 60_000 });
    inFlight.catch(() => {});
    const runId = await findRunningRun("monitor");

    await killChildAndWait(child!); // kill -9 ВО ВРЕМЯ цикла

    // рестарт: recoverInFlight на старте (startChild ждёт маркер ПОСЛЕ него)
    const restarted = await startChild(BASE_PORT + 2);
    child = restarted.proc;
    app = { base: restarted.base, out: restarted.out };

    const row = (await query("SELECT status, log FROM agent_runs WHERE id = $1", [runId])).rows[0] as {
      status: string;
      log: string | null;
    };
    expect(row.status).toBe("error");
    expect(row.log ?? "").toContain("recovered");

    // повторный запуск цикла проходит
    const res = await internalTick(app.base, "monitor");
    const body = (await res.json()) as { started: boolean; runIds: number[] };
    expect(body.started).toBe(true);
    expect(body.runIds).toHaveLength(1);
    await waitForRunStatus(body.runIds[0]!, "ok");
  }, 90_000);

  it("(3) выключенная функция: цикл не стартует — нет строк agent_runs по его kind", async () => {
    await query("UPDATE agent_features SET enabled = false WHERE agent_id = $1 AND feature_key = 'monitoring'", [agentId]);
    try {
      const before = await runCount("monitor");
      const res = await internalTick(app.base, "monitor");
      expect(res.status).toBe(202);
      const body = (await res.json()) as { started: boolean; reason?: string };
      expect(body.started).toBe(false);
      expect(body.reason).toBe("feature disabled");
      expect(await runCount("monitor")).toBe(before);
    } finally {
      await query("UPDATE agent_features SET enabled = true WHERE agent_id = $1 AND feature_key = 'monitoring'", [agentId]);
    }
  });

  it("(4) нет двойных запусков: in-flight guard + БД-lock (внешний держатель)", async () => {
    // (a) process-local guard: второй tick во время первого -> 'already running'
    const first = internalTick(app.base, "dispatch", { delayMs: 2000 });
    first.catch(() => {});
    await findRunningRun("dispatch");
    const second = await internalTick(app.base, "dispatch");
    const body2 = (await second.json()) as { started: boolean; reason?: string };
    expect(body2.started).toBe(false);
    expect(body2.reason).toBe("already running");
    await first;

    // (b) БД-lock из другого соединения (эквивалент pg_cron/другого процесса):
    //     tick в child-процессе не стартует цикл, строк в agent_runs нет.
    //     NOTE: pg_advisory_lock() через node-pg возвращает '' (не boolean) —
    //     поэтому проверяем pg_try_advisory_lock (нормальный boolean).
    const before = await runCount("monitor");
    const client = await getPool().connect();
    try {
      const locked = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", ["worker:monitor"]);
      expect((locked.rows[0] as { ok: boolean }).ok).toBe(true);
      const res = await internalTick(app.base, "monitor");
      const body = (await res.json()) as { started: boolean; reason?: string };
      expect(body.started).toBe(false);
      expect(body.reason).toBe("locked by another holder");
      expect(await runCount("monitor")).toBe(before);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", ["worker:monitor"]);
      client.release();
    }

    // после освобождения lock цикл стартует
    const res2 = await internalTick(app.base, "monitor");
    const body2b = (await res2.json()) as { started: boolean; runIds: number[] };
    expect(body2b.started).toBe(true);
    expect(body2b.runIds).toHaveLength(1);
    await waitForRunStatus(body2b.runIds[0]!, "ok");
  }, 60_000);

  it("POST /v1/internal/cycles: unknown cycle -> 404; битый delayMs -> 400", async () => {
    expect((await internalTick(app.base, "nope")).status).toBe(404);
    expect((await internalTick(app.base, "monitor", { delayMs: -5 })).status).toBe(400);
  });
});
