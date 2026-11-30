/**
 * src/db/assignments.ts — репозиторий assignments/subtasks/assignment_progress.
 * Все запросы несут user_id (конвенция ADR-008, RLS-ready).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export type AssignmentStatus = "todo" | "in_progress" | "submitted" | "done" | "graded" | "canceled";
export type AssignmentType =
  | "homework"
  | "lab"
  | "practice"
  | "essay"
  | "project"
  | "test"
  | "quiz"
  | "exam"
  | "credit"
  | "other";

export const ASSIGNMENT_STATUSES: readonly AssignmentStatus[] = [
  "todo",
  "in_progress",
  "submitted",
  "done",
  "graded",
  "canceled",
];

export const ASSIGNMENT_TYPES: readonly AssignmentType[] = [
  "homework",
  "lab",
  "practice",
  "essay",
  "project",
  "test",
  "quiz",
  "exam",
  "credit",
  "other",
];

export interface AssignmentRow {
  id: string;
  user_id: string;
  course_id: string | null;
  source_id: string | null;
  title: string;
  description: string | null;
  type: AssignmentType;
  status: AssignmentStatus;
  assigned_at: Date | null;
  due_at: Date | null;
  submitted_at: Date | null;
  max_score: number | null;
  score: number | null;
  weight: number | null;
  estimated_hours: number | null;
  external_id: string | null;
  url: string | null;
  priority: number;
  created_at: Date;
  updated_at: Date;
}

/** View-слой: overdue — вычисленный флаг (ADR-003), не колонка (принцип 2). */
export interface AssignmentViewRow extends AssignmentRow {
  overdue: boolean;
  subtask_count: number;
  done_subtasks: number;
}

export interface SubtaskRow {
  id: string;
  assignment_id: string;
  title: string;
  due_at: Date | null;
  is_done: boolean;
  position: number;
  created_at: Date;
}

export interface ProgressRow {
  id: number;
  assignment_id: string;
  changed_at: Date;
  from_status: AssignmentStatus | null;
  to_status: AssignmentStatus;
  score: number | null;
  note: string | null;
  actor: string;
}

/**
 * Сырая строка из PG: numeric(5,2)/numeric(6,2) колонки (estimated_hours,
 * max_score, score, weight) драйвер node-pg возвращает строками ("1.00").
 * Все прочтения нормализуются через mapAssignment — наружу только number.
 */
export type RawAssignmentRow = Omit<AssignmentRow, "estimated_hours" | "max_score" | "score" | "weight"> & {
  estimated_hours: string | null;
  max_score: string | null;
  score: string | null;
  weight: string | null;
};

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Драйверная нормализация: numeric -> number (API-контракт — число в JSON). */
export function mapAssignment(raw: RawAssignmentRow): AssignmentRow {
  return {
    ...raw,
    estimated_hours: numOrNull(raw.estimated_hours),
    max_score: numOrNull(raw.max_score),
    score: numOrNull(raw.score),
    weight: numOrNull(raw.weight),
  };
}

type RawProgressRow = Omit<ProgressRow, "score"> & { score: string | null };

/** Драйверная нормализация progress.score (numeric -> number). */
export function mapProgress(raw: RawProgressRow): ProgressRow {
  return { ...raw, score: numOrNull(raw.score) };
}

const LIST_SELECT = `
  SELECT a.*,
         (a.due_at < now() AND a.status IN ('todo','in_progress')) AS overdue,
         (SELECT count(*)::int FROM subtasks s WHERE s.assignment_id = a.id) AS subtask_count,
         (SELECT count(*)::int FROM subtasks s WHERE s.assignment_id = a.id AND s.is_done) AS done_subtasks
  FROM assignments a`;

export interface ListFilter {
  course_id?: string;
  status?: AssignmentStatus;
  /** false — исключить просроченные (todo/in_progress с due_at < now()); default — включить */
  include_overdue?: boolean;
  from?: string; // ISO: due_at >= from
  to?: string; // ISO: due_at <= to
}

