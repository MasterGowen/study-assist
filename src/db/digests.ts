/**
 * src/db/digests.ts — репозиторий daily_digests (§2.1 п.2, tech spec §3.3.4).
 *
 * Идемпотентность — на уровне DDL: UNIQUE (user_id, digest_date) +
 * INSERT ... ON CONFLICT DO NOTHING — повторная генерация дайджеста за
 * тот же день невозможна (критерий F2-4 №1).
 */
import { getPool } from "./pool.js";

export interface DailyDigestRow {
  id: string;
  user_id: string;
  digest_date: string; // «YYYY-MM-DD» (DATE -> string, typeParser pool.ts)
  payload: Record<string, unknown>;
  status: "pending" | "sent" | "failed";
  sent_at: Date | null;
  created_at: Date;
}

function toRow(r: Record<string, unknown>): DailyDigestRow {
  return {
    id: r.id as string,
    user_id: r.user_id as string,
    digest_date: r.digest_date as string,
    payload: (r.payload as Record<string, unknown>) ?? {},
    status: r.status as DailyDigestRow["status"],
    sent_at: (r.sent_at as Date | null) ?? null,
    created_at: r.created_at as Date,
  };
}

const SELECT = "SELECT * FROM daily_digests";

export async function getDailyDigest(userId: string, digestDate: string): Promise<DailyDigestRow | null> {
  const res = await getPool().query(`${SELECT} WHERE user_id = $1 AND digest_date = $2::date`, [userId, digestDate]);
  return res.rows[0] ? toRow(res.rows[0]) : null;
}

/**
 * Идемпотентная вставка (ON CONFLICT (user_id, digest_date) DO NOTHING).
 * null — строка уже существовала (повторный срабатывание таймера, критерий №1).
 */
export async function insertDailyDigest(
  userId: string,
  digestDate: string,
  payload: object,
): Promise<DailyDigestRow | null> {
  const res = await getPool().query(
    `INSERT INTO daily_digests (user_id, digest_date, payload, status)
     VALUES ($1, $2::date, $3::jsonb, 'pending')
     ON CONFLICT (user_id, digest_date) DO NOTHING
     RETURNING *`,
    [userId, digestDate, JSON.stringify(payload)],
  );
  return res.rows[0] ? toRow(res.rows[0]) : null;
}

export async function markDigestSent(id: string): Promise<void> {
  await getPool().query(
    "UPDATE daily_digests SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1",
    [id],
  );
}

/** Текст ошибки — в строках notifications (error); в дайджесте фиксируем только статус. */
export async function markDigestFailed(id: string): Promise<void> {
  await getPool().query(
    "UPDATE daily_digests SET status = 'failed', updated_at = now() WHERE id = $1",
    [id],
  );
}
