/**
 * src/api/routes/internal.ts — служебные пинги циклов (F2-1, ADR-010).
 *
 *   GET  /v1/internal/cycles           -> [{name, runKind, featureKey,
 *                                          intervalMs, dailyAt, inFlight, last}]
 *   POST /v1/internal/cycles/:name     {delayMs?} -> 202 {started, reason?,
 *                                          runIds}
 *
 * Auth: служебный токен процесса — заголовок x-internal-token
 * (INTERNAL_TOKEN из ENV либо randomUUID на старте; известен только
 * процессу). Публичный auth (Bearer PERSONAL_TOKEN) сюда не подходит.
 *
 * Назначение: внешний запуск длинных циклов (pg_cron → HTTP; в этом
 * стеке pg_cron отсутствует — см. README, F0-2), диагностика, тесты.
 * In-process таймеры вызывают runtime.tick напрямую. Двойные запуски
 * (timer + внешний триггер) исключены БД-lock'ом (tryCycleLock,
 * критерий F2-1 №4) — повторный пинг вернёт 202 со started=false.
 *
 * delayMs: служебная задержка внутри цикла (0..300000) — проверка
 * recoverInFlight после kill -9 и отладка; обычный запуск — без поля.
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import type { WorkerRuntime } from "../../workers/runtime.js";

export function registerInternalRoutes(router: Router, runtime: WorkerRuntime): void {
  const internalAuth: Middleware = (ctx) => {
    const token = ctx.req.headers["x-internal-token"];
    if (typeof token !== "string" || token.length === 0 || token !== runtime.internalToken) {
      throw ApiError.unauthorized("internal token required (x-internal-token)");
    }
  };

  router.add(
    "GET",
    "/v1/internal/cycles",
    (ctx) => {
      sendJson(ctx.res, 200, runtime.info());
    },
    [internalAuth],
  );

  router.add(
    "POST",
    "/v1/internal/cycles/:name",
    async (ctx) => {
      const name = ctx.params["name"] ?? "";
      if (!runtime.has(name)) throw ApiError.notFound(`cycle not found: ${name}`);
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      let delayMs = 0;
      if (body.delayMs !== undefined) {
        if (typeof body.delayMs !== "number" || !Number.isFinite(body.delayMs) || body.delayMs < 0 || body.delayMs > 300_000) {
          throw ApiError.validation("delayMs: number 0..300000");
        }
        delayMs = body.delayMs;
      }
      const result = await runtime.tick(name, { holdMs: delayMs });
      sendJson(ctx.res, 202, result);
    },
    [internalAuth],
  );
}
