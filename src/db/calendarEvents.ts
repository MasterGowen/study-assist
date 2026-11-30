/**
 * src/db/calendarEvents.ts — репозиторий calendar_events (F1-3).
 *
 * Материализация расписания (§3.3.1 п.4): upsert по UNIQUE (slot_id,
 * starts_at) с полным детерминированным контентом — повторный прогон
 * ничего не меняет (идемпотентность, критерий F1-3). «Отменённая пара» —
 * строка со status='canceled', а не отсутствие строки (ADR-002).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export type EventStatus = "planned" | "canceled" | "moved";

/** Материализуемый экземпляр из генератора Reconciler. */
export interface MaterializedInstance {
  starts_at: Date;
  ends_at: Date | null;
  status: EventStatus;
}

export interface UpsertSlotInstancesInput {
  slotId: string;
  userId: string;
  courseId: string;
  courseName: string;
  slotKind: string;
  location: string | null;
  instances: MaterializedInstance[];
}

/**
 * §3.3.1 п.4: INSERT ... ON CONFLICT (slot_id, starts_at) DO UPDATE по
 * полному контенту. Детерминированность: повторный прогон не меняет строк
 * (created_at и прочие неподписываемые колонки не трогаются).
 */
export async function upsertSlotInstances(client: PoolClient, input: UpsertSlotInstancesInput): Promise<number> {
  let n = 0;
  for (const inst of input.instances) {
    const title = `${input.courseName} (${input.slotKind})`;
    const res = await client.query(
      `INSERT INTO calendar_events
         (user_id, course_id, kind, origin, title, starts_at, ends_at, location, slot_id, status)
       VALUES ($1, $2, 'class', 'agent', $3, $4, $5, $6, $7, $8)
       ON CONFLICT (slot_id, starts_at) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           course_id = EXCLUDED.course_id,
           title = EXCLUDED.title,
           ends_at = EXCLUDED.ends_at,
           location = EXCLUDED.location,
           status = EXCLUDED.status`,
      [input.userId, input.courseId, title, inst.starts_at, inst.ends_at, input.location, input.slotId, inst.status],
    );
    n += res.rowCount ?? 0;
  }
  return n;
}

/**
 * §3.3.1 п.5: удаление нематериализованных экземпляров слота — сужение
 * окна (valid_to), удаление исключений. пустой keep = удалить все.
 */
export async function deleteUnplannedSlotInstances(client: PoolClient, slotId: string, keep: Date[]): Promise<number> {
  if (keep.length === 0) {
    const res = await client.query("DELETE FROM calendar_events WHERE slot_id = $1 AND kind = 'class'", [slotId]);
    return res.rowCount ?? 0;
  }
  const placeholders = keep.map((_, i) => `$${i + 2}`).join(", ");
  const res = await client.query(
    `DELETE FROM calendar_events WHERE slot_id = $1 AND kind = 'class' AND starts_at NOT IN (${placeholders})`,
    [slotId, ...keep],
  );
  return res.rowCount ?? 0;
}

export interface CalendarEventRow {
  id: string;
  user_id: string;
  course_id: string | null;
  assignment_id: string | null;
  kind: string;
  origin: string;
  title: string;
  starts_at: Date;
  ends_at: Date | null;
  all_day: boolean;
  location: string | null;
  notes: string | null;
  external_uid: string | null;
  slot_id: string | null;
  status: string;
}

/** События пользователя в [from, to) (включая материализованные занятия). */
export async function getEventsInRange(
  client: PoolClient | undefined,
  userId: string,
  from: Date,
  to: Date,
): Promise<CalendarEventRow[]> {
  const q = client ?? getPool();
  const res = await q.query<CalendarEventRow>(
    "SELECT * FROM calendar_events WHERE user_id = $1 AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at ASC",
    [userId, from, to],
  );
  return res.rows;
}

export interface ManualEventInput {
  kind: string;
  title: string;
  starts_at: Date;
  ends_at?: Date | null;
  location?: string | null;
  notes?: string | null;
}

/** Ручное событие (POST /v1/calendar): origin='manual', status='planned'. */
export async function createManualEvent(userId: string, input: ManualEventInput): Promise<CalendarEventRow> {
  const res = await getPool().query<CalendarEventRow>(
    `INSERT INTO calendar_events (user_id, kind, origin, title, starts_at, ends_at, location, notes, status)
     VALUES ($1, $2, 'manual', $3, $4, $5, $6, $7, 'planned')
     RETURNING *`,
    [
      userId,
      input.kind,
      input.title,
      input.starts_at,
      input.ends_at ?? null,
      input.location ?? null,
      input.notes ?? null,
    ],
  );
  return res.rows[0]!;
}
