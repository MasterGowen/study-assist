/**
 * src/api/routes/sources.ts — роуты источников мониторинга §5 (F2-2):
 *   GET    /v1/sources                 источники пользователя
 *   POST   /v1/sources                 {kind, title, url?, parser_config?, check_interval?, course_id?}
 *   PATCH  /v1/sources/:id             частичное обновление
 *   DELETE /v1/sources/:id
 *   POST   /v1/sources/:id/credentials {login?, secret?, cookie?}
 *        -> AES-GCM шифртекст в БД (принцип 7); в ответе секреты НЕ возвращаются
 *   POST   /v1/sources/:id/check       ручной обход (строка agent_runs,
 *        status ok/error; сбой fetch/extract — элементы не создаются)
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import {
  createSource,
  deleteSource,
  listSources,
  saveCredentials,
  updateSource,
  isValidSourceKind,
  type CreateSourceInput,
  type UpdateSourceInput,
} from "../../db/sources.js";
import { getActiveAgentByUserId } from "../../db/agents.js";
import { FeatureService } from "../../core/featureService.js";
import { CryptoService } from "../../core/crypto.js";
import type { AppConfig } from "../../config.js";
import type { MonitorWorker } from "../../services/monitoring/monitor.js";

const URL_RE = /^https?:\/\/.+/;

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

function parseUrl(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !URL_RE.test(v)) throw ApiError.validation(`${field}: http(s) URL`);
  return v;
}

function parseParserConfig(v: unknown): Record<string, unknown> | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw ApiError.validation("parser_config: object");
  return v as Record<string, unknown>;
}

function parseCheckInterval(v: unknown): number | string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && /^\d+\s*(hours?|minutes?|days?|weeks?)$/.test(v.trim())) return v;
  throw ApiError.validation("check_interval: positive number (hours) or 'N hours|minutes|days|weeks'");
}

export function registerSourceRoutes(router: Router, auth: Middleware, cfg: AppConfig, monitor: MonitorWorker): void {
  const crypto = new CryptoService(cfg.cryptoKey);

  router.add(
    "GET",
    "/v1/sources",
    async (ctx) => {
      sendJson(ctx.res, 200, await listSources(ctx.userId));
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/sources",
    async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.title !== "string" || b.title.trim().length === 0) throw ApiError.validation("title: required");
      if (!isValidSourceKind(b.kind)) throw ApiError.validation(`kind: one of lms, email, telegram, site, rss, api, manual`);
      const input: CreateSourceInput = {
        kind: b.kind as string,
        title: b.title.trim(),
        url: parseUrl(b.url, "url"),
        parser_config: parseParserConfig(b.parser_config) ?? {},
        check_interval: parseCheckInterval(b.check_interval),
        course_id: b.course_id != null ? (typeof b.course_id === "string" ? b.course_id : null) : null,
      };
      if (input.course_id !== null && typeof b.course_id !== "string") throw ApiError.validation("course_id: uuid");
      const row = await createSource(ctx.userId, input);
      sendJson(ctx.res, 201, row);
    },
    [auth],
  );

  router.add(
    "PATCH",
    "/v1/sources/:id",
    async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      const patch: UpdateSourceInput = {};
      if (b.kind !== undefined) {
        if (!isValidSourceKind(b.kind)) throw ApiError.validation("kind: one of lms, email, telegram, site, rss, api, manual");
        patch.kind = b.kind as string;
      }
      if (b.title !== undefined) {
        if (typeof b.title !== "string" || b.title.trim().length === 0) throw ApiError.validation("title: required");
        patch.title = b.title.trim();
      }
      if (b.url !== undefined) patch.url = parseUrl(b.url, "url");
      if (b.parser_config !== undefined) patch.parser_config = parseParserConfig(b.parser_config);
      if (b.check_interval !== undefined) patch.check_interval = parseCheckInterval(b.check_interval);
      if (b.is_enabled !== undefined) {
        if (typeof b.is_enabled !== "boolean") throw ApiError.validation("is_enabled: boolean");
        patch.is_enabled = b.is_enabled;
      }
      const row = await updateSource(ctx.userId, param(ctx, "id"), patch);
      if (!row) throw ApiError.notFound("source not found");
      sendJson(ctx.res, 200, row);
    },
    [auth],
  );

  router.add(
    "DELETE",
    "/v1/sources/:id",
    async (ctx) => {
      const ok = await deleteSource(ctx.userId, param(ctx, "id"));
      if (!ok) throw ApiError.notFound("source not found");
      sendJson(ctx.res, 200, { ok: true });
    },
    [auth],
  );

  // Секреты: только запись (AES-GCM шифртекст в БД), ответ без секретов.
  // Контракт: полная замена набора (отсутствующее поле сбрасывается в null).
  router.add(
    "POST",
    "/v1/sources/:id/credentials",
    async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      const str = (v: unknown, f: string): string | null => {
        if (v === undefined || v === null) return null;
        if (typeof v !== "string") throw ApiError.validation(`${f}: string`);
        return v;
      };
      const login = str(b.login, "login");
      const secret = str(b.secret, "secret");
      const cookie = str(b.cookie, "cookie");
      if (login === null && secret === null && cookie === null) {
        throw ApiError.validation("at least one of: login, secret, cookie");
      }
      const sourceId = param(ctx, "id");
      // проверка владения: чужой id -> 404 (секрет чужому не светим)
      const list = await listSources(ctx.userId);
      if (!list.some((s) => s.id === sourceId)) throw ApiError.notFound("source not found");
      await saveCredentials(sourceId, { login, secret, cookie }, crypto);
      sendJson(ctx.res, 200, { ok: true, has_credentials: true });
    },
    [auth],
  );

  // Ручной обход: аудит (agent_runs) + сбой fetch/extract -> error.
  router.add(
    "POST",
    "/v1/sources/:id/check",
    async (ctx) => {
      const sourceId = param(ctx, "id");
      const list = await listSources(ctx.userId);
      const source = list.find((s) => s.id === sourceId);
      if (!source) throw ApiError.notFound("source not found");
      const agent = await getActiveAgentByUserId(ctx.userId);
      if (!agent) throw ApiError.conflict("no active agent");
      const fs = new FeatureService();
      if (!(await fs.isEnabled(agent.id, "monitoring"))) throw ApiError.conflict("feature 'monitoring' is disabled");
      const run = await monitor.checkSourceOnce(agent, source);
      sendJson(ctx.res, run.status === "ok" ? 200 : 502, {
        run_id: run.runId,
        status: run.status,
        items_found: run.itemsFound,
        log: run.log,
      });
    },
    [auth],
  );
}
