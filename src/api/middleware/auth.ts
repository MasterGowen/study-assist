/**
 * src/api/middleware/auth.ts — Bearer PERSONAL_TOKEN -> bootstrap-пользователь.
 *
 * Tech spec §5 (решение §10-4): персональный инстанс (ADR-016) — один токен
 * из ENV, один (bootstrap) пользователь. Сравнение — timing-safe (core/auth).
 * Публичные роуты (health, POST /v1/auth/token) middleware не получают.
 */
import { ApiError, type Ctx, type Middleware } from "../http.js";
import { parseBearer, safeTokenEquals } from "../../core/auth.js";
import { getFirstUser } from "../../db/users.js";

export interface AuthDeps {
  personalToken: string;
}

export function makeAuthMiddleware(deps: AuthDeps): Middleware {
  return async (ctx: Ctx) => {
    const token = parseBearer(ctx.req.headers.authorization);
    if (!token || !safeTokenEquals(token, deps.personalToken)) {
      throw ApiError.unauthorized("invalid or missing Bearer token");
    }
    const user = await getFirstUser();
    if (!user) {
      // Токен верный, но bootstrap не прошёл (БД без users) — состояние старта
      throw ApiError.unauthorized("bootstrap user missing (run bootstrap)");
    }
    ctx.user = user;
    ctx.userId = user.id;
  };
}
