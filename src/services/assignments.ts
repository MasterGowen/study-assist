/**
 * src/services/assignments.ts — AssignmentService (tech spec §3.1, F1-2).
 *
 * Машина статусов (зеркало §3.1; 'overdue' — не статус, а вычисляемый флаг,
 * ADR-003, принцип 2):
 *
 *   | from        | допустимые to                                  |
 *   |-------------|------------------------------------------------|
 *   | todo        | in_progress, submitted, done, canceled         |
 *   | in_progress | submitted, done, canceled                      |
 *   | submitted   | graded, canceled                               |
 *   | done        | graded                                         |
 *   | graded      | —                                              |
 *   | canceled    | —                                              |
 *
 * Правила:
 *   - при `submitted` и `graded` — `submitted_at = now()`;
 *   - `graded` требует `score` (в запросе);
 *   - КАЖДЫЙ переход (и стартовое создание) пишет ровно одну строку
 *     `assignment_progress (from_status, to_status, score, note, actor)`;
 *   - нарушение таблицы — 409 (ApiError.conflict);
 *   - actor: 'user' — ручные действия (API), 'agent' — импорт (F2).
 *
 * `estimated_hours`: из input (ручной ввод) / raw_payload.estimated_hours
 * (импорт) / иначе default по type (DEFAULT_ESTIMATED_HOURS).
 */
import type { PoolClient } from "pg";
import { withTx } from "../db/pool.js";
import type { ScrapedItemRow } from "../db/scrapedItems.js";
import { ensureReminderForAssignment } from "./reminders.js";
import {
  ASSIGNMENT_TYPES,
  mapAssignment,
  type RawAssignmentRow,
  type AssignmentRow,
  type AssignmentStatus,
  type AssignmentType,
  type AssignmentViewRow,
  createSubtask,
  getAssignmentById,
  getProgress,
  getSubtasks,
  listAssignments,
  type ListFilter,
} from "../db/assignments.js";
import { ApiError } from "../api/http.js";

// Публичный контракт сервиса — реэкспорт типов домена (ADR-008)
export type {
  AssignmentRow,
  AssignmentStatus,
  AssignmentType,
  AssignmentViewRow,
  ListFilter,
} from "../db/assignments.js";

/** Таблица допустимых переходов (машина статусов §3.1). */
export const TRANSITIONS: Record<AssignmentStatus, readonly AssignmentStatus[]> = {
  todo: ["in_progress", "submitted", "done", "canceled"],
  in_progress: ["submitted", "done", "canceled"],
  submitted: ["graded", "canceled"],
  done: ["graded"],
  graded: [],
  canceled: [],
};

