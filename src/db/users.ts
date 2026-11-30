/**
 * src/db/users.ts — репозиторий users.
 * Инвариант: пользовательских данных в инстансе один (bootstrap, §6);
 * все запросы всё равно несут user_id (конвенция ADR-008, RLS-ready).
 *
 * telegram_user_id (bigint) pg отдаёт строкой — маппим в number
 * (chat_id Telegram помещается в Number: < 2^53).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface UserRow {
  id: string;
  telegram_user_id: number | null;
  email: string | null;
  display_name: string;
  timezone: string;
  locale: string;
  created_at: Date;
  updated_at: Date;
}

function mapUser(r: Record<string, unknown>): UserRow {
  return {
    ...r,
    telegram_user_id: r.telegram_user_id == null ? null : Number(r.telegram_user_id),
  } as UserRow;
}

export async function countUsers(): Promise<number> {
  const res = await getPool().query<{ n: number }>("SELECT count(*)::int AS n FROM users");
  return res.rows[0]?.n ?? 0;
}

/** Bootstrap-пользователь = первый по времени создания (персональный инстанс). */
export async function getFirstUser(): Promise<UserRow | null> {
  const res = await getPool().query("SELECT * FROM users ORDER BY created_at ASC, id ASC LIMIT 1");
  const row = res.rows[0];
  return row ? mapUser(row) : null;
}

export async function getUserById(id: string): Promise<UserRow | null> {
  const res = await getPool().query("SELECT * FROM users WHERE id = $1", [id]);
  const row = res.rows[0];
  return row ? mapUser(row) : null;
}

export async function getUserByTelegramUserId(chatId: number): Promise<UserRow | null> {
  const res = await getPool().query("SELECT * FROM users WHERE telegram_user_id = $1", [chatId]);
  const row = res.rows[0];
  return row ? mapUser(row) : null;
}

/** TZ пользователя (users.timezone) для календарных расчётов (ADR-001 п.8). */
export async function getUserTimezone(client: PoolClient | undefined, userId: string): Promise<string> {
  const res = await (client ?? getPool()).query<{ timezone: string }>("SELECT timezone FROM users WHERE id = $1", [userId]);
  return res.rows[0]?.timezone ?? "UTC";
}

export async function setTelegramUserId(userId: string, chatId: number | null): Promise<void> {
  await getPool().query("UPDATE users SET telegram_user_id = $2 WHERE id = $1", [userId, chatId]);
}
