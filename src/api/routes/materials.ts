/**
 * src/api/routes/materials.ts — материалы §5 (F3-2, ADR-013):
 *   GET    /v1/materials          ?course_id&kind&q -> materials[]
 *   POST   /v1/materials          multipart {title, kind, course_id?, tags?,
 *                                   url?, text_content?, file?} -> material
 *   GET    /v1/materials/:id      -> material
 *   PATCH  /v1/materials/:id      {title?, kind?, course_id?, tags?} -> material
 *   DELETE /v1/materials/:id      -> {deleted: true}
 *   GET    /v1/materials/:id/file -> binary (Content-Disposition: attachment)
 *
 * POST принимает multipart/form-data (F3-2, src/api/multipart.ts);
 * без файла — заметка/ссылка (text_content/url в полях формы).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import type { MultipartBody } from "../multipart.js";
import { MaterialService } from "../../services/materials.js";
import type { AppConfig } from "../../config.js";

export function registerMaterialRoutes(router: Router, auth: Middleware, cfg: AppConfig): void {
  const service = new MaterialService(cfg.fileStoragePath);

  router.add(
    "GET",
    "/v1/materials",
    async (ctx) => {
      const filter: { course_id?: string; kind?: string; q?: string } = {};
      const courseId = ctx.query.get("course_id");
      if (courseId) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(courseId)) {
          throw ApiError.validation("course_id: uuid");
        }
        filter.course_id = courseId;
      }
      const kind = ctx.query.get("kind");
      if (kind) filter.kind = kind;
      const q = ctx.query.get("q");
      if (q) filter.q = q.slice(0, 200);
      sendJson(ctx.res, 200, await service.list(ctx.userId, filter));
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/materials",
    async (ctx) => {
      const body = ctx.body as MultipartBody | null;
      if (!body || typeof body !== "object" || !("fields" in body)) {
        throw ApiError.validation("content-type: multipart/form-data");
      }
      const f = body.fields;
      const title = f.title ?? "";
      const kind = f.kind ?? "";
      const tagsRaw = f.tags;
      const tags = tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 20) : undefined;
      const file = body.files.find((x) => x.field === "file");
      const material = await service.create(ctx.userId, {
        title,
        kind,
        course_id: f.course_id || null,
        url: f.url || null,
        text_content: f.text_content || null,
        tags,
        file: file ? { filename: file.filename ?? "file", data: file.data, contentType: file.contentType } : undefined,
      });
      sendJson(ctx.res, 201, material);
    },
    [auth],
  );

  router.add(
    "GET",
    "/v1/materials/:id",
    async (ctx) => {
      sendJson(ctx.res, 200, await service.get(ctx.userId, param(ctx, "id")));
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/materials/:id",
    async (ctx) => {
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: { title?: string; kind?: string; course_id?: string | null; tags?: string[] } = {};
      if (body.title !== undefined) {
        if (typeof body.title !== "string") throw ApiError.validation("title: string");
        patch.title = body.title;
      }
      if (body.kind !== undefined) {
        if (typeof body.kind !== "string") throw ApiError.validation("kind: string");
        patch.kind = body.kind;
      }
      if (body.course_id !== undefined) {
        if (body.course_id !== null && typeof body.course_id !== "string") throw ApiError.validation("course_id: string|null");
        patch.course_id = body.course_id;
      }
      if (body.tags !== undefined) {
        if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== "string")) throw ApiError.validation("tags: string[]");
        patch.tags = body.tags as string[];
      }
      sendJson(ctx.res, 200, await service.update(ctx.userId, param(ctx, "id"), patch));
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/materials/:id",
    async (ctx) => {
      await service.delete(ctx.userId, param(ctx, "id"));
      sendJson(ctx.res, 200, { deleted: true });
    },
    [auth],
  );

  router.add(
    "GET",
    "/v1/materials/:id/file",
    async (ctx) => {
      const { data, filename, contentType } = await service.getFile(ctx.userId, param(ctx, "id"));
      const quoted = filename.replace(/"/g, '\\"');
      ctx.res.writeHead(200, {
        "content-type": contentType,
        "content-length": data.length,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      });
      ctx.res.end(data);
    },
    [auth],
  );
}

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}
