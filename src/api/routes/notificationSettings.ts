/**
 * src/api/routes/notificationSettings.ts — PATCH /v1/notification-settings (tech spec §5).
 *
 * {morning_digest_at?, quiet_hours?, default_channels?, digest_enabled?, telegram_user_id?}
 * + линковка users.telegram_user_id (ADR-011: бот = основной клиент).
 *
 * Валидация: morning_digest_at — 'HH:MM'; quiet_hours — int4range [a,b)
 * (целые часы, a может быть > b — переночные диапазоны); default_channels —
 * элементы enum reminder_channel (telegram/webchat, §2.1-10).
 */
import { type Router, type Middleware, ApiError, sendJson } from "../http.js";
import { getNotificationSettings, updateNotificationSettings } from "../../db/notificationSettings.js";
import { getUserById, setTelegramUserId } from "../../db/users.js";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CHANNELS = new Set(["telegram", "webchat"]);

function parseTime(v: unknown): string {
  if (typeof v !== "string" || !TIME_RE.test(v)) throw ApiError.validation("morning_digest_at: 'HH:MM' (24h)");
  return v;
}

function parseQuietHours(v: unknown): [number, number] | null {
  if (v === null) return null;
  let pair: unknown = v;
  if (typeof v === "string") {
    const m = v.match(/^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$/);
    if (!m) throw ApiError.validation("quiet_hours: [a,b) string or [a,b] array of integers");
    pair = [m[1], m[2]];
  }
  if (!Array.isArray(pair) || pair.length !== 2) throw ApiError.validation("quiet_hours: [a,b]");
  const [a, b] = pair as unknown[];
  if (!Number.isInteger(a as number) || !Number.isInteger(b as number) || (a as number) < 0 || (a as number) > 24 || (b as number) < 0 || (b as number) > 24) {
    throw ApiError.validation("quiet_hours: integers 0..24");
  }
  if (a === b) throw ApiError.validation("quiet_hours: a !== b (пустое окно = null)");
  return [a as number, b as number];
}

function parseChannels(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0) throw ApiError.validation("default_channels: non-empty array");
  for (const c of v) {
    if (typeof c !== "string" || !CHANNELS.has(c)) throw ApiError.validation(`default_channels: elements in {telegram, webchat}`);
  }
  return [...new Set(v as string[])];
}

function parseTelegramUserId(v: unknown): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw ApiError.validation("telegram_user_id: positive integer or null");
  }
  return v;
}

export function registerNotificationSettingsRoutes(router: Router, auth: Middleware): void {
  router.add("PATCH", "/v1/notification-settings", async (ctx) => {
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const patch: {
      morning_digest_at?: string;
      quiet_hours?: [number, number] | null;
      default_channels?: string[];
      digest_enabled?: boolean;
    } = {};
    if (body.morning_digest_at !== undefined) patch.morning_digest_at = parseTime(body.morning_digest_at);
    if (body.quiet_hours !== undefined) patch.quiet_hours = parseQuietHours(body.quiet_hours);
    if (body.default_channels !== undefined) patch.default_channels = parseChannels(body.default_channels);
    if (body.digest_enabled !== undefined) {
      if (typeof body.digest_enabled !== "boolean") throw ApiError.validation("digest_enabled: boolean");
      patch.digest_enabled = body.digest_enabled;
    }
    let telegramUserId: number | null | undefined;
    if (body.telegram_user_id !== undefined) telegramUserId = parseTelegramUserId(body.telegram_user_id);

    const existing = await getNotificationSettings(ctx.userId);
    if (!existing) throw ApiError.notFound("notification_settings not found (run bootstrap)");

    const updated = await updateNotificationSettings(ctx.userId, patch);
    if (!updated) throw ApiError.notFound("notification_settings not found");

    if (telegramUserId !== undefined) {
      await setTelegramUserId(ctx.userId, telegramUserId);
    }
    const fresh = await getUserById(ctx.userId);
    sendJson(ctx.res, 200, { ...updated, telegram_user_id: fresh?.telegram_user_id ?? null });
  }, [auth]);
}
