/**
 * src/workers/scheduler.ts — регистрация циклов (F2-1, ADR-010; F2-4).
 *
 * Единая точка сборки расписания: WorkerRuntime + 6 циклов (таблица в
 * docstring src/workers/runtime.ts):
 *   - dispatch         — WORKER_DISPATCH_SECONDS (default 30 c). F2-3:
 *     drain Outbox (notifications pending -> Telegram/WS);
 *   - monitor          — MONITOR_CRON_MINUTES (default 5 min). В стеке
 *     pg_cron отсутствует (F0-2, README-отклонение) — эквивалент:
 *     in-process timer + внешний триггер POST /v1/internal/cycles/monitor;
 *   - plan             — 1 мин (tech spec §3.3.2 п.1): утренний запуск
 *     PlannerService.buildPlan в agents.settings.planner.run_at
 *     (default 07:30) ПО TZ ПОЛЬЗОВАТЕЛЯ; строго ДО дайджеста — по
 *     времени, не по вызову (критерий F2-4 №6);
 *   - digest-check     — 1 мин (tech spec §3.3.4 п.1): утренний дайджест
 *     в notification_settings.morning_digest_at по TZ пользователя;
 *   - reminders        — 30 c (tech spec §3.3.5 п.2): тик напоминаний
 *     (тихие часы -> сдвиг; отправка через Outbox; 3 повтора backoff);
 *   - reconcile-safety — 1×/сутки 04:00 (TZ пользователя), §3.3.1 п.6:
 *     валидационный полный прогон Reconciler.reconcileAll (F1-3).
 *
 * deps.handlers позволяет тестам подменить обработчик;
 * deps.monitorWorker / deps.digestService / deps.reminderService /
 * deps.plannerService — инстансы (по умолчанию создаются);
 * deps.deliveryOutbox — outbox единого delivery-стека (server.ts
 * собирает один на процесс: API + MonitorWorker + dispatch + WS).
 */
import type { AppConfig } from "../config.js";
import { Reconciler } from "../services/reconciler.js";
import { WorkerRuntime, type CycleHandlerCtx, type CycleResult } from "./runtime.js";
import { MonitorWorker } from "../services/monitoring/monitor.js";
import { Extractor } from "../services/monitoring/extractor.js";
import { ImportService } from "../services/monitoring/import.js";
import { AssignmentService } from "../services/assignments.js";
import { PlannerService } from "../services/planner.js";
import { createDigestService, type DigestService } from "../services/digest.js";
import { ReminderService } from "../services/reminders.js";
import { CryptoService } from "../core/crypto.js";
import { LLMAdapter } from "../llm/adapter.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { getPool } from "../db/pool.js";
import { dateStrOf, timeStrOf } from "../core/timezones.js";
import { createDeliveryStack, type Outbox } from "../services/delivery/outbox.js";

type Handler = (ctx: CycleHandlerCtx) => Promise<CycleResult | void>;

export function createMonitorWorker(cfg: AppConfig, deps?: { outbox?: Outbox }): MonitorWorker {
  const outbox = deps?.outbox ?? createDeliveryStack(cfg).outbox;
  return new MonitorWorker({
    crypto: new CryptoService(cfg.cryptoKey),
    extractor: new Extractor(new LLMAdapter({ cfg }), { maxRawChars: cfg.extractionMaxRawChars }),
    importer: new ImportService({ assignments: new AssignmentService() }),
    outbox,
    silentSourceIntervals: cfg.silentSourceIntervals,
    log: (msg) => console.log(msg),
  });
}

export interface SchedulerDeps {
  handlers?: Partial<
    Record<"dispatch" | "monitor" | "plan" | "digest-check" | "reminders" | "reconcile-safety", Handler>
  >;
  /** Инстанс MonitorWorker (F2-2); по умолчанию — createMonitorWorker(cfg). */
  monitorWorker?: MonitorWorker;
  /** Outbox (F2-3) единого delivery-стека; по умолчанию — свой стек. */
  deliveryOutbox?: Outbox;
  /** DigestService (F2-4); по умолчанию — createDigestService(cfg, {outbox}). */
  digestService?: DigestService;
  /** ReminderService (F2-4); по умолчанию — с outbox стека. */
  reminderService?: ReminderService;
  /** PlannerService (F1-4) для утреннего плана; по умолчанию — с LLM. */
  plannerService?: PlannerService;
}

