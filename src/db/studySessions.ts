/**
 * src/db/studySessions.ts — репозиторий study_sessions (F1-4).
 *
 * Фактические сессии учёбы — plan-vs-fact (ADR-015, требование №5):
 * строка пишется при markItem(done) (минуты = planned_minutes блока)
 * и вручную через POST /v1/study-sessions. focus_score в v1 нет
 * (ADR-001 п.6).
 */
import { getPool } from "./pool.js";

export interface StudySessionRow {
  id: string;
  user_id: string;
  course_id: string | null;
  assignment_id: string | null;
  started_at: Date;
  ended_at: Date | null;
  minutes: number | null;
  notes: string | null;
}

export interface InsertSessionInput {
  user_id: string;
  course_id?: string | null;
  assignment_id?: string | null;
  started_at: Date;
  ended_at?: Date | null;
  minutes?: number | null;
  notes?: string | null;
}

export async function insertSession(input: InsertSessionInput): Promise<StudySessionRow> {
  const res = await getPool().query<StudySessionRow>(
    `INSERT INTO study_sessions (user_id, course_id, assignment_id, started_at, ended_at, minutes, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      input.user_id,
      input.course_id ?? null,
      input.assignment_id ?? null,
      input.started_at,
      input.ended_at ?? null,
      input.minutes ?? null,
      input.notes ?? null,
    ],
  );
  return res.rows[0]!;
}

export async function listSessions(userId: string, limit = 100): Promise<StudySessionRow[]> {
  const res = await getPool().query<StudySessionRow>(
    "SELECT * FROM study_sessions WHERE user_id = $1 ORDER BY started_at DESC LIMIT $2",
    [userId, limit],
  );
  return res.rows;
}
