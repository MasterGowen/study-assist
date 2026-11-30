/**
 * src/db/schedule.ts — репозиторий schedule_slots/schedule_exceptions (F1-3).
 *
 * Владельцем слота является курс: schedule_slots.course_id -> courses.user_id
 * (в запросах с проверкой собственности — join на courses, ADR-008).
 *
 * Примечание: DATE-колонки (valid_from, valid_to, on_date) возвращаются
 * строками «YYYY-MM-DD» (types.setTypeParser(1082) в pool.ts); time —
 * «HH:MM:SS»; timestamptz (new_start/new_end) — Date.
 */
import type { Pool, PoolClient } from "pg";
import { getPool } from "./pool.js";

export type ExceptionKind = "cancelled" | "moved" | "extra";

export interface ScheduleSlotRow {
  id: string;
  course_id: string;
  weekday: number; // 1=Пн..7=Вс
  start_time: string; // «HH:MM:SS»
  end_time: string;
  location: string | null;
  kind: string; // lecture/seminar/lab
  valid_from: string; // «YYYY-MM-DD»
  valid_to: string | null;
  user_id: string; // владелец (через courses)
  course_name: string;
}

export interface ScheduleExceptionRow {
  id: string;
  schedule_slot_id: string;
  on_date: string; // «YYYY-MM-DD»
  exception_kind: ExceptionKind;
  new_start: Date | null;
  new_end: Date | null;
  note: string | null;
}

const SLOT_SELECT = `
  SELECT s.id, s.course_id, s.weekday, s.start_time, s.end_time, s.location,
         s.kind, s.valid_from, s.valid_to, c.user_id, c.name AS course_name
  FROM schedule_slots s JOIN courses c ON c.id = s.course_id`;

function q(client: PoolClient | undefined): Pool | PoolClient {
  return client ?? getPool();
}

export async function getSlot(client: PoolClient | undefined, id: string): Promise<ScheduleSlotRow | null> {
  const res = await q(client).query<ScheduleSlotRow>(`${SLOT_SELECT} WHERE s.id = $1`, [id]);
  return res.rows[0] ?? null;
}

/** Слот с проверкой владения (иначе null -> 404). */
export async function getOwnedSlot(
  client: PoolClient | undefined,
  id: string,
  userId: string,
): Promise<ScheduleSlotRow | null> {
  const res = await q(client).query<ScheduleSlotRow>(`${SLOT_SELECT} WHERE s.id = $1 AND c.user_id = $2`, [id, userId]);
  return res.rows[0] ?? null;
}

export async function listAllSlots(client: PoolClient | undefined): Promise<ScheduleSlotRow[]> {
  const res = await q(client).query<ScheduleSlotRow>(`${SLOT_SELECT} ORDER BY s.id`);
  return res.rows;
}

/** Слоты пользователя (через владение курсом), по weekday/времени. */
export async function listSlotsForUser(client: PoolClient | undefined, userId: string): Promise<ScheduleSlotRow[]> {
  const res = await q(client).query<ScheduleSlotRow>(
    `${SLOT_SELECT} WHERE c.user_id = $1 ORDER BY s.weekday ASC, s.start_time ASC`,
    [userId],
  );
  return res.rows;
}

export interface CreateSlotInput {
  course_id: string;
  weekday: number;
  start_time: string;
  end_time: string;
  location?: string | null;
  kind?: string;
  valid_from: string;
  valid_to?: string | null;
}

