/**
 * src/api/routes/plans.ts — роуты плана учёбы §5 (F1-4):
 *   GET   /v1/plans                 ?from&to | ?period=YYYY-MM-DD | default=сегодня
 *                                   -> [{...plan, items: [...]}] (текущий/история)
 *   PATCH /v1/plans/:id/items/:iid  {status: done|skipped|moved}
 *                                   -> item (plan-vs-fact; done -> study_sessions)
 *
 * Полный цикл buildPlan (дет-черновик + LLM-подстройка) вызывается
 * утренним воркером (F2-4), а не API-роутом.
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getPool } from "../../db/pool.js";
import { listPlans, listPlanItems, type StudyPlanItemRow, type StudyPlanRow } from "../../db/studyPlans.js";
import { PlannerService, type ItemStatus } from "../../services/planner.js";
import { currentDateStr } from "../../core/timezones.js";

const service = new PlannerService();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

/** Планы пользователя, пересекающие [from, to], с items. */
async function plansWithItems(userId: string, from: string, to: string): Promise<Array<StudyPlanRow & { items: StudyPlanItemRow[] }>> {
  const plans = await listPlans(undefined, userId, from, to);
  const out: Array<StudyPlanRow & { items: StudyPlanItemRow[] }> = [];
  for (const p of plans) {
    out.push({ ...p, items: await listPlanItems(undefined, p.id) });
  }
  return out;
}

export function registerPlanRoutes(router: Router, auth: Middleware, notify?: (userId: string, event: string, data?: Record<string, unknown>) => void): void {
  router.add(
    "GET",
    "/v1/plans",
    async (ctx) => {
      const from = ctx.query.get("from");
      const to = ctx.query.get("to");
      const period = ctx.query.get("period");
      let rangeStart: string;
      let rangeEnd: string;
      if (from && to) {
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw ApiError.validation("from/to: YYYY-MM-DD");
        if (to < from) throw ApiError.validation("to must be >= from");
        rangeStart = from;
        rangeEnd = to;
      } else if (period) {
        if (!DATE_RE.test(period)) throw ApiError.validation("period: YYYY-MM-DD");
        rangeStart = period;
        rangeEnd = period;
      } else {
        // текущий план: день, который покрывает «сегодня» (TZ из users)
        const tzRow = await getPool().query<{ timezone: string }>("SELECT timezone FROM users WHERE id = $1", [ctx.userId]);
        const today = currentDateStr(tzRow.rows[0]?.timezone ?? "UTC");
        rangeStart = today;
        rangeEnd = today;
      }
      const plans = await plansWithItems(ctx.userId, rangeStart, rangeEnd);
      sendJson(ctx.res, 200, plans);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/plans/:id/items/:iid",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const status = body.status;
      if (typeof status !== "string") throw ApiError.validation("status: done|skipped|moved");
      const item = await service.markItem(ctx.userId, param(ctx, "id"), param(ctx, "iid"), status as ItemStatus);
      try {
        notify?.(ctx.userId, "agenda", { reason: "plan" });
      } catch {
        /* best-effort */
      }
      sendJson(ctx.res, 200, item);
    },
    [auth],
  );
}
