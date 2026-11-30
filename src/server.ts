/**
 * src/server.ts — единый процесс: REST API + WS + in-process воркеры (ADR-014).
 *
 * Порядок старта (tech spec §6 п.4): bootstrap (идемпотентно) -> listen ->
 * воркеры (F2-1: recoverInFlight + стартовый лог циклов + таймеры).
 * GET /v1/health — служебный health-пинг (часть каркаса, вне таблицы API §5).
 * Защищённые роуты §5 (F0-3) получают auth-middleware явно при регистрации;
 * служебные пинги циклов /v1/internal/* (F2-1) — только с workers.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { bootstrap } from "./core/bootstrap.js";
import { getPool, closePool } from "./db/pool.js";
import { Router, type Middleware, sendJson } from "./api/http.js";
import { makeAuthMiddleware } from "./api/middleware/auth.js";
import { registerAuthRoutes } from "./api/routes/auth.js";
import { registerMeRoutes } from "./api/routes/me.js";
import { registerAgentRoutes } from "./api/routes/agent.js";
import { registerNotificationSettingsRoutes } from "./api/routes/notificationSettings.js";
import { registerAssignmentRoutes } from "./api/routes/assignments.js";
import { registerSubtaskRoutes } from "./api/routes/subtasks.js";
import { registerScheduleRoutes } from "./api/routes/schedule.js";
import { registerCalendarRoutes } from "./api/routes/calendar.js";
import { registerPlanRoutes } from "./api/routes/plans.js";
import { registerSessionRoutes } from "./api/routes/sessions.js";
import { registerDayCapacityRoutes } from "./api/routes/dayCapacity.js";
import { registerSourceRoutes } from "./api/routes/sources.js";
import { registerScrapedRoutes } from "./api/routes/scraped.js";
import { registerNotificationRoutes } from "./api/routes/notifications.js";
import { registerStatusRoutes } from "./api/routes/status.js";
import { registerMaterialRoutes } from "./api/routes/materials.js";
import { registerCourseRoutes } from "./api/routes/courses.js";
import { StaticHandler } from "./api/static.js";
import { runReminderBackfill } from "./services/reminders.js";
import { registerInternalRoutes } from "./api/routes/internal.js";
import { attachWebSocket } from "./api/ws.js";
import { createScheduler, createMonitorWorker } from "./workers/scheduler.js";
import { createDeliveryStack, type Outbox } from "./services/delivery/outbox.js";
import type { WebChannel } from "./services/delivery/webChannel.js";
import { type TelegramAdapter } from "./telegram/bot.js";
import type { MonitorWorker } from "./services/monitoring/monitor.js";
import type { WorkerRuntime } from "./workers/runtime.js";

export interface AppHandle {
  server: Server;
  port: number;
  scheduler?: WorkerRuntime;
  /** Delivery-стек (F2-3): одна очередь на процесс (API + воркеры + WS). */
  outbox: Outbox;
  webChannel: WebChannel;
  telegram: TelegramAdapter | null;
  close: () => Promise<void>;
}

export interface StartOpts {
  /** In-process воркеры (ADR-010): recoverInFlight + таймеры. Default false. */
  workers?: boolean;
}

/** Единая точка сборки роутеров (используется CLI и тестами). */
export function buildRouter(
  cfg: AppConfig,
  scheduler?: WorkerRuntime,
  monitorWorker?: MonitorWorker,
  notify?: (userId: string, event: string, data?: Record<string, unknown>) => void,
): Router {
  const router = new Router({ multipartMaxBytes: cfg.materialMaxFileBytes });
  const auth: Middleware = makeAuthMiddleware({ personalToken: cfg.personalToken });
  // ручной обход источников (F2-2) доступен и без in-process воркеров
  const monitor = monitorWorker ?? createMonitorWorker(cfg);

  // служебный health-пинг (каркас F0-2; не фигурирует в API §5) — публичный
  router.add("GET", "/v1/health", (ctx) => sendJson(ctx.res, 200, { ok: true }));

  // публичный: POST /v1/auth/token
  registerAuthRoutes(router, cfg);

  // защищённые (F0-3, §5)
  registerMeRoutes(router, auth);
  registerAgentRoutes(router, auth);
  registerNotificationSettingsRoutes(router, auth);
  registerAssignmentRoutes(router, auth);
  registerSubtaskRoutes(router, auth);
  registerScheduleRoutes(router, auth, notify);
  registerCalendarRoutes(router, auth);
  registerPlanRoutes(router, auth, notify);
  registerSessionRoutes(router, auth);
  registerDayCapacityRoutes(router, auth);
  registerSourceRoutes(router, auth, cfg, monitor);
  registerScrapedRoutes(router, auth);
  registerNotificationRoutes(router, auth);
  registerStatusRoutes(router, auth);
  registerMaterialRoutes(router, auth, cfg);
  registerCourseRoutes(router, auth);

  // служебные пинги циклов (F2-1): только когда воркеры запущены
  if (scheduler) registerInternalRoutes(router, scheduler);

  return router;
}

