/**
 * src/db/reminders.ts — репозиторий reminders (tech spec §3.3.5, §2.1).
 *
 * reminders = очередь срабатываний (remind_at); фактические отправки —
 * строки notifications (outbox, ADR-011) с reminder_id. Поле attempts в
 * DDL нет: номер неудачной попытки = число failed-строк notifications по
 * reminder_id (см. countFailedByReminder).
 */
import { getPool } from "./pool.js";

export interface ReminderRow {
  id: string;
  user_id: string;
  entity_type: string; // 'assignment' | 'calendar_event' | 'review_item'
  entity_id: string | null;
  remind_at: Date;
  offset_before: string | null; // interval -> text (pg)
  channel: "telegram" | "webchat";
  message: string | null;
  rrule: string | null; // 'FREQ=DAILY' | 'FREQ=WEEKLY' (+ ';INTERVAL=n')
  status: "pending" | "sent" | "failed" | "cancelled";
  created_at: Date;
}

function toRow(r: Record<string, unknown>): ReminderRow {
  return {
    id: r.id as string,
    user_id: r.user_id as string,
    entity_type: r.entity_type as string,
    entity_id: (r.entity_id as string | null) ?? null,
    remind_at: r.remind_at as Date,
    offset_before: (r.offset_before as string | null) ?? null,
    channel: r.channel as "telegram" | "webchat",
    message: (r.message as string | null) ?? null,
    rrule: (r.rrule as string | null) ?? null,
    status: r.status as ReminderRow["status"],
    created_at: r.created_at as Date,
  };
}

const SELECT = "SELECT * FROM reminders";

export async function createReminderRow(input: {
  user_id: string;
  entity_type: string;
  entity_id: string | null;
  remind_at: Date;
  offset_before: string | null;
  channel: "telegram" | "webchat";
  message: string | null;
  rrule?: string | null;
}): Promise<ReminderRow> {
  const res = await getPool().query<Record<string, unknown>>(
    `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, offset_before, channel, message, rrule)
     VALUES ($1, $2, $3, $4, $5::interval, $6, $7, $8)
     RETURNING *`,
    [
      input.user_id,
      input.entity_type,
      input.entity_id,
      input.remind_at,
      input.offset_before,
      input.channel,
      input.message,
      input.rrule ?? null,
    ],
  );
  return toRow(res.rows[0]!);
}

/** Просроченные pending (reminders_pending_idx): remind_at <= now. */
export async function listDueReminders(userId: string, now: Date): Promise<ReminderRow[]> {
  const res = await getPool().query(
    `${SELECT} WHERE user_id = $1 AND status = 'pending' AND remind_at <= $2 ORDER BY remind_at ASC`,
    [userId, now],
  );
  return res.rows.map(toRow);
}

export async function setRemindAt(id: string, newAt: Date): Promise<void> {
  await getPool().query("UPDATE reminders SET remind_at = $2 WHERE id = $1", [id, newAt]);
}

export async function markReminderSent(id: string): Promise<void> {
  await getPool().query("UPDATE reminders SET status = 'sent' WHERE id = $1", [id]);
}

export async function markReminderFailed(id: string): Promise<void> {
  await getPool().query("UPDATE reminders SET status = 'failed' WHERE id = $1", [id]);
}

/** Есть ли напоминание по сущности (дедуп авто-создания). */
export async function reminderExists(entityType: string, entityId: string): Promise<boolean> {
  const res = await getPool().query(
    "SELECT 1 FROM reminders WHERE entity_type = $1 AND entity_id = $2 LIMIT 1",
    [entityType, entityId],
  );
  return res.rows.length > 0;
}

export async function getReminder(id: string): Promise<ReminderRow | null> {
  const res = await getPool().query(`${SELECT} WHERE id = $1`, [id]);
  return res.rows[0] ? toRow(res.rows[0]) : null;
}
