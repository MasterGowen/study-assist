/**
 * src/db/courses.ts — минимальные операции с курсами (F2-2).
 *
 * Контур мониторинга получает курс из извлечённого course_hint (имя
 * дисциплины): совпадение по имени (case-insensitive) или создание
 * нового курса. Полный CRUD курсов — вне v1 (UI-задачи).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface CourseRow {
  id: string;
  user_id: string;
  name: string;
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