/** Корень собранного web-клиента (web/dist, F3-2): относительно модуля,
 * чтобы одинаково работать из cwd проекта и из /app в Docker. */
const WEB_DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "dist");

export function createApp(
  cfg: AppConfig,
  scheduler?: WorkerRuntime,
  monitorWorker?: MonitorWorker,
  notify?: (userId: string, event: string, data?: Record<string, unknown>) => void,
): (req: IncomingMessage, res: ServerResponse) => void {
  const router = buildRouter(cfg, scheduler, monitorWorker, notify);
  const web = new StaticHandler(WEB_DIST);
  return (req, res) => {
    // web-клиент (F3-2) — только GET/HEAD корневых путей; всё остальное — API
    if (web.handle(req, res)) return;
    void router.dispatch(req, res, (msg) => console.log(`[api] ${msg}`));
  };
}

export function startServer(cfg: AppConfig, port: number, log: (msg: string) => void = console.log, opts: StartOpts = {}): Promise<AppHandle> {
  return new Promise((resolve, reject) => {
    // delivery-стек (F2-3): ОДИН инстанс на процесс — и в MonitorWorker
    // (очередь подтверждений), и в scheduler (dispatch/drain), и в WS.
    const { webChannel, outbox, telegram } = createDeliveryStack(cfg, { log });
    const monitorWorker = createMonitorWorker(cfg, { outbox });
    const scheduler = opts.workers ? createScheduler(cfg, { monitorWorker, deliveryOutbox: outbox }) : undefined;
    // WS-push (F3-2): мутации расписания -> 'agenda' (клиент перечитывает повестку)
    const notify = (userId: string, event: string, data?: Record<string, unknown>): void => {
      webChannel.push(userId, event, data ?? {});
    };
    const server = createServer(createApp(cfg, scheduler, monitorWorker, notify));
    attachWebSocket(server, { personalToken: cfg.personalToken, channel: webChannel, log });
    server.once("error", reject);
    server.listen(port, async () => {
      const addr = server.address() as AddressInfo;
      server.removeListener("error", reject);
      log(`[server] started on :${addr.port} (node:${process.version})`);
      if (telegram) telegram.startPolling();
      const stuck = await outbox.resetStuckSending();
      if (stuck > 0) log(`[server] outbox: ${stuck} stuck 'sending' reset to pending`);
      // F2-4: однократный бэкалл напоминаний для существующих заданий
      // (гвард — строка agent_actions 'reminders_backfill')
      try {
        const backfilled = await runReminderBackfill();
        if (backfilled > 0) log(`[server] reminder backfill: ${backfilled} created`);
      } catch (err) {
        log(`[server] reminder backfill failed: ${err instanceof Error ? err.message : err}`);
      }
      if (scheduler) {
        try {
          await scheduler.start();
        } catch (err) {
          log(`[server] scheduler start failed: ${err instanceof Error ? err.message : err}`);
        }
      }
      resolve({
        server,
        port: addr.port,
        scheduler,
        outbox,
        webChannel,
        telegram,
        close: () => {
          scheduler?.stop();
          void (telegram?.stopPolling() ?? Promise.resolve()).catch(() => {});
          webChannel.closeAll();
          return new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

/** CLI-вход: npm run start. Порядок: bootstrap (идемпотентно) -> listen -> воркеры. */
async function main(): Promise<void> {
  const cfg = loadConfig();
  getPool();
  const bs = await bootstrap(cfg);
  console.log(
    bs.created
      ? `[bootstrap] created user=${bs.userId} agent=${bs.agentId} features=${bs.featuresCount}`
      : `[bootstrap] already present user=${bs.userId} agent=${bs.agentId}`,
  );
  await startServer(cfg, cfg.appPort, console.log, { workers: true });
}

if (process.argv[1]?.endsWith("src/server.ts")) {
  main().catch((err) => {
    console.error("[server] fatal:", err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = 1;
  });
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    void closePool().then(() => process.exit(0));
  });
}
