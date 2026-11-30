/**
 * src/db/studyPlans.ts — репозиторий study_plans + study_plan_items (F1-4).
 *
 * Конвенции: user_id во всех запросах (ADR-008); DATE-колонки приходят
 * строками «YYYY-MM-DD» (typeParser 1082 в pool.ts).
 *
 * «Замещение предплана» (§3.3.2 п.5): незавершённые items пересекающихся
 * по периоду планов помечаются status='skipped' (done сохраняется),
 * план остаётся в истории (DELETE планов не бывает).
 */
import type { Pool, PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface StudyPlanRow {
  id: string;
  user_id: string;
  agent_id: string | null;
  period_start: string; // «YYYY-MM-DD»
  period_end: string; // «YYYY-MM-DD»
  strategy: string;
  params: Record<string, unknown>;
  created_at: Date;
}

export interface StudyPlanItemRow {
  id: string;
  plan_id: string;
  day: string; // «YYYY-MM-DD»
  course_id: string | null;
  assignment_id: string | null;
  title: string;
  planned_minutes: number;
  priority: number;
  position: number;
  status: string; // planned/done/skipped/moved
}

function q(client: PoolClient | undefined): Pool | PoolClient {
  return client ?? getPool();
}

/** Планы пользователя, период пересекает [from, to] (история + текущий). */
export async function listPlans(
  client: PoolClient | undefined,
  userId: string,
  from: string,
  to: string,
): Promise<StudyPlanRow[]> {
  const res = await q(client).query<StudyPlanRow>(
    `SELECT * FROM study_plans
     WHERE user_id = $1 AND period_end >= $2 AND period_start <= $3
     ORDER BY period_start DESC, created_at DESC`,
    [userId, from, to],
  );
  return res.rows;
}

export async function getPlan(client: PoolClient | undefined, planId: string, userId: string): Promise<StudyPlanRow | null> {
  const res = await q(client).query<StudyPlanRow>("SELECT * FROM study_plans WHERE id = $1 AND user_id = $2", [planId, userId]);
  return res.rows[0] ?? null;
}

export async function listPlanItems(client: PoolClient | undefined, planId: string): Promise<StudyPlanItemRow[]> {
  const res = await q(client).query<StudyPlanItemRow>(
    "SELECT * FROM study_plan_items WHERE plan_id = $1 ORDER BY day ASC, position ASC",
    [planId],
  );
  return res.rows;
}

/**
 * §3.3.2 п.5: незавершённые items всех планов пользователя, пересекающих
 * [periodStart, periodEnd] -> status='skipped' (done не трогаем).
 * Возвращает id затронутых планов.
 */
export async function skipStalePlanItems(
  client: PoolClient,
  userId: string,
  periodStart: string,
  periodEnd: string,
): Promise<string[]> {
  const stale = await client.query<{ id: string }>(
    `SELECT id FROM study_plans
     WHERE user_id = $1 AND period_end >= $2 AND period_start <= $3`,
    [userId, periodStart, periodEnd],
  );
  const ids = stale.rows.map((r) => r.id);
  if (ids.length > 0) {
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
    await client.query(
      `UPDATE study_plan_items SET status = 'skipped'
       WHERE plan_id IN (${placeholders}) AND status <> 'done'`,
      ids,
    );
  }
  return ids;
}

export interface InsertPlanInput {
  user_id: string;
  agent_id: string | null;
  period_start: string;
  period_end: string;
  strategy: string;
  params: Record<string, unknown>;
}

export async function insertPlan(client: PoolClient, input: InsertPlanInput): Promise<StudyPlanRow> {
  const res = await client.query<StudyPlanRow>(
    `INSERT INTO study_plans (user_id, agent_id, period_start, period_end, strategy, params)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING *`,
    [input.user_id, input.agent_id, input.period_start, input.period_end, input.strategy, JSON.stringify(input.params)],
  );
  return res.rows[0]!;
}

export interface InsertPlanItemInput {
  day: string;
  course_id: string | null;
  assignment_id: string | null;
  title: string;
  planned_minutes: number;
  priority: number;
  position: number;
}

export async function insertPlanItems(client: PoolClient, planId: string, items: InsertPlanItemInput[]): Promise<number> {
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    await client.query(
      `INSERT INTO study_plan_items (plan_id, day, course_id, assignment_id, title, planned_minutes, priority, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [planId, it.day, it.course_id, it.assignment_id, it.title, it.planned_minutes, it.priority, it.position],
    );
  }
  return items.length;
}

/** Item с проверкой владения планом (FOR UPDATE — транзакционный markItem). */
export async function lockPlanItem(
  client: PoolClient,
  planId: string,
  itemId: string,
  userId: string,
): Promise<StudyPlanItemRow | null> {
  const res = await client.query<StudyPlanItemRow>(
    `SELECT spi.*
     FROM study_plan_items spi JOIN study_plans sp ON sp.id = spi.plan_id
     WHERE spi.id = $1 AND sp.id = $2 AND sp.user_id = $3
     FOR UPDATE`,
    [itemId, planId, userId],
  );
  return res.rows[0] ?? null;
}

export async function updatePlanItemStatus(client: PoolClient, itemId: string, status: string): Promise<StudyPlanItemRow | null> {
  const res = await client.query<StudyPlanItemRow>(
    "UPDATE study_plan_items SET status = $1 WHERE id = $2 RETURNING *",
    [status, itemId],
  );
  return res.rows[0] ?? null;
}
