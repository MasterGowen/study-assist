/**
 * src/db/dayCapacity.ts — репозиторий day_capacity (F1-4).
 *
 * Ёмкость дня: available_minutes (сколько готов учиться), busy_minutes
 * (занято личными событиями), energy_level (1..5). При отсутствии строки
 * планнер использует default из agents.settings.planner и busy из
 * personal-событий (§3.3.2 п.2).
 */
import type { Pool, PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface DayCapacityRow {
  user_id: string;
  day: string; // «YYYY-MM-DD»
  available_minutes: number;
  busy_minutes: number;
  energy_level: number | null;
  note: string | null;
}

function q(client: PoolClient | undefined): Pool | PoolClient {
  return client ?? getPool();
}

export async function getCapacity(client: PoolClient | undefined, userId: string, day: string): Promise<DayCapacityRow | null> {
  const res = await q(client).query<DayCapacityRow>("SELECT * FROM day_capacity WHERE user_id = $1 AND day = $2", [userId, day]);
  return res.rows[0] ?? null;
}

/** Все строки ёмкости пользователя в [from, to] (для plan-контекста). */
export async function listCapacity(
  client: PoolClient | undefined,
  userId: string,
  from: string,
  to: string,
): Promise<DayCapacityRow[]> {
  const res = await q(client).query<DayCapacityRow>(
    "SELECT * FROM day_capacity WHERE user_id = $1 AND day >= $2 AND day <= $3 ORDER BY day ASC",
    [userId, from, to],
  );
  return res.rows;
}

export interface UpsertCapacityInput {
  available_minutes?: number;
  busy_minutes?: number;
  energy_level?: number | null;
  note?: string | null;
}

/** Upsert по (user_id, day); незаданые поля сохраняются (INSERT ... ON CONFLICT DO UPDATE по patch). */
export async function upsertCapacity(userId: string, day: string, patch: UpsertCapacityInput): Promise<DayCapacityRow> {
  const existing = await getCapacity(undefined, userId, day);
  if (existing) {
    const sets: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.available_minutes !== undefined) add("available_minutes", patch.available_minutes);
    if (patch.busy_minutes !== undefined) add("busy_minutes", patch.busy_minutes);
    if (patch.energy_level !== undefined) add("energy_level", patch.energy_level);
    if (patch.note !== undefined) add("note", patch.note);
    if (sets.length > 0) {
      values.push(userId, day);
      const res = await getPool().query<DayCapacityRow>(
        `UPDATE day_capacity SET ${sets.join(", ")} WHERE user_id = $${values.length - 1} AND day = $${values.length} RETURNING *`,
        values,
      );
      return res.rows[0]!;
    }
    return existing;
  }
  const res = await getPool().query<DayCapacityRow>(
    `INSERT INTO day_capacity (user_id, day, available_minutes, busy_minutes, energy_level, note)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, day) DO UPDATE
       SET available_minutes = COALESCE(EXCLUDED.available_minutes, day_capacity.available_minutes),
           busy_minutes = COALESCE(EXCLUDED.busy_minutes, day_capacity.busy_minutes),
           energy_level = COALESCE(EXCLUDED.energy_level, day_capacity.energy_level),
           note = COALESCE(EXCLUDED.note, day_capacity.note)
     RETURNING *`,
    [
      userId,
      day,
      patch.available_minutes ?? 0,
      patch.busy_minutes ?? 0,
      patch.energy_level ?? null,
      patch.note ?? null,
    ],
  );
  return res.rows[0]!;
}
