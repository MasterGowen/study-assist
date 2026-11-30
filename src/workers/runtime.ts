/**
 * src/workers/runtime.ts — WorkerRuntime (ADR-010, tech spec §3.2).
 *
 * Реестр циклов воркеров с расписанием. Базовый набор (F2-1); бизнес-
 * логика dispatch/monitor/digest-check — плейсхолдеры, заменяются
 * последующими задачами (F2-2/F2-3/F2-4) в src/workers/scheduler.ts:
 *
 * | цикл              | run_kind   | feature (ADR-006) | расписание                                    |
 * |-------------------|------------|-------------------|-----------------------------------------------|
 * | dispatch          | dispatch   | reminders         | WORKER_DISPATCH_SECONDS (default 30 c)        |
 * | monitor           | monitor    | monitoring        | MONITOR_CRON_MINUTES (default 5 min; эквивалент pg_cron — в этом стеке pg_cron отсутствует, вставка из F0-2: in-process timer) |
 * | digest-check      | digest     | morning_digest    | 1 мин (tech spec §3.2)                        |
 * | reconcile-safety  | reconcile  | calendar          | 1×/сутки 04:00 по TZ пользователя (§3.3.1 п.6)|
 *
 * Аудит (принцип 4 tech spec, ADR-016): каждый запуск цикла —
 * runAgentCycle: ОБЯЗАТЕЛЬНА строка agent_runs (running → ok/error,
 * items_found, log); значимые действия внутри цикла — agent_actions
 * с run_id. checkFeature (ADR-006, принцип 5): выключенная функция →
 * цикл НЕ стартует, строк в agent_runs по его kind нет (критерий F2-1 №3).
 *
 * Защита от двойных запусков (критерий F2-1 №4): process-local
 * in-flight-реестр (два tick одного цикла в процессе не параллельны) +
 * БД-замок (pg advisory lock, tryCycleLock) — in-process таймеры и
 * внешний триггер (pg_cron → POST /v1/internal/cycles/:name) не могут
 * гонять один цикл одновременно.
 *
 * recoverInFlight (критерий F2-1 №2): при старте процесса остатки
 * 'running' без finished_at (kill -9) → 'error'; повторные запуски
 * безопасны — мутации идемпотентны (ADR-001/002/010).
 *
 * holdMs (tick / body POST /v1/internal/cycles): служебная задержка внутри
 * цикла — для проверки recoverInFlight после kill -9 и отладки;
 * обработчик может игнорировать (задержка выполняется рантаймом).
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool } from "../db/pool.js";
import {
  finishRun,
  releaseCycleLock as dbReleaseCycleLock,
  recoverInFlight as dbRecoverInFlight,
  startRun,
  tryCycleLock as dbTryCycleLock,
} from "../db/agentRuns.js";
import { FeatureService } from "../core/featureService.js";
import { listActiveAgents, type ActiveAgent } from "../db/agents.js";
import { addDays, dateStrOf, wallClockToUtc } from "../core/timezones.js";
export type { ActiveAgent } from "../db/agents.js";

export type RunKind = "monitor" | "plan" | "digest" | "reconcile" | "dispatch";

export interface CycleHandlerCtx {
  runKind: RunKind;
  /** Задержка для тестов/операций (см. docstring); обработчик может игнорировать. */
  holdMs: number;
  /** Агент, для которого открыт текущий run (runAgentCycle — по агентам). */
  agent: ActiveAgent;
  /** id строки agent_runs текущего запуска (аудит внутри обработчика). */
  runId: number;
}

export interface CycleResult {
  itemsFound?: number;
  log?: string | null;
}

export interface CycleDef {
  name: string;
  runKind: RunKind;
  /** ADR-006: цикл не стартует, если функция выключена. */
  featureKey: string;
  /** Интервал, ms (null — без периодического таймера). */
  intervalMs: number | null;
  /** Ежесуточный триггер «HH:MM» по TZ пользователя (null — нет). */
  dailyAt?: string | null;
  handler: (ctx: CycleHandlerCtx) => Promise<CycleResult | void>;
}

export interface TickResult {
  started: boolean;
  /** Почему цикл не стартовал (started=false): guard/lock/feature/agents. */
  reason?: string;
  runIds: number[];
}

export interface CycleInfo {
  name: string;
  runKind: RunKind;
  featureKey: string;
  intervalMs: number | null;
  dailyAt: string | null;
  inFlight: boolean;
  last: { at: string; status: string } | null;
}

