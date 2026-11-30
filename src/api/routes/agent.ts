/**
 * src/api/routes/agent.ts — конфигурация агента (tech spec §5):
 *   PATCH /v1/agents/self            {name?, settings?, system_prompt?}
 *   PATCH /v1/agents/self/features   [{feature_key, enabled?, settings?}]
 *
 * Инвариант ADR-005 (1:1 агент): API не создаёт агентов — только обновляет
 * единственный активный, поэтому инвариант не может быть нарушен.
 * settings — LLM-профили и параметры планнера (ADR-007, ADR-015).
 */
import { type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getActiveAgentByUserId, updateAgent } from "../../db/agents.js";
import { upsertAgentFeature, listFeatures } from "../../db/features.js";
import { FeatureService } from "../../core/featureService.js";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function registerAgentRoutes(router: Router, auth: Middleware): void {
  router.add("PATCH", "/v1/agents/self", async (ctx) => {
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const patch: { name?: string; settings?: Record<string, unknown>; system_prompt?: string | null } = {};
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > 100) {
        throw ApiError.validation("name: string 1..100");
      }
      patch.name = body.name.trim();
    }
    if (body.settings !== undefined) {
      if (!isPlainObject(body.settings)) throw ApiError.validation("settings: object");
      patch.settings = body.settings;
    }
    if (body.system_prompt !== undefined) {
      if (body.system_prompt !== null && (typeof body.system_prompt !== "string" || body.system_prompt.length > 8000)) {
        throw ApiError.validation("system_prompt: string <=8000 or null");
      }
      patch.system_prompt = body.system_prompt;
    }
    const agent = await getActiveAgentByUserId(ctx.userId);
    if (!agent) throw ApiError.notFound("active agent not found");
    const updated = await updateAgent(agent.id, patch);
    if (!updated) throw ApiError.notFound("active agent not found");
    sendJson(ctx.res, 200, updated);
  }, [auth]);

  router.add("PATCH", "/v1/agents/self/features", async (ctx) => {
    if (!Array.isArray(ctx.body)) throw ApiError.validation("body: array of {feature_key, enabled?, settings?}");
    const items = ctx.body as Array<Record<string, unknown>>;
    if (items.length === 0) throw ApiError.validation("body: non-empty array");
    const catalog = new Map((await listFeatures()).map((f) => [f.key, f]));
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.feature_key !== "string" || !catalog.has(item.feature_key)) {
        throw ApiError.validation(`feature_key: one of ${[...catalog.keys()].join(", ")}`);
      }
      if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
        throw ApiError.validation("enabled: boolean");
      }
      if (item.settings !== undefined && !isPlainObject(item.settings)) {
        throw ApiError.validation("settings: object");
      }
    }
    const agent = await getActiveAgentByUserId(ctx.userId);
    if (!agent) throw ApiError.notFound("active agent not found");
    for (const item of items) {
      await upsertAgentFeature(agent.id, {
        feature_key: item.feature_key as string,
        enabled: item.enabled as boolean | undefined,
        settings: (item.settings as Record<string, unknown> | undefined),
      });
    }
    const features = await new FeatureService().all(agent.id);
    sendJson(ctx.res, 200, features);
  }, [auth]);
}
