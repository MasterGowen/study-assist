/**
 * src/db/notifications.ts — read-методы журнала уведомлений (outbox, ADR-011).
 *
 * Запись/обновление строк — только через Outbox
 * (src/services/delivery/outbox.ts): единственный путь доставки (принцип 13).
 * Здесь — чтение для контроля доставленности (F2-4: дайджест, напоминания)
 * и для API-ленты (F2-3).
 *
 * id — bigserial: pg отдаёт как string (см. notes F0-2).
 */
import { getPool } from "./pool.js";

export interface NotificationRow {
  id: string; // bigserial -> string
  user_id: string;
  reminder_id: string | null;
  channel: "telegram" | "webchat";
  sent_at: Date;
  status: string; // pending/sending/sent/failed (жизненный цикл F2-3)
  payload: Record<string, unknown>;
  error: string | null;
}

const SELECT = "SELECT id, user_id, reminder_id, channel, sent_at, status, payload, error FROM notifications";

function toRow(r: Record<string, unknown>): NotificationRow {
  return {
    id: String(r.id),
    user_id: r.user_id as string,
    reminder_id: (r.reminder_id as string | null) ?? null,
    channel: r.channel as "telegram" | "webchat",
    sent_at: r.sent_at as Date,
    status: r.status as string,
    payload: (r.payload as Record<string, unknown>) ?? {},
    error: (r.error as string | null) ?? null,
  };
}

export async function getNotification(id: number | string): Promise<NotificationRow | null> {
  const res = await getPool().query(`${SELECT} WHERE id = $1`, [id]);
  return res.rows[0] ? toRow(res.rows[0]) : null;
}

/** Последняя строка журнала по reminder (reminders-диспетчер, §3.3.5). */
export async function latestNotificationByReminder(reminderId: string): Promise<NotificationRow | null> {
  const res = await getPool().query(`${SELECT} WHERE reminder_id = $1 ORDER BY id DESC LIMIT 1`, [reminderId]);
  return res.rows[0] ? toRow(res.rows[0]) : null;
}

/** Число failed-строк по reminder (попытка = строка, §3.3.5 п.5). */
export async function countFailedByReminder(reminderId: string): Promise<number> {
  const res = await getPool().query(
    "SELECT count(*)::int AS n FROM notifications WHERE reminder_id = $1 AND status = 'failed'",
    [reminderId],
  );
  return (res.rows[0] as { n: number }).n;
}

export interface DigestNotificationStats {
  sent: number;
  failed: number;
  pending: number; // pending + sending (в полёте)
}

/** Статусы строк дайджеста (payload.digest_id; §3.3.4 п.4). */
export async function digestNotificationStats(digestId: string): Promise<DigestNotificationStats> {
  const res = await getPool().query(
    `SELECT count(*) FILTER (WHERE status = 'sent')::int AS sent,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status IN ('pending','sending'))::int AS pending
     FROM notifications WHERE payload->>'digest_id' = $1`,
    [digestId],
  );
  const r = res.rows[0] as { sent: number; failed: number; pending: number };
  return { sent: r.sent, failed: r.failed, pending: r.pending };
}

/** Последняя failed-строка дайджеста (backoff повторной отправки). */
export async function lastFailedNotificationForDigest(digestId: string): Promise<NotificationRow | null> {
  const res = await getPool().query(
    `${SELECT} WHERE payload->>'digest_id' = $1 AND status = 'failed' ORDER BY id DESC LIMIT 1`,
    [digestId],
  );
  return res.rows[0] ? toRow(res.rows[0]) : null;
}

/** Алерт «дайджест не доставлен к DIGEST_ALERT_TIME» уже был сегодня? (анти-спам). */
export async function hasDigestAlert(agentId: string, digestDate: string): Promise<boolean> {
  const res = await getPool().query(
    "SELECT 1 FROM agent_actions WHERE agent_id = $1 AND action = 'digest_alert' AND payload->>'digest_date' = $2 LIMIT 1",
    [agentId, digestDate],
  );
  return res.rows.length > 0;
}
