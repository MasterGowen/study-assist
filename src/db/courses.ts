/**
 * src/db/courses.ts — операции с курсами.
 *
 * ensureCourse/findCourseByName — контур мониторинга (F2-2: course_hint).
 * list/create/update/delete — CRUD §5 (F3-2: UI календаря/заданий).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface CourseRow {
  id: string;
  user_id: string;
  name: string;
}

export interface CourseFullRow {
  id: string;
  user_id: string;
  semester_id: string | null;
  name: string;
  code: string | null;
  teacher: string | null;
  credits: string | null; // numeric -> string (pg JS)
  color: string | null;
  is_archived: boolean;
  created_at: Date;
  updated_at: Date;
}

/** Курс пользователя по имени (case-insensitive, точное совпадение). */
export async function findCourseByName(
  client: PoolClient | undefined,
  userId: string,
  name: string,
): Promise<CourseRow | null> {
  const q = client ?? getPool();
  const res = await q.query<CourseRow>(
    "SELECT id, user_id, name FROM courses WHERE user_id = $1 AND lower(name) = lower($2) LIMIT 1",
    [userId, name],
  );
  return res.rows[0] ?? null;
}

/** Курс по имени; если нет — создаёт (импортированные события/оценки). */
export async function ensureCourse(
  client: PoolClient,
  userId: string,
  name: string,
): Promise<CourseRow> {
  const existing = await findCourseByName(client, userId, name);
  if (existing) return existing;
  const res = await client.query<CourseRow>(
    "INSERT INTO courses (user_id, name) VALUES ($1, $2) RETURNING id, user_id, name",
    [userId, name],
  );
  return res.rows[0]!;
}

// ---------------- CRUD §5 (F3-2) ----------------

export async function listCourses(userId: string): Promise<CourseFullRow[]> {
  const res = await getPool().query<CourseFullRow>(
    "SELECT * FROM courses WHERE user_id = $1 ORDER BY name COLLATE \"C\"",
    [userId],
  );
  return res.rows;
}

export async function getCourseById(userId: string, id: string): Promise<CourseFullRow | null> {
  const res = await getPool().query<CourseFullRow>("SELECT * FROM courses WHERE user_id = $1 AND id = $2", [userId, id]);
  return res.rows[0] ?? null;
}

export interface CreateCourseInput {
  name: string;
  code?: string | null;
  teacher?: string | null;
  semester_id?: string | null;
  color?: string | null;
}

export async function createCourse(userId: string, input: CreateCourseInput): Promise<CourseFullRow> {
  const res = await getPool().query<CourseFullRow>(
    `INSERT INTO courses (user_id, name, code, teacher, semester_id, color)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [userId, input.name, input.code ?? null, input.teacher ?? null, input.semester_id ?? null, input.color ?? null],
  );
  return res.rows[0]!;
}

export interface UpdateCourseInput {
  name?: string;
  code?: string | null;
  teacher?: string | null;
  semester_id?: string | null;
  color?: string | null;
  is_archived?: boolean;
}

export async function updateCourse(userId: string, id: string, input: UpdateCourseInput): Promise<CourseFullRow | null> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (input.name !== undefined) {
    args.push(input.name);
    sets.push(`name = $${args.length}`);
  }
  if (input.code !== undefined) {
    args.push(input.code);
    sets.push(`code = $${args.length}`);
  }
  if (input.teacher !== undefined) {
    args.push(input.teacher);
    sets.push(`teacher = $${args.length}`);
  }
  if (input.semester_id !== undefined) {
    args.push(input.semester_id);
    sets.push(`semester_id = $${args.length}`);
  }
  if (input.color !== undefined) {
    args.push(input.color);
    sets.push(`color = $${args.length}`);
  }
  if (input.is_archived !== undefined) {
    args.push(input.is_archived);
    sets.push(`is_archived = $${args.length}`);
  }
  if (sets.length === 0) return getCourseById(userId, id);
  sets.push("updated_at = now()");
  args.push(userId, id);
  const res = await getPool().query<CourseFullRow>(
    `UPDATE courses SET ${sets.join(", ")} WHERE user_id = $${args.length - 1} AND id = $${args.length} RETURNING *`,
    args,
  );
  return res.rows[0] ?? null;
}

export async function deleteCourse(userId: string, id: string): Promise<boolean> {
  const res = await getPool().query("DELETE FROM courses WHERE user_id = $1 AND id = $2", [userId, id]);
  return (res.rowCount ?? 0) > 0;
}