export async function createSlot(client: PoolClient, input: CreateSlotInput): Promise<ScheduleSlotRow> {
  const res = await client.query<ScheduleSlotRow>(
    `INSERT INTO schedule_slots (course_id, weekday, start_time, end_time, location, kind, valid_from, valid_to)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      input.course_id,
      input.weekday,
      input.start_time,
      input.end_time,
      input.location ?? null,
      input.kind ?? "lecture",
      input.valid_from,
      input.valid_to ?? null,
    ],
  );
  const slot = await getSlot(client, res.rows[0]!.id);
  if (!slot) throw new Error("schedule: slot vanished after insert");
  return slot;
}

export interface UpdateSlotInput {
  weekday?: number;
  start_time?: string;
  end_time?: string;
  location?: string | null;
  kind?: string;
  valid_from?: string;
  valid_to?: string | null;
}

export async function updateSlot(client: PoolClient, id: string, patch: UpdateSlotInput): Promise<ScheduleSlotRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, v: unknown) => {
    values.push(v);
    sets.push(`${col} = $${values.length}`);
  };
  if (patch.weekday !== undefined) add("weekday", patch.weekday);
  if (patch.start_time !== undefined) add("start_time", patch.start_time);
  if (patch.end_time !== undefined) add("end_time", patch.end_time);
  if (patch.location !== undefined) add("location", patch.location);
  if (patch.kind !== undefined) add("kind", patch.kind);
  if (patch.valid_from !== undefined) add("valid_from", patch.valid_from);
  if (patch.valid_to !== undefined) add("valid_to", patch.valid_to);
  if (sets.length === 0) return getSlot(client, id);
  values.push(id);
  await client.query(`UPDATE schedule_slots SET ${sets.join(", ")} WHERE id = $${values.length}`, values);
  return getSlot(client, id);
}

export async function deleteSlot(client: PoolClient, id: string): Promise<boolean> {
  const res = await client.query("DELETE FROM schedule_slots WHERE id = $1", [id]);
  return (res.rowCount ?? 0) > 0;
}

// ---------------- exceptions ----------------

export async function getExceptionById(client: PoolClient | undefined, id: string): Promise<ScheduleExceptionRow | null> {
  const res = await q(client).query<ScheduleExceptionRow>("SELECT * FROM schedule_exceptions WHERE id = $1", [id]);
  return res.rows[0] ?? null;
}

/** Исключение с проверкой владения через slot->course->user. */
export async function getOwnedException(
  client: PoolClient | undefined,
  id: string,
  userId: string,
): Promise<ScheduleExceptionRow | null> {
  const res = await q(client).query<ScheduleExceptionRow>(
    `SELECT e.*
     FROM schedule_exceptions e
     JOIN schedule_slots s ON s.id = e.schedule_slot_id
     JOIN courses c ON c.id = s.course_id
     WHERE e.id = $1 AND c.user_id = $2`,
    [id, userId],
  );
  return res.rows[0] ?? null;
}

export async function listExceptionsForSlot(client: PoolClient, slotId: string): Promise<ScheduleExceptionRow[]> {
  const res = await client.query<ScheduleExceptionRow>(
    "SELECT * FROM schedule_exceptions WHERE schedule_slot_id = $1 ORDER BY on_date ASC",
    [slotId],
  );
  return res.rows;
}

/**
 * Исключения пользователя (владение через slot->course), по дате —
 * F3-2: UI календаря (редактирование exceptions). Аддитивное расширение
 * §5 (GET /v1/schedule/exceptions).
 */
export interface UserExceptionRow extends ScheduleExceptionRow {
  course_name: string;
  slot_weekday: number;
  slot_start_time: string;
}

export async function listExceptionsForUser(
  client: PoolClient | undefined,
  userId: string,
): Promise<UserExceptionRow[]> {
  const res = await q(client).query<UserExceptionRow>(
    `SELECT e.id, e.schedule_slot_id, e.on_date, e.exception_kind, e.new_start, e.new_end, e.note,
            c.name AS course_name, s.weekday AS slot_weekday, s.start_time AS slot_start_time
     FROM schedule_exceptions e
     JOIN schedule_slots s ON s.id = e.schedule_slot_id
     JOIN courses c ON c.id = s.course_id
     WHERE c.user_id = $1
     ORDER BY e.on_date DESC, c.name ASC`,
    [userId],
  );
  return res.rows;
}

export interface CreateExceptionInput {
  schedule_slot_id: string;
  on_date: string;
  exception_kind: ExceptionKind;
  new_start?: Date | null;
  new_end?: Date | null;
  note?: string | null;
}

export async function createException(client: PoolClient, input: CreateExceptionInput): Promise<ScheduleExceptionRow> {
  const res = await client.query<ScheduleExceptionRow>(
    `INSERT INTO schedule_exceptions (schedule_slot_id, on_date, exception_kind, new_start, new_end, note)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [input.schedule_slot_id, input.on_date, input.exception_kind, input.new_start ?? null, input.new_end ?? null, input.note ?? null],
  );
  return res.rows[0]!;
}

export interface UpdateExceptionInput {
  schedule_slot_id?: string;
  on_date?: string;
  exception_kind?: ExceptionKind;
  new_start?: Date | null;
  new_end?: Date | null;
  note?: string | null;
}

export async function updateException(
  client: PoolClient,
  id: string,
  patch: UpdateExceptionInput,
): Promise<ScheduleExceptionRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, v: unknown) => {
    values.push(v);
    sets.push(`${col} = $${values.length}`);
  };
  if (patch.schedule_slot_id !== undefined) add("schedule_slot_id", patch.schedule_slot_id);
  if (patch.on_date !== undefined) add("on_date", patch.on_date);
  if (patch.exception_kind !== undefined) add("exception_kind", patch.exception_kind);
  if (patch.new_start !== undefined) add("new_start", patch.new_start);
  if (patch.new_end !== undefined) add("new_end", patch.new_end);
  if (patch.note !== undefined) add("note", patch.note);
  if (sets.length === 0) return getExceptionById(client, id);
  values.push(id);
  await client.query(`UPDATE schedule_exceptions SET ${sets.join(", ")} WHERE id = $${values.length}`, values);
  return getExceptionById(client, id);
}

/** Удаляет исключение; возвращает slot_id (для reconcile), если строка была. */
export async function deleteException(client: PoolClient, id: string): Promise<string | null> {
  const res = await client.query<{ schedule_slot_id: string }>("DELETE FROM schedule_exceptions WHERE id = $1 RETURNING schedule_slot_id", [
    id,
  ]);
  return res.rows[0]?.schedule_slot_id ?? null;
}
