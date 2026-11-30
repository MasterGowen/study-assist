/**
 * src/api/routes/scraped.ts — очередь подтверждений §5 (F2-2):
 *   GET  /v1/scraped?status=new|imported|ignored|failed   (default new)
 *   POST /v1/scraped/:id  {decision: import|ignore}
 *        = то же, что inline-кнопки Telegram (F2-3); решение — ImportService
 *        (assignment/deadline -> задание; schedule_event -> слоты+reconcile;
 *        grade -> score+progress; announcement -> остаётся в ленте).
 */
import { type Ctx, type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getItem, listItems } from "../../db/scrapedItems.js";
import { withTx } from "../../db/pool.js";
import { ImportService, type ScrapeDecision } from "../../services/monitoring/import.js";
import { AssignmentService } from "../../services/assignments.js";
import { getActiveAgentByUserId } from "../../db/agents.js";

const STATUSES = ["new", "imported", "ignored", "failed"] as const;

const service = new ImportService({ assignments: new AssignmentService() });

function param(ctx: Ctx, name: string): string {
  const v = ctx.params[name];
  if (typeof v !== "string" || v.length === 0) throw ApiError.notFound(`${name} not found`);
  return v;
}

export function registerScrapedRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/scraped",
    async (ctx) => {
      const status = ctx.query.get("status") ?? "new";
      if (!(STATUSES as readonly string[]).includes(status)) {
        throw ApiError.validation(`status: one of ${STATUSES.join(", ")}`);
      }
      const items = await withTx(async (client) => listItems(client, ctx.userId, status as (typeof STATUSES)[number]));
      sendJson(ctx.res, 200, items);
    },
    [auth],
  );

  router.add(
    "POST",
    "/v1/scraped/:id",
    async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      const decision = b.decision;
      if (decision !== "import" && decision !== "ignore") {
        throw ApiError.validation("decision: 'import' | 'ignore'");
      }
      // аудит с agent-контекстом, если агент есть (вне цикла run_id = null)
      const agent = await getActiveAgentByUserId(ctx.userId);
      const result = await service.confirm(
        ctx.userId,
        param(ctx, "id"),
        decision as ScrapeDecision,
        agent?.id,
        null,
      );
      sendJson(ctx.res, 200, result);
    },
    [auth],
  );
}
