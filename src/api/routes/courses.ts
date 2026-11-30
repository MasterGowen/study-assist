/**
 * src/api/routes/courses.ts — курсы §5 (F3-2):
 *   GET    /v1/courses     -> courses[]
 *   POST   /v1/courses     {name, code?, teacher?, semester_id?, color?}
 *   PATCH  /v1/courses/:id {name?, code?, teacher?, color?, is_archived?, semester_id?}
 *   DELETE /v1/courses/:id -> {deleted: true} (слоты — CASCADE; задания/материалы — SET NULL)
 *
 * Контур мониторинга (ensureCourse) использует db-слой напрямую.
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { createCourse, deleteCourse, getCourseById, listCourses, updateCourse } from "../../db/courses.js";

export function registerCourseRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/courses",
    async (ctx) => {
      sendJson(ctx.res, 200, await listCourses(ctx.userId));
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/courses",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const name = body.name;
      if (typeof name !== "string" || name.trim().length === 0 || name.length > 200) {
        throw ApiError.validation("name: string 1..200");
      }
      const strOrNull = (v: unknown, field: string): string | null => {
        if (v === undefined || v === null) return null;
        if (typeof v !== "string" || v.length > 200) throw ApiError.validation(`${field}: string <=200 or null`);
        return v === "" ? null : v;
      };
      const semesterId = body.semester_id;
      if (semesterId !== undefined && semesterId !== null && typeof semesterId !== "string") {
        throw ApiError.validation("semester_id: string|null");
      }
      sendJson(ctx.res, 201, await createCourse(ctx.userId, {
        name: name.trim(),
        code: strOrNull(body.code, "code"),
        teacher: strOrNull(body.teacher, "teacher"),
        semester_id: (semesterId as string | null) ?? null,
        color: strOrNull(body.color, "color"),
      }));
    },
    [auth],
  );

  router.add(
    "GET",
    "/v1/courses/:id",
    async (ctx) => {
      const c = await getCourseById(ctx.userId, param(ctx, "id"));
      if (!c) throw ApiError.notFound("course not found");
      sendJson(ctx.res, 200, c);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/courses/:id",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: { name?: string; code?: string | null; teacher?: string | null; color?: string | null; is_archived?: boolean; semester_id?: string | null } = {};
      if (body.name !== undefined) {
        if (typeof body.name !== "string" || body.name.trim().length === 0) throw ApiError.validation("name: string 1..200");
        patch.name = body.name.trim();
      }
      const optStr = (v: unknown, field: string): string | null | undefined => {
        if (v === undefined) return undefined;
        if (v === null) return null;
        if (typeof v !== "string" || v.length > 200) throw ApiError.validation(`${field}: string <=200 or null`);
        return v === "" ? null : v;
      };
      patch.code = optStr(body.code, "code");
      patch.teacher = optStr(body.teacher, "teacher");
      patch.color = optStr(body.color, "color");
      if (body.semester_id !== undefined) {
        if (body.semester_id !== null && typeof body.semester_id !== "string") throw ApiError.validation("semester_id: string|null");
        patch.semester_id = body.semester_id as string | null;
      }
      if (body.is_archived !== undefined) {
        if (typeof body.is_archived !== "boolean") throw ApiError.validation("is_archived: boolean");
        patch.is_archived = body.is_archived;
      }
      if (Object.keys(patch).length === 0) throw ApiError.validation("empty patch");
      const updated = await updateCourse(ctx.userId, param(ctx, "id"), patch);
      if (!updated) throw ApiError.notFound("course not found");
      sendJson(ctx.res, 200, updated);
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/courses/:id",
    async (ctx) => {
      const deleted = await deleteCourse(ctx.userId, param(ctx, "id"));
      if (!deleted) throw ApiError.notFound("course not found");
      sendJson(ctx.res, 200, { deleted: true });
    },
    [auth],
  );
}

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}
