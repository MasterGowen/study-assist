/**
 * src/api/routes/sessions.ts — роут фактических сессий учёбы §5 (F1-4):
 *   POST /v1/study-sessions  {assignment_id?, course_id?, started_at,
 *       ended_at?, minutes?, notes?} -> session
 *
 * Фактические сессии — план-vs-fact (ADR-015): сюда же пишутся строки
 * при markItem(done) (notes='plan item done').
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { PlannerService } from "../../services/planner.js";

const service = new PlannerService();

const ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function requireIso(v: unknown, field: string): Date {
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw ApiError.validation(`${field}: ISO-8601 timestamp`);
  }
  return new Date(v);
}

export function registerSessionRoutes(router: Router, auth: Middleware): void {
  router.add(
    "POST",
    "/v1/study-sessions",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      let minutes: number | null = null;
      if (body.minutes !== undefined) {
        if (typeof body.minutes !== "number" || !Number.isFinite(body.minutes) || body.minutes <= 0) {
          throw ApiError.validation("minutes: positive number");
        }
        minutes = body.minutes;
      }
      const session = await service.recordSession(ctx.userId, {
        assignment_id: body.assignment_id === undefined ? null : (body.assignment_id as string | null),
        course_id: body.course_id === undefined ? null : (body.course_id as string | null),
        started_at: requireIso(body.started_at, "started_at"),
        ended_at:
          body.ended_at === undefined || body.ended_at === null ? undefined : requireIso(body.ended_at, "ended_at"),
        minutes,
        notes: body.notes === undefined ? null : (body.notes as string | null),
      });
      sendJson(ctx.res, 201, session);
    },
    [auth],
  );
}
