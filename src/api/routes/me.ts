/**
 * src/api/routes/me.ts — GET /v1/me (tech spec §5).
 * Профиль: user + agent + agent_features (полностью — для UI настроек)
 * + notification_settings.
 */
import { type Router, type Middleware, sendJson } from "../http.js";
import { getActiveAgentByUserId } from "../../db/agents.js";
import { getNotificationSettings } from "../../db/notificationSettings.js";
import { FeatureService } from "../../core/featureService.js";

export function registerMeRoutes(router: Router, auth: Middleware): void {
  router.add("GET", "/v1/me", async (ctx) => {
    const agent = await getActiveAgentByUserId(ctx.userId);
    const features = agent ? await new FeatureService().all(agent.id) : [];
    const notificationSettings = await getNotificationSettings(ctx.userId);
    sendJson(ctx.res, 200, {
      user: {
        id: ctx.user.id,
        display_name: ctx.user.display_name,
        timezone: ctx.user.timezone,
        locale: ctx.user.locale,
      },
      agent,
      features,
      notificationSettings,
    });
  }, [auth]);
}