export function canTransition(from: AssignmentStatus, to: AssignmentStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** overduе-флаг: вычисляется, не хранится (ADR-003, принцип 2). */
export function computeOverdue(status: AssignmentStatus, dueAt: Date | null, now: Date): boolean {
  if (!dueAt) return false;
  return dueAt < now && (status === "todo" || status === "in_progress");
}

/** Default трудоёмкости по типу (F1-2: константа в сервисе). */
export const DEFAULT_ESTIMATED_HOURS: Record<AssignmentType, number> = {
  homework: 1.5,
  lab: 2,
  practice: 2,
  essay: 3,
  project: 6,
  test: 1,
  quiz: 0.5,
  exam: 4,
  credit: 3,
  other: 1,
};

export interface CreateAssignmentInput {
  title: string;
  description?: string | null;
  type?: AssignmentType;
  course_id?: string | null;
  due_at?: string | null;
  priority?: number;
  estimated_hours?: number | null;
  url?: string | null;
  subtasks?: Array<{ title: string; due_at?: string | null }>;
}

export class AssignmentService {
  private validateCreate(input: CreateAssignmentInput): void {
    if (typeof input.title !== "string" || input.title.trim().length === 0 || input.title.length > 500) {
      throw ApiError.validation("title: string 1..500");
    }
    if (input.type !== undefined && !isAssignmentType(input.type)) {
      throw ApiError.validation(`type: one of ${ASSIGNMENT_TYPES.join(", ")}`);
    }
    if (
      input.priority !== undefined &&
      (!Number.isInteger(input.priority) || (input.priority as number) < 1 || (input.priority as number) > 5)
    ) {
      throw ApiError.validation("priority: integer 1..5");
    }
    if (
      input.estimated_hours !== undefined &&
      input.estimated_hours !== null &&
      (!Number.isFinite(input.estimated_hours) || (input.estimated_hours as number) <= 0)
    ) {
      throw ApiError.validation("estimated_hours: positive number");
    }
    for (const st of input.subtasks ?? []) {
      if (typeof st.title !== "string" || st.title.trim().length === 0) {
        throw ApiError.validation("subtasks[].title: non-empty string");
      }
    }
  }

  /**
   * Ручной ввод (§3.1 create). Одна транзакция: задание + стартовая
   * progress-строка (from=NULL, to='todo', actor='user') + subtasks.
   */
  async create(userId: string, input: CreateAssignmentInput): Promise<AssignmentRow> {
    this.validateCreate(input);
    const type: AssignmentType = input.type ?? "homework";
    const estimated_hours = input.estimated_hours ?? DEFAULT_ESTIMATED_HOURS[type];
    const subtasks = input.subtasks ?? [];

    const assignment = await withTx(async (client) => {
      const res = await client.query<RawAssignmentRow>(
        `INSERT INTO assignments
           (user_id, title, description, type, course_id, due_at, priority, estimated_hours, url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          userId,
          input.title,
          input.description ?? null,
          type,
          input.course_id ?? null,
          input.due_at ?? null,
          input.priority ?? 3,
          estimated_hours,
          input.url ?? null,
        ],
      );
      const a = mapAssignment(res.rows[0]!);
      await client.query(
        "INSERT INTO assignment_progress (assignment_id, from_status, to_status, note, actor) VALUES ($1, NULL, 'todo', NULL, 'user')",
        [a.id],
      );
      for (const st of subtasks) {
        await createSubtask(client, a.id, { title: st.title, due_at: st.due_at ?? null });
      }
      return a;
    });
    // F2-4 (§3.3.5 п.1): авто-напоминание при создании задания с due_at
    // (после коммита; только при включённой фиче 'reminders')
    await ensureReminderForAssignment(userId, assignment.id, assignment.due_at, assignment.title);
    return assignment;
  }

  /**
   * Импорт из scraped_items (§3.1 createFromImport). item_kind —
   * assignment/deadline; status 'todo'; actor='agent';
   * scraped_items -> (import_status='imported', imported_assignment_id, processed_at).
   * Дедуп: уже импортированный item -> существующее задание (created=false),
   * дублей нет. Принимает внешний client, когда вызывается в чужой транзакции
   * (ImportService.confirm, F2).
   */
  async createFromImport(
    scrapedItemId: string,
    client?: PoolClient,
  ): Promise<{ assignment: AssignmentRow; created: boolean }> {
    const run = async (c: PoolClient): Promise<{ assignment: AssignmentRow; created: boolean }> => {
      const itemRes = await c.query<ScrapedItemRow>(
        "SELECT * FROM scraped_items WHERE id = $1 FOR UPDATE",
        [scrapedItemId],
      );
      const item = itemRes.rows[0];
      if (!item) throw ApiError.notFound("scraped_item not found");
      if (item.item_kind !== "assignment" && item.item_kind !== "deadline") {
        throw ApiError.conflict(`scraped_item item_kind ${item.item_kind} is not importable as assignment`);
      }
      if (item.import_status === "imported" && item.imported_assignment_id) {
        const existing = await c.query<RawAssignmentRow>("SELECT * FROM assignments WHERE id = $1", [
          item.imported_assignment_id,
        ]);
        if (existing.rows[0]) return { assignment: mapAssignment(existing.rows[0]), created: false };
      }

      const type: AssignmentType = isAssignmentType(item.raw_payload?.type) ? (item.raw_payload.type as AssignmentType) : "homework";
      const estFromPayload = item.raw_payload?.estimated_hours;
      const estimated_hours =
        typeof estFromPayload === "number" && Number.isFinite(estFromPayload) && estFromPayload > 0
          ? estFromPayload
          : DEFAULT_ESTIMATED_HOURS[type];

      const res = await c.query<RawAssignmentRow>(
        `INSERT INTO assignments
           (user_id, source_id, external_id, title, description, type, due_at, url, estimated_hours)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          item.user_id,
          item.source_id,
          item.external_id,
          item.title,
          (item.raw_payload?.description as string | undefined) ?? null,
          type,
          item.deadline,
          item.url,
          estimated_hours,
        ],
      );
      const assignment = mapAssignment(res.rows[0]!);
      await c.query(
        "INSERT INTO assignment_progress (assignment_id, from_status, to_status, note, actor) VALUES ($1, NULL, 'todo', 'import', 'agent')",
        [assignment.id],
      );
      await c.query(
        `UPDATE scraped_items
         SET import_status = 'imported', imported_assignment_id = $2, processed_at = now()
         WHERE id = $1`,
        [scrapedItemId, assignment.id],
      );
      return { assignment, created: true };
    };

    // F2-4 (§3.3.5 п.1): авто-напоминание при импорте задания с due_at.
    // Хук идёт ПОСЛЕ коммита только в without-client ветке; в client-ветке
    // (ImportService.confirm, F2-2) хук внутри внешней транзакции —
    // напоминание фиксируется pool-коммитом чуть раньше внешнего commit
    // (редкий rollback confirm'а после хука оставил бы сироту — допустимо:
    // последующие шаги confirm'а best-effort).
    // Только при включённой фиче 'reminders'.
    if (client) {
      const result = await run(client);
      if (result.created) {
        await ensureReminderForAssignment(
          result.assignment.user_id,
          result.assignment.id,
          result.assignment.due_at,
          result.assignment.title,
        );
      }
      return result;
    }
    const resultTx = await withTx(run);
    if (resultTx.created) {
      await ensureReminderForAssignment(
        resultTx.assignment.user_id,
        resultTx.assignment.id,
        resultTx.assignment.due_at,
        resultTx.assignment.title,
      );
    }
    return resultTx;
  }

  /**
   * Переход по машине статусов (§3.1 transition). SELECT FOR UPDATE в
   * транзакции: гонки двух PATCH'ей не дадут «двойного» перехода.
   * graded требует score. Нарушение таблицы — 409.
   */
  async transition(
    userId: string,
    assignmentId: string,
    to: AssignmentStatus,
    opts: { score?: number | null; note?: string | null; actor?: "user" | "agent" } = {},
  ): Promise<AssignmentRow> {
    const actor = opts.actor ?? "user";
    return withTx(async (client) => {
      const lockRes = await client.query<{ status: AssignmentStatus }>(
        "SELECT status FROM assignments WHERE id = $1 AND user_id = $2 FOR UPDATE",
        [assignmentId, userId],
      );
      const current = lockRes.rows[0]?.status;
      if (!current) throw ApiError.notFound("assignment not found");
      if (!canTransition(current, to)) {
        throw ApiError.conflict(
          `transition ${current} -> ${to} not allowed; allowed: ${TRANSITIONS[current].join(", ") || "(none)"}`,
        );
      }
      if (to === "graded" && (opts.score === undefined || opts.score === null)) {
        throw ApiError.validation("score is required for status 'graded'");
      }
      // UPDATE: status + submitted_at (submitted/graded) + score (graded)
      const values: unknown[] = [];
      const sets: string[] = [];
      values.push(to);
      sets.push(`status = $${values.length}`);
      if (to === "submitted" || to === "graded") sets.push("submitted_at = now()");
      if (to === "graded") {
        values.push(opts.score as number);
        sets.push(`score = $${values.length}`);
      }
      values.push(assignmentId, userId);
      await client.query(
        `UPDATE assignments SET ${sets.join(", ")} WHERE id = $${values.length - 1} AND user_id = $${values.length}`,
        values,
      );
      await client.query(
        `INSERT INTO assignment_progress (assignment_id, from_status, to_status, score, note, actor)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [assignmentId, current, to, opts.score ?? null, opts.note ?? null, actor],
      );
      const updated = await client.query<RawAssignmentRow>("SELECT * FROM assignments WHERE id = $1", [assignmentId]);
      return mapAssignment(updated.rows[0]!);
    });
  }

  /** Список с вычисляемым overdue (view-слойка, §3.1 list). */
  async list(userId: string, filter: ListFilter = {}): Promise<AssignmentViewRow[]> {
    return listAssignments(userId, filter);
  }

  /** Детально: задание + subtasks + progress[] (§5: GET /v1/assignments/:id). */
  async get(userId: string, assignmentId: string) {
    const assignment = await getAssignmentById(userId, assignmentId);
    if (!assignment) throw ApiError.notFound("assignment not found");
    const [subtasks, progress] = await Promise.all([getSubtasks(assignmentId), getProgress(assignmentId)]);
    const overdue = computeOverdue(assignment.status, assignment.due_at, new Date());
    return { ...assignment, overdue, subtasks, progress };
  }
}

function isAssignmentType(v: unknown): v is AssignmentType {
  return typeof v === "string" && (ASSIGNMENT_TYPES as readonly string[]).includes(v);
}
