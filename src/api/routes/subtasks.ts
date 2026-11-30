/**
 * src/api/routes/subtasks.ts — роуты подзадач §5 (F1-2):
 *   POST   /v1/assignments/:id/subtasks          {title, due_at?}
 *   PATCH  /v1/assignments/:id/subtasks/:sid     {is_done?}
 *   DELETE /v1/assignments/:id/subtasks/:sid
 *
 * Подзадача принадлежит заданию: наличие задания и принадлежность
 * пользователю проверяются на каждом запросе (иначе — 404).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { createSubtask, deleteSubtask, getAssignmentById, updateSubtask } from "../../db/assignments.js";
import { withTx } from "../../db/pool.js";

const ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function parseIso(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw ApiError.validation(`${field}: ISO-8601 timestamp`);
  }
  return v;
}

/** URL-параметр: роутер гарантирует наличие сегмента при совпадении паттерна. */
function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

export function registerSubtaskRoutes(router: Router, auth: Middleware): void {
  router.add(
    "POST",
    "/v1/assignments/:id/subtasks",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const due_at = parseIso(body.due_at, "due_at");
      const subtask = await withTx(async (client) => {
        const exists = await getAssignmentById(ctx.userId, param(ctx, "id"));
        if (!exists) throw ApiError.notFound("assignment not found");
        if (typeof body.title !== "string" || body.title.trim().length === 0) {
          throw ApiError.validation("title: non-empty string");
        }
        return createSubtask(client, param(ctx, "id"), { title: body.title, due_at });
      });
      sendJson(ctx.res, 201, subtask);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/assignments/:id/subtasks/:sid",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const exists = await getAssignmentById(ctx.userId, param(ctx, "id"));
      if (!exists) throw ApiError.notFound("assignment not found");
      const patch: { is_done?: boolean } = {};
      if (body.is_done !== undefined) {
        if (typeof body.is_done !== "boolean") throw ApiError.validation("is_done: boolean");
        patch.is_done = body.is_done;
      }
      const updated = await updateSubtask(param(ctx, "id"), param(ctx, "sid"), patch);
      if (!updated) throw ApiError.notFound("subtask not found");
      sendJson(ctx.res, 200, updated);
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/assignments/:id/subtasks/:sid",
    async (ctx) => {
      const exists = await getAssignmentById(ctx.userId, param(ctx, "id"));
      if (!exists) throw ApiError.notFound("assignment not found");
      const deleted = await deleteSubtask(param(ctx, "id"), param(ctx, "sid"));
      if (!deleted) throw ApiError.notFound("subtask not found");
      sendJson(ctx.res, 200, { deleted: true });
    },
    [auth],
  );
}
