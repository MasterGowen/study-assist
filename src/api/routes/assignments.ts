/**
 * src/api/routes/assignments.ts — роуты заданий §5 (F1-2):
 *   GET    /v1/assignments            ?course_id&status&include_overdue&from&to
 *   POST   /v1/assignments            {title, description?, type?, course_id?, due_at?, priority?, estimated_hours?, url?, subtasks?}
 *   GET    /v1/assignments/:id        assignment + subtasks + progress[]
 *   PATCH  /v1/assignments/:id        {to_status, score?, note?} — только через машину (409)
 *
 * subtasks-роуты — в routes/subtasks.ts.
 * actor API-переходов = 'user'; напоминания при создании — не здесь (F2-4).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { AssignmentService } from "../../services/assignments.js";
import {
  ASSIGNMENT_STATUSES,
  ASSIGNMENT_TYPES,
  type AssignmentStatus,
  type AssignmentType,
} from "../../db/assignments.js";

const service = new AssignmentService();

const ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** URL-параметр: роутер гарантирует наличие сегмента при совпадении паттерна. */
function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

function parseIso(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw ApiError.validation(`${field}: ISO-8601 timestamp`);
  }
  return v;
}

function parsePositiveNumber(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw ApiError.validation(`${field}: positive number`);
  return v;
}

export function registerAssignmentRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/assignments",
    async (ctx) => {
      const q = ctx.query;
      const filter: Parameters<AssignmentService["list"]>[1] = {};
      if (q.get("course_id")) filter.course_id = q.get("course_id")!;
      const status = q.get("status");
      if (status) {
        if (!(ASSIGNMENT_STATUSES as readonly string[]).includes(status)) {
          throw ApiError.validation(`status: one of ${ASSIGNMENT_STATUSES.join(", ")}`);
        }
        filter.status = status as AssignmentStatus;
      }
      const incOverdue = q.get("include_overdue");
      if (incOverdue !== null && incOverdue !== "true" && incOverdue !== "false") {
        throw ApiError.validation("include_overdue: true|false");
      }
      if (incOverdue !== null) filter.include_overdue = incOverdue === "true";
      if (q.get("from")) {
        filter.from = parseIso(q.get("from"), "from") ?? undefined;
      }
      if (q.get("to")) {
        filter.to = parseIso(q.get("to"), "to") ?? undefined;
      }
      const items = await service.list(ctx.userId, filter);
      sendJson(ctx.res, 200, items);
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/assignments",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const rawType = body.type;
      if (
        rawType !== undefined &&
        (typeof rawType !== "string" || !(ASSIGNMENT_TYPES as readonly string[]).includes(rawType))
      ) {
        throw ApiError.validation(`type: one of ${ASSIGNMENT_TYPES.join(", ")}`);
      }
      const subtasks = (body.subtasks ?? []) as Array<{ title?: unknown; due_at?: unknown }>;
      for (const st of subtasks) {
        if (typeof st?.title !== "string" || st.title.trim().length === 0) {
          throw ApiError.validation("subtasks[].title: non-empty string");
        }
      }
      const created = await service.create(ctx.userId, {
        title: typeof body.title === "string" ? body.title : "",
        description: body.description === undefined ? null : (body.description as string | null),
        type: rawType as AssignmentType | undefined,
        course_id: (body.course_id as string | undefined) ?? null,
        due_at: parseIso(body.due_at, "due_at"),
        priority: body.priority === undefined ? undefined : (body.priority as number),
        estimated_hours: parsePositiveNumber(body.estimated_hours, "estimated_hours"),
        url: body.url === undefined ? null : (body.url as string | null),
        subtasks: subtasks.map((st) => ({ title: st.title as string, due_at: parseIso(st.due_at, "subtasks[].due_at") })),
      });
      sendJson(ctx.res, 201, created);
    },
    [auth],
  );

  router.add(
    "GET",
    "/v1/assignments/:id",
    async (ctx) => {
      const detail = await service.get(ctx.userId, param(ctx, "id"));
      sendJson(ctx.res, 200, detail);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/assignments/:id",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const to = body.to_status;
      if (typeof to !== "string" || !(ASSIGNMENT_STATUSES as readonly string[]).includes(to)) {
        throw ApiError.validation(`to_status: one of ${ASSIGNMENT_STATUSES.join(", ")}`);
      }
      const updated = await service.transition(ctx.userId, param(ctx, "id"), to as AssignmentStatus, {
        score: body.score === undefined ? undefined : (body.score as number | null),
        note: body.note === undefined ? null : (body.note as string | null),
        actor: "user",
      });
      sendJson(ctx.res, 200, updated);
    },
    [auth],
  );
}
