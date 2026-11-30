/**
 * src/workers/scheduler.ts — регистрация циклов (F2-1, ADR-010).
 *
 * Единая точка сборки расписания: WorkerRuntime + 4 цикла (таблица в
 * docstring src/workers/runtime.ts):
 *   - dispatch         — WORKER_DISPATCH_SECONDS (default 30 c). F2-3:
 *     реальный — drain Outbox (notifications pending -> Telegram/WS);
 *   - monitor          — MONITOR_CRON_MINUTES (default 5 min). В стеке
 *     pg_cron отсутствует (F0-2, README-отклонение) — эквивалент:
 *     in-process timer + внешний триггер POST /v1/internal/cycles/monitor;
 *   - digest-check     — 1 мин (tech spec §3.2);
 *   - reconcile-safety — 1×/сутки 04:00 (TZ пользователя), §3.3.1 п.6:
 *     сразу реальный — валидационный полный прогон Reconciler.reconcileAll
 *     (F1-3); ловит ручные правки БД.
 *
 * deps.handlers позволяет тестам подменить обработчик;
 * deps.monitorWorker — инстанс MonitorWorker (по умолчанию создаётся);
 * deps.deliveryStack — delivery-стек (outbox/webChannel/telegram),
 * единый с API-роутами и MonitorWorker (server.ts собирает один).
 */
import type { AppConfig } from "../config.js";
import { Reconciler } from "../services/reconciler.js";
import { WorkerRuntime, type CycleHandlerCtx, type CycleResult } from "./runtime.js";
import { MonitorWorker } from "../services/monitoring/monitor.js";
import { Extractor } from "../services/monitoring/extractor.js";
import { ImportService } from "../services/monitoring/import.js";
import { AssignmentService } from "../services/assignments.js";
import { CryptoService } from "../core/crypto.js";
import { LLMAdapter } from "../llm/adapter.js";
import { createDeliveryStack, type Outbox } from "../services/delivery/outbox.js";

type Handler = (ctx: CycleHandlerCtx) => Promise<CycleResult | void>;

export function createMonitorWorker(cfg: AppConfig, deps?: { outbox?: Outbox }): MonitorWorker {
  const outbox = deps?.outbox ?? createDeliveryStack(cfg).outbox;
  return new MonitorWorker({
    crypto: new CryptoService(cfg.cryptoKey),
    extractor: new Extractor(new LLMAdapter({ cfg })),
    importer: new ImportService({ assignments: new AssignmentService() }),
    outbox,
    silentSourceIntervals: cfg.silentSourceIntervals,
    log: (msg) => console.log(msg),
  });
}

export interface SchedulerDeps {
  handlers?: Partial<Record<"dispatch" | "monitor" | "digest-check" | "reconcile-safety", Handler>>;
  /** Инстанс MonitorWorker (F2-2); по умолчанию — createMonitorWorker(cfg). */
  monitorWorker?: MonitorWorker;
  /** Outbox (F2-3) для dispatch-цикла; по умолчанию — свой delivery-стек. */
  deliveryOutbox?: Outbox;
}

const placeholder = (task: string): Handler => async () => ({ log: `placeholder: бизнес-логика в ${task}` });

export function createScheduler(cfg: AppConfig, deps: SchedulerDeps = {}): WorkerRuntime {
  const runtime = new WorkerRuntime(new Date(), {
    internalToken: cfg.internalToken || undefined,
    log: (msg) => console.log(msg),
  });
  const monitorWorker = deps.monitorWorker ?? createMonitorWorker(cfg);
  const deliveryOutbox = deps.deliveryOutbox ?? createDeliveryStack(cfg).outbox;

  runtime.register({
    name: "dispatch",
    runKind: "dispatch",
    featureKey: "reminders",
    intervalMs: Math.max(1, cfg.workerDispatchSeconds) * 1000,
    handler:
      deps.handlers?.dispatch ??
      (async (ctx) => {
        const r = await deliveryOutbox.drainForUser(ctx.agent.user_id);
        return { log: `outbox drain: sent=${r.sent} failed=${r.failed} retried=${r.retried}` };
      }),
  });

  runtime.register({
    name: "monitor",
    runKind: "monitor",
    featureKey: "monitoring",
    intervalMs: Math.max(1, cfg.monitorCronMinutes) * 60_000,
    handler: deps.handlers?.monitor ?? ((ctx) => monitorWorker.runForAgent(ctx.agent, ctx.runId)),
  });

  runtime.register({
    name: "digest-check",
    runKind: "digest",
    featureKey: "morning_digest",
    intervalMs: 60_000,
    handler: deps.handlers?.["digest-check"] ?? placeholder("F2-4"),
  });

  runtime.register({
    name: "reconcile-safety",
    runKind: "reconcile",
    featureKey: "calendar",
    intervalMs: null,
    dailyAt: "04:00",
    handler:
      deps.handlers?.["reconcile-safety"] ??
      (async () => {
        await new Reconciler(cfg.reconcileWindowWeeks).reconcileAll();
        return { log: "reconcileAll: ok" };
      }),
  });

  return runtime;
}
