/**
 * src/api/routes/dayCapacity.ts — ёмкость дня §5 (F1-4):
 *   GET /v1/day-capacity/:date  -> day_capacity (404, если строки нет)
 *   PUT /v1/day-capacity/:date  {available_minutes?, busy_minutes?,
 *                                energy_level?, note?} -> upsert
 *
 * Используется планнером: при отсутствии строки — defaults из
 * agents.settings.planner и busy из personal-событий (§3.3.2 п.2).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getCapacity, upsertCapacity, type UpsertCapacityInput } from "../../db/dayCapacity.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

function requireNonNegInt(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw ApiError.validation(`${field}: non-negative integer`);
  return v;
}

export function registerDayCapacityRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/day-capacity/:date",
    async (ctx) => {
      const day = param(ctx, "date");
      if (!DATE_RE.test(day)) throw ApiError.validation("date: YYYY-MM-DD");
      const row = await getCapacity(undefined, ctx.userId, day);
      if (!row) throw ApiError.notFound("day capacity not found");
      sendJson(ctx.res, 200, row);
    },
    [auth],
  );

  router.add(
    "PUT",
    "/v1/day-capacity/:date",
    async (ctx) => {
      const day = param(ctx, "date");
      if (!DATE_RE.test(day)) throw ApiError.validation("date: YYYY-MM-DD");
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: UpsertCapacityInput = {};
      if (body.available_minutes !== undefined) patch.available_minutes = requireNonNegInt(body.available_minutes, "available_minutes");
      if (body.busy_minutes !== undefined) patch.busy_minutes = requireNonNegInt(body.busy_minutes, "busy_minutes");
      if (body.energy_level !== undefined) {
        if (typeof body.energy_level !== "number" || !Number.isInteger(body.energy_level) || body.energy_level < 1 || body.energy_level > 5) {
          throw ApiError.validation("energy_level: integer 1..5");
        }
        patch.energy_level = body.energy_level;
      }
      if (body.note !== undefined) patch.note = body.note as string | null;
      if (Object.keys(patch).length === 0) throw ApiError.validation("empty patch");
      const row = await upsertCapacity(ctx.userId, day, patch);
      sendJson(ctx.res, 200, row);
    },
    [auth],
  );
}