export async function listAssignments(userId: string, filter: ListFilter = {}): Promise<AssignmentViewRow[]> {
  const where: string[] = ["a.user_id = $1"];
  const values: unknown[] = [userId];
  const add = (clause: string, v: unknown) => {
    values.push(v);
    where.push(clause.replace("?", `$${values.length}`));
  };
  if (filter.course_id) add("a.course_id = ?", filter.course_id);
  if (filter.status) add("a.status = ?", filter.status);
  if (filter.include_overdue === false)
    where.push("NOT (a.due_at < now() AND a.status IN ('todo','in_progress'))");
  if (filter.from) add("a.due_at >= ?", filter.from);
  if (filter.to) add("a.due_at <= ?", filter.to);
  const res = await getPool().query<
    RawAssignmentRow & { overdue: boolean; subtask_count: number; done_subtasks: number }
  >(
    `${LIST_SELECT} WHERE ${where.join(" AND ")}
     ORDER BY a.due_at ASC NULLS LAST, a.priority ASC, a.created_at DESC`,
    values,
  );
  return res.rows.map((r) => ({
    ...mapAssignment(r),
    overdue: r.overdue,
    subtask_count: r.subtask_count,
    done_subtasks: r.done_subtasks,
  }));
}

export async function getAssignmentById(
  userId: string,
  id: string,
  client?: PoolClient,
): Promise<AssignmentRow | null> {
  const q = client ?? getPool();
  const res = await q.query<RawAssignmentRow>("SELECT * FROM assignments WHERE id = $1 AND user_id = $2", [
    id,
    userId,
  ]);
  return res.rows[0] ? mapAssignment(res.rows[0]) : null;
}

export async function getSubtasks(assignmentId: string): Promise<SubtaskRow[]> {
  const res = await getPool().query<SubtaskRow>(
    "SELECT * FROM subtasks WHERE assignment_id = $1 ORDER BY position ASC, created_at ASC",
    [assignmentId],
  );
  return res.rows;
}

export async function createSubtask(
  client: PoolClient,
  assignmentId: string,
  input: { title: string; due_at?: string | null },
): Promise<SubtaskRow> {
  const pos = (
    await client.query<{ n: number }>("SELECT coalesce(max(position), 0) + 1 AS n FROM subtasks WHERE assignment_id = $1", [
      assignmentId,
    ])
  ).rows[0]?.n;
  const res = await client.query<SubtaskRow>(
    "INSERT INTO subtasks (assignment_id, title, due_at, position) VALUES ($1, $2, $3, $4) RETURNING *",
    [assignmentId, input.title, input.due_at ?? null, pos ?? 1],
  );
  return res.rows[0]!;
}

export async function updateSubtask(
  assignmentId: string,
  subtaskId: string,
  patch: { title?: string; due_at?: string | null; is_done?: boolean },
): Promise<SubtaskRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.title !== undefined) {
    values.push(patch.title);
    sets.push(`title = $${values.length}`);
  }
  if (patch.due_at !== undefined) {
    values.push(patch.due_at);
    sets.push(`due_at = $${values.length}`);
  }
  if (patch.is_done !== undefined) {
    values.push(patch.is_done);
    sets.push(`is_done = $${values.length}`);
  }
  if (sets.length === 0) return null;
  values.push(subtaskId, assignmentId);
  const res = await getPool().query<SubtaskRow>(
    `UPDATE subtasks SET ${sets.join(", ")} WHERE id = $${values.length - 1} AND assignment_id = $${values.length} RETURNING *`,
    values,
  );
  return res.rows[0] ?? null;
}

export async function deleteSubtask(assignmentId: string, subtaskId: string): Promise<boolean> {
  const res = await getPool().query("DELETE FROM subtasks WHERE id = $1 AND assignment_id = $2", [
    subtaskId,
    assignmentId,
  ]);
  return (res.rowCount ?? 0) > 0;
}

export async function getProgress(assignmentId: string): Promise<ProgressRow[]> {
  const res = await getPool().query<RawProgressRow>(
    "SELECT * FROM assignment_progress WHERE assignment_id = $1 ORDER BY id ASC",
    [assignmentId],
  );
  return res.rows.map(mapProgress);
}