/**
 * Утренний план (§3.3.2 п.1): запуск в agents.settings.planner.run_at
 * (default 07:30) по TZ агента; идемпотентно — если на сегодня
 * (TZ-день) study_plans уже есть, пропуск. LLM-подстройка с деградацией
 * на дет-черновик (F1-4) внутри buildPlan.
 */
async function planCycleHandler(cfg: AppConfig, planner: PlannerService, ctx: CycleHandlerCtx): Promise<CycleResult> {
  const now = new Date();
  const agent = await getActiveAgentByUserId(ctx.agent.user_id);
  const plannerSettings = (agent?.settings?.planner ?? {}) as Record<string, unknown>;
  const runAt = typeof plannerSettings.run_at === "string" ? plannerSettings.run_at : "07:30";
  if (!/^\d{2}:\d{2}$/.test(runAt)) return { log: `plan: битый run_at '${runAt}' — пропуск` };
  const nowHM = timeStrOf(now, ctx.agent.tz);
  if (nowHM < runAt) return { log: `plan: now ${nowHM} < run_at ${runAt} — ещё не время` };
  const today = dateStrOf(now, ctx.agent.tz);
  const exists = await getPool().query(
    "SELECT 1 FROM study_plans WHERE user_id = $1 AND period_start = $2::date LIMIT 1",
    [ctx.agent.user_id, today],
  );
  if (exists.rows.length > 0) return { log: "plan: план на сегодня уже существует — пропуск" };
  const res = await planner.buildPlan(ctx.agent.user_id);
  return {
    itemsFound: res.items.length,
    log: `plan: создан на ${today} (items=${res.items.length}, refined=${res.refined}${res.llmError ? `, llm: ${res.llmError}` : ""})`,
  };
}

export function createScheduler(cfg: AppConfig, deps: SchedulerDeps = {}): WorkerRuntime {
  const runtime = new WorkerRuntime(new Date(), {
    internalToken: cfg.internalToken || undefined,
    log: (msg) => console.log(msg),
  });
  const monitorWorker = deps.monitorWorker ?? createMonitorWorker(cfg);
  const deliveryOutbox = deps.deliveryOutbox ?? createDeliveryStack(cfg).outbox;
  const digestService =
    deps.digestService ?? createDigestService(cfg, { outbox: deliveryOutbox, log: (m) => console.log(m) });
  const reminderService = deps.reminderService ?? new ReminderService({ outbox: deliveryOutbox, log: (m) => console.log(m) });
  const llm = new LLMAdapter({ cfg });
  const plannerService =
    deps.plannerService ??
    new PlannerService({
      // LLM-подстройка (генерационный профиль); аудит llm_call пишется
      // адаптером (F1-1). Без runId — утренний план не внутри run-а в момент
      // формирования адаптера (runId известен только на тик).
      generate: (prompt: string) => llm.generate("generation", prompt),
    });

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

  // Утренний план (F2-4, §3.3.2 п.1): 1-мин опрос; запуск в run_at по TZ,
  // строго ДО дайджеста по времени (run_at default 07:30 < digest 08:00).
  runtime.register({
    name: "plan",
    runKind: "plan",
    featureKey: "planner",
    intervalMs: 60_000,
    handler: deps.handlers?.plan ?? ((ctx) => planCycleHandler(cfg, plannerService, ctx)),
  });

  // Утренний дайджест (F2-4, §3.3.4): 1-мин опрос; запуск в
  // morning_digest_at по TZ (notification_settings), идемпотентно.
  runtime.register({
    name: "digest-check",
    runKind: "digest",
    featureKey: "morning_digest",
    intervalMs: 60_000,
    handler:
      deps.handlers?.["digest-check"] ??
      (async (ctx) => {
        const r = await digestService.runForAgent(ctx.agent, ctx.runId);
        return { log: `digest: ${r.status ?? `skip (${r.skipped ?? "n/a"})`}${r.alertSent ? " + alert" : ""}` };
      }),
  });

  // Напоминания (F2-4, §3.3.5 п.2): тик 30 c; отправка через Outbox.
  runtime.register({
    name: "reminders",
    runKind: "dispatch",
    featureKey: "reminders",
    intervalMs: 30_000,
    handler:
      deps.handlers?.reminders ??
      (async (ctx) => {
        const s = await reminderService.tickForAgent(ctx.agent, ctx.runId);
        return { log: `reminders: sent=${s.sent} shifted=${s.shifted} failed=${s.failed} skipped=${s.skipped}` };
      }),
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
