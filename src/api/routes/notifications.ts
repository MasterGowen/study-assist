/**
 * src/api/routes/notifications.ts — лента уведомлений §5 (F2-3):
 *   GET /v1/notifications?status=&limit=  — последние записи (feed webchat;
 *   строка outbox-очереди = строка фид: status pending/sending/sent/failed).
 */
import { type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getPool } from "../../db/pool.js";

const STATUSES = ["pending", "sending", "sent", "failed"] as const;

export function registerNotificationRoutes(router: Router, auth: Middleware): void {
  router.add(
    "GET",
    "/v1/notifications",
    async (ctx) => {
      const status = ctx.query.get("status");
      if (status && !(STATUSES as readonly string[]).includes(status)) {
        throw ApiError.validation(`status: one of ${STATUSES.join(", ")}`);
      }
      const limitRaw = Number(ctx.query.get("limit") ?? "50");
      if (!Number.isInteger(limitRaw) || limitRaw < 1) throw ApiError.validation("limit: positive integer");
      const limit = Math.min(limitRaw, 200);
      const res = await getPool().query(
        `SELECT id, user_id, reminder_id, channel, status, payload, error, sent_at
         FROM notifications
         WHERE user_id = $1 ${status ? "AND status = $3" : ""}
         ORDER BY id DESC LIMIT $2`,
        status ? [ctx.userId, limit, status] : [ctx.userId, limit],
      );
      sendJson(ctx.res, 200, res.rows);
    },
    [auth],
  );
}
