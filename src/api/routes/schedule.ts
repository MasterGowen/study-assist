/**
 * src/api/routes/schedule.ts — роуты расписания §5 (F1-3):
 *   GET/POST   /v1/schedule/slots
 *   PATCH/DELETE /v1/schedule/slots/:id
 *   POST/PATCH/DELETE /v1/schedule/exceptions(/:id)
 *   GET               /v1/schedule/exceptions   (F3-2: UI, аддитивное расширение §5)
 *
 * Каждая мутация триггерит reconcile в той же транзакции
 * (CalendarService -> Reconciler, §3.3.1 п.7).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import {
  CalendarService,
  EXCEPTION_KINDS,
  SLOT_KINDS,
  normalizeTime,
  requireDate,
  requireIso,
} from "../../services/calendar.js";
import { listSlotsForUser, listExceptionsForUser, type CreateExceptionInput } from "../../db/schedule.js";

const service = new CalendarService();

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

export function registerScheduleRoutes(router: Router, auth: Middleware, notify?: (userId: string, event: string, data?: Record<string, unknown>) => void): void {
  // F3-2: мутация слота/исключения меняет материализованное расписание
  // (reconcile в той же tx) -> WS 'agenda' (клиент перечитывает повестку).
  const notifyAgenda = (userId: string): void => {
    try {
      notify?.(userId, "agenda", { reason: "schedule" });
    } catch {
      /* notify — best-effort */
    }
  };
  router.add(
    "GET",
    "/v1/schedule/slots",
    async (ctx) => {
      const slots = await listSlotsForUser(undefined, ctx.userId);
      sendJson(ctx.res, 200, slots);
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/schedule/slots",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof body.course_id !== "string" || body.course_id.length === 0) {
        throw ApiError.validation("course_id: string");
      }
      const slot = await service.createSlot(ctx.userId, {
        course_id: body.course_id,
        weekday: body.weekday as number,
        start_time: normalizeTime(body.start_time, "start_time"),
        end_time: normalizeTime(body.end_time, "end_time"),
        location: body.location === undefined ? null : (body.location as string | null),
        kind: body.kind === undefined ? "lecture" : (body.kind as string),
        valid_from: requireDate(body.valid_from, "valid_from"),
        valid_to: body.valid_to === undefined ? null : requireDate(body.valid_to, "valid_to"),
      });
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 201, slot);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/schedule/slots/:id",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (body.weekday !== undefined) patch.weekday = body.weekday;
      if (body.start_time !== undefined) patch.start_time = normalizeTime(body.start_time, "start_time");
      if (body.end_time !== undefined) patch.end_time = normalizeTime(body.end_time, "end_time");
      if (body.location !== undefined) patch.location = body.location as string | null;
      if (body.kind !== undefined) patch.kind = body.kind;
      if (body.valid_from !== undefined) patch.valid_from = requireDate(body.valid_from, "valid_from");
      if (body.valid_to === null) patch.valid_to = null;
      else if (body.valid_to !== undefined) patch.valid_to = requireDate(body.valid_to, "valid_to");
      if (Object.keys(patch).length === 0) throw ApiError.validation("empty patch");
      const slot = await service.updateSlot(ctx.userId, param(ctx, "id"), patch as never);
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 200, slot);
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/schedule/slots/:id",
    async (ctx) => {
      await service.deleteSlot(ctx.userId, param(ctx, "id"));
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 200, { deleted: true });
    },
    [auth],
  );

  // ---------------- exceptions ----------------

  router.add(
    "GET",
    "/v1/schedule/exceptions",
    async (ctx) => {
      const exs = await listExceptionsForUser(undefined, ctx.userId);
      sendJson(ctx.res, 200, exs);
    },
    [auth],
  );

  function exceptionInputFrom(body: Record<string, unknown>): CreateExceptionInput {
    const slotId = body.schedule_slot_id;
    if (typeof slotId !== "string" || slotId.length === 0) throw ApiError.validation("schedule_slot_id: string");
    const kind = body.exception_kind;
    if (typeof kind !== "string" || !(EXCEPTION_KINDS as readonly string[]).includes(kind)) {
      throw ApiError.validation(`exception_kind: one of ${EXCEPTION_KINDS.join(", ")}`);
    }
    return {
      schedule_slot_id: slotId,
      on_date: requireDate(body.on_date, "on_date"),
      exception_kind: kind as CreateExceptionInput["exception_kind"],
      new_start: body.new_start === undefined ? undefined : requireIso(body.new_start, "new_start"),
      new_end: body.new_end === undefined ? undefined : requireIso(body.new_end, "new_end"),
      note: body.note === undefined ? null : (body.note as string | null),
    };
  }

  router.add(
    "POST",
    "/v1/schedule/exceptions",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const ex = await service.createException(ctx.userId, exceptionInputFrom(body));
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 201, ex);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/schedule/exceptions/:id",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (body.schedule_slot_id !== undefined) patch.schedule_slot_id = body.schedule_slot_id;
      if (body.on_date !== undefined) patch.on_date = requireDate(body.on_date, "on_date");
      if (body.exception_kind !== undefined) patch.exception_kind = body.exception_kind;
      if (body.new_start === null) patch.new_start = null;
      else if (body.new_start !== undefined) patch.new_start = requireIso(body.new_start, "new_start");
      if (body.new_end === null) patch.new_end = null;
      else if (body.new_end !== undefined) patch.new_end = requireIso(body.new_end, "new_end");
      if (body.note !== undefined) patch.note = body.note as string | null;
      if (Object.keys(patch).length === 0) throw ApiError.validation("empty patch");
      const ex = await service.updateException(ctx.userId, param(ctx, "id"), patch as never);
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 200, ex);
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/schedule/exceptions/:id",
    async (ctx) => {
      await service.deleteException(ctx.userId, param(ctx, "id"));
      notifyAgenda(ctx.userId);
      sendJson(ctx.res, 200, { deleted: true });
    },
    [auth],
  );
}