export interface RuntimeDeps {
  /** ADR-006: включённость функции (по умолчанию FeatureService, fresh на вызов). */
  featureCheck?: (agentId: string, key: string) => Promise<boolean>;
  /** Активные агенты (по умолчанию listActiveAgents). */
  listAgents?: () => Promise<ActiveAgent[]>;
  /** БД-lock цикла (по умолчанию pg advisory lock). */
  tryLock?: (name: string) => Promise<PoolClient | null>;
  releaseLock?: (client: PoolClient, name: string) => void;
  /** Служебный токен внутренних роутов (default — randomUUID на старте). */
  internalToken?: string;
  log?: (msg: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Задержка до следующего срабатывания dailyAt (по TZ) от now. Чистая функция. */
export function msUntilNextDaily(dailyAt: string, tz: string, now: Date): number {
  if (!/^\d{2}:\d{2}$/.test(dailyAt)) throw new Error(`timezones: bad dailyAt '${dailyAt}'`);
  const timeStr = `${dailyAt}:00`;
  let day = dateStrOf(now, tz);
  let candidate = wallClockToUtc(day, timeStr, tz);
  if (candidate.getTime() <= now.getTime()) {
    day = addDays(day, 1);
    candidate = wallClockToUtc(day, timeStr, tz);
  }
  return candidate.getTime() - now.getTime();
}

export class WorkerRuntime {
  /** Служебный токен процесса (auth внутренних роутов /v1/internal/*). */
  readonly internalToken: string;
  private readonly processStartedAt: Date;
  private cycles = new Map<string, CycleDef>();
  private timers: Array<NodeJS.Timeout> = [];
  private inFlight = new Set<string>();
  private lastRun = new Map<string, { at: Date; status: string }>();
  private started = false;

  private readonly featureCheck: (agentId: string, key: string) => Promise<boolean>;
  private readonly listAgents: () => Promise<ActiveAgent[]>;
  private readonly tryLock: (name: string) => Promise<PoolClient | null>;
  private readonly releaseLock: (client: PoolClient, name: string) => void;
  private readonly log: (msg: string) => void;

  constructor(processStartedAt: Date = new Date(), deps: RuntimeDeps = {}) {
    this.processStartedAt = processStartedAt;
    this.internalToken = deps.internalToken && deps.internalToken.length > 0 ? deps.internalToken : randomUUID();
    this.featureCheck =
      deps.featureCheck ??
      (async (agentId, key) => (await new FeatureService().isEnabled(agentId, key)));
    this.listAgents = deps.listAgents ?? listActiveAgents;
    this.tryLock = deps.tryLock ?? dbTryCycleLock;
    this.releaseLock = deps.releaseLock ?? dbReleaseCycleLock;
    this.log = deps.log ?? ((msg) => console.log(msg));
  }

  register(def: CycleDef): void {
    this.cycles.set(def.name, def);
  }

  has(name: string): boolean {
    return this.cycles.has(name);
  }

  names(): string[] {
    return [...this.cycles.keys()];
  }

  /** Снимок реестра (GET /v1/internal/cycles). */
  info(): CycleInfo[] {
    return [...this.cycles.values()].map((def) => ({
      name: def.name,
      runKind: def.runKind,
      featureKey: def.featureKey,
      intervalMs: def.intervalMs,
      dailyAt: def.dailyAt ?? null,
      inFlight: this.inFlight.has(def.name),
      last: this.lastRun.get(def.name)
        ? { at: this.lastRun.get(def.name)!.at.toISOString(), status: this.lastRun.get(def.name)!.status }
        : null,
    }));
  }

  /**
   * Старт: recoverInFlight (критерий №2) → стартовый лог зарегистрированных
   * циклов (уровень health-пинга) → таймеры. Идемпотентно.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const recovered = await dbRecoverInFlight(this.processStartedAt);
    if (recovered > 0) this.log(`[workers] recoverInFlight: ${recovered} in-flight run(s) marked error (process restart)`);
    for (const def of this.cycles.values()) {
      const parts = [def.intervalMs ? `every ${def.intervalMs} ms` : null, def.dailyAt ? `daily ${def.dailyAt}` : null].filter(Boolean);
      this.log(`[workers] registered: ${def.name} (${def.runKind}; feature=${def.featureKey}; ${parts.join(" + ") || "manual only"})`);
      if (def.intervalMs) {
        const t = setInterval(() => {
          void this.tick(def.name).catch((err) =>
            this.log(`[workers] ${def.name}: timer tick failed: ${err instanceof Error ? err.message : err}`),
          );
        }, def.intervalMs);
        t.unref();
        this.timers.push(t);
      }
      if (def.dailyAt) void this.armDaily(def);
    }
  }

  /** Остановка таймеров (закрытие процесса/сервера). */
  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.started = false;
  }

  /** ADR-006: проверка включённости функции перед циклом. */
  checkFeature(agentId: string, key: string): Promise<boolean> {
    return this.featureCheck(agentId, key);
  }

  /** Остатки 'running' после рестарта → 'error' (критерий №2). Возвращает число. */
  recoverInFlight(): Promise<number> {
    return dbRecoverInFlight(this.processStartedAt);
  }

  /**
   * Один запуск цикла: guard (in-flight, БД-lock) → по каждому активному
   * агенту: checkFeature → runAgentCycle. started=false + reason — почему
   * цикл не стартовал (строк в agent_runs не создаётся).
   */
  async tick(name: string, opts: { holdMs?: number } = {}): Promise<TickResult> {
    const def = this.cycles.get(name);
    if (!def) return { started: false, reason: `unknown cycle: ${name}`, runIds: [] };
    if (this.inFlight.has(name)) return { started: false, reason: "already running", runIds: [] };
    const lockClient = await this.tryLock(name);
    if (!lockClient) return { started: false, reason: "locked by another holder", runIds: [] };
    this.inFlight.add(name);
    try {
      const agents = await this.listAgents();
      const runIds: number[] = [];
      let skipped = 0;
      for (const agent of agents) {
        const enabled = await this.checkFeature(agent.id, def.featureKey);
        if (!enabled) {
          skipped++;
          this.log(`[workers] ${name}: feature '${def.featureKey}' disabled for agent ${agent.id} — cycle skipped (no agent_runs row)`);
          continue;
        }
        const run = await this.runAgentCycle(agent.id, def.runKind, async (run) => {
          const holdMs = opts.holdMs ?? 0;
          if (holdMs > 0) await sleep(holdMs);
          return def.handler({ runKind: def.runKind, holdMs, agent, runId: run.runId });
        });
        runIds.push(run.id);
        this.lastRun.set(name, { at: new Date(), status: run.status });
      }
      if (runIds.length > 0) return { started: true, runIds };
      return {
        started: false,
        reason: agents.length === 0 ? "no active agents" : skipped > 0 ? "feature disabled" : "no enabled agents",
        runIds: [],
      };
    } catch (err) {
      this.lastRun.set(name, { at: new Date(), status: "error" });
      throw err;
    } finally {
      this.inFlight.delete(name);
      this.releaseLock(lockClient, name);
    }
  }

  /**
   * Контрактная обязанность аудита (принцип 4, ADR-016): открыть/закрыть
   * agent_runs вокруг fn. Без общей транзакции: цикл может длиться долго
   * (LLM/HTTP); атомарность отдельных операций — в withTx внутри handler'а.
   * Сбой fn → status='error', log — текст ошибки (цикл не «падает»).
   */
  async runAgentCycle(
    agentId: string,
    runKind: RunKind,
    fn: (run: { runId: number }) => Promise<CycleResult | void>,
  ): Promise<{ id: number; status: "ok" | "error"; itemsFound: number; log: string | null }> {
    const client = await getPool().connect();
    try {
      const runId = await startRun(client, agentId, runKind);
      try {
        const res = await fn({ runId });
        const itemsFound = res?.itemsFound ?? 0;
        const log = res?.log ?? null;
        await finishRun(client, runId, "ok", itemsFound, log);
        return { id: runId, status: "ok", itemsFound, log };
      } catch (err) {
        const msg = (err instanceof Error ? err.stack ?? err.message : String(err)).slice(0, 4000);
        await finishRun(client, runId, "error", 0, msg);
        return { id: runId, status: "error", itemsFound: 0, log: msg };
      }
    } finally {
      client.release();
    }
  }

  /** Ежесуточный таймер: срабатывает в dailyAt по TZ первого активного агента. */
  private async armDaily(def: CycleDef): Promise<void> {
    if (!def.dailyAt) return;
    let tz = "UTC";
    try {
      const agents = await this.listAgents();
      if (agents.length > 0) tz = agents[0]!.tz || "UTC";
    } catch (err) {
      this.log(`[workers] ${def.name}: daily schedule: cannot read agents: ${err instanceof Error ? err.message : err}`);
    }
    const arm = (): void => {
      if (!this.started) return;
      const delayMs = msUntilNextDaily(def.dailyAt!, tz, new Date());
      const t = setTimeout(() => {
        void this.tick(def.name)
          .catch((err) => this.log(`[workers] ${def.name}: daily tick failed: ${err instanceof Error ? err.message : err}`))
          .finally(() => arm());
      }, delayMs);
      t.unref();
      this.timers.push(t);
    };
    arm();
  }
}
