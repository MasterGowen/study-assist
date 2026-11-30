/**
 * src/api/routes/calendar.ts — роуты календаря §5 (F1-3):
 *   GET  /v1/calendar  ?date=YYYY-MM-DD | ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *       -> agenda[]: занятия/события/дедлайны/блоки учёбы, overdue-флаг;
 *          границы дня — в TZ пользователя (ADR-001 п.8).
 *   POST /v1/calendar  {kind, title, starts_at, ends_at?, location?, notes?}
 *       -> personal/manual-события (kind='assignment' не принимается).
 */
import { type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { CalendarService, MANUAL_EVENT_KINDS, requireIso } from "../../services/calendar.js";

const service = new CalendarService();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function registerCalendarRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/calendar",
    async (ctx) => {
      const date = ctx.query.get("date");
      const from = ctx.query.get("from");
      const to = ctx.query.get("to");
      if (date) {
        if (!DATE_RE.test(date)) throw ApiError.validation("date: YYYY-MM-DD");
        const agenda = await service.dayAgenda(ctx.userId, date);
        sendJson(ctx.res, 200, agenda);
        return;
      }
      if (from || to) {
        if (!from || !to) throw ApiError.validation("both from and to are required");
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw ApiError.validation("from/to: YYYY-MM-DD");
        const agenda = await service.rangeAgenda(ctx.userId, from, to);
        sendJson(ctx.res, 200, agenda);
        return;
      }
      throw ApiError.validation("either date or from+to is required");
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/calendar",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const kind = body.kind;
      if (typeof kind !== "string" || !(MANUAL_EVENT_KINDS as readonly string[]).includes(kind)) {
        throw ApiError.validation(`kind: one of ${MANUAL_EVENT_KINDS.join(", ")}`);
      }
      const title = body.title;
      if (typeof title !== "string" || title.trim().length === 0) {
        throw ApiError.validation("title: non-empty string");
      }
      const event = await service.createEvent(ctx.userId, {
        kind,
        title,
        starts_at: requireIso(body.starts_at, "starts_at"),
        ends_at: body.ends_at === undefined ? undefined : requireIso(body.ends_at, "ends_at"),
        location: body.location === undefined ? null : (body.location as string | null),
        notes: body.notes === undefined ? null : (body.notes as string | null),
      });
      sendJson(ctx.res, 201, event);
    },
    [auth],
  );
}
