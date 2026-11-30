/**
 * src/api/routes/status.ts — GET /v1/status (tech spec §5, F2-5):
 * AgentStatus (контракт — src/services/status.ts): runs 7д по kind,
 * sources (с флагом «молчит»), дайджесты 7д, расход LLM 24ч/7д,
 * pending. Пустая система — 200 с нулями, не 500.
 */
import { type Router, type Middleware, sendJson } from "../http.js";
import { StatusService } from "../../services/status.js";

export function registerStatusRoutes(router: Router, auth: Middleware): void {
  const service = new StatusService();
  router.add(
    "GET",
    "/v1/status",
    async (ctx) => {
      const status = await service.agentStatus(ctx.userId);
      sendJson(ctx.res, 200, status);
    },
    [auth],
  );
}
