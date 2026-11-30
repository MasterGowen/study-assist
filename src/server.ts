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
import { registerInternalRoutes } from "./api/routes/internal.js";
import { createScheduler, createMonitorWorker } from "./workers/scheduler.js";
import type { MonitorWorker } from "./services/monitoring/monitor.js";
import type { WorkerRuntime } from "./workers/runtime.js";

export interface AppHandle {
  server: Server;
  port: number;
  scheduler?: WorkerRuntime;
  close: () => Promise<void>;
}

export interface StartOpts {
  /** In-process воркеры (ADR-010): recoverInFlight + таймеры. Default false. */
  workers?: boolean;
}

/** Единая точка сборки роутеров (используется CLI и тестами). */
export function buildRouter(cfg: AppConfig, scheduler?: WorkerRuntime, monitorWorker?: MonitorWorker): Router {
  const router = new Router();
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
  registerScheduleRoutes(router, auth);
  registerCalendarRoutes(router, auth);
  registerPlanRoutes(router, auth);
  registerSessionRoutes(router, auth);
  registerDayCapacityRoutes(router, auth);
  registerSourceRoutes(router, auth, cfg, monitor);
  registerScrapedRoutes(router, auth);

  // служебные пинги циклов (F2-1): только когда воркеры запущены
  if (scheduler) registerInternalRoutes(router, scheduler);

  return router;
}

export function createApp(cfg: AppConfig, scheduler?: WorkerRuntime, monitorWorker?: MonitorWorker): (req: IncomingMessage, res: ServerResponse) => void {
  const router = buildRouter(cfg, scheduler, monitorWorker);
  return (req, res) => {
    void router.dispatch(req, res, (msg) => console.log(`[api] ${msg}`));
  };
}

export function startServer(cfg: AppConfig, port: number, log: (msg: string) => void = console.log, opts: StartOpts = {}): Promise<AppHandle> {
  return new Promise((resolve, reject) => {
    const monitorWorker = createMonitorWorker(cfg);
    const scheduler = opts.workers ? createScheduler(cfg, { monitorWorker }) : undefined;
    const server = createServer(createApp(cfg, scheduler, monitorWorker));
    server.once("error", reject);
    server.listen(port, async () => {
      const addr = server.address() as AddressInfo;
      server.removeListener("error", reject);
      log(`[server] started on :${addr.port} (node:${process.version})`);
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
        close: () => {
          scheduler?.stop();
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
