/**
 * src/api/routes/auth.ts — POST /v1/auth/token (tech spec §5, публичный роут).
 * Проверка PERSONAL_TOKEN; ответ {user, agent, features} — данные для
 * bootstrap PWA (какие функции у агента — для UI настроек).
 */
import type { Router } from "../http.js";
import { ApiError } from "../http.js";
import { sendJson } from "../http.js";
import { parseBearer, safeTokenEquals } from "../../core/auth.js";
import { getFirstUser } from "../../db/users.js";
import { getActiveAgentByUserId } from "../../db/agents.js";
import { FeatureService } from "../../core/featureService.js";
import type { AppConfig } from "../../config.js";

export function registerAuthRoutes(router: Router, cfg: AppConfig): void {
  router.add("POST", "/v1/auth/token", async (ctx) => {
    const body = (ctx.body ?? {}) as { token?: unknown };
    const token = body.token;
    if (typeof token !== "string" || !safeTokenEquals(token, cfg.personalToken)) {
      throw ApiError.unauthorized("invalid token");
    }
    const user = await getFirstUser();
    if (!user) throw ApiError.unauthorized("bootstrap user missing (run bootstrap)");
    const agent = await getActiveAgentByUserId(user.id);
    const features = agent ? await new FeatureService().all(agent.id) : [];
    sendJson(ctx.res, 200, { user, agent, features });
  });
}
