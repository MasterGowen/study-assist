/**
 * src/db/agents.ts — репозиторий agents.
 * Инвариант 1:1 (ADR-005): не более одного активного агента на пользователя.
 * API v1 не создаёт агентов — только обновляет единственный (bootstrap).
 */
import { getPool } from "./pool.js";

export interface AgentRow {
  id: string;
  user_id: string;
  name: string;
  model: string | null;
  system_prompt: string | null;
  settings: Record<string, unknown>;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ActiveAgent {
  id: string;
  user_id: string;
  /** IANA TZ пользователя (для daily-триггеров воркеров). */
  tz: string;
}

/** Все активные агенты (F2-1: циклы прогоняются по каждому активному агенту). */
export async function listActiveAgents(): Promise<ActiveAgent[]> {
  const res = await getPool().query<{ id: string; user_id: string; timezone: string }>(
    `SELECT a.id, a.user_id, u.timezone
     FROM agents a
     JOIN users u ON u.id = a.user_id
     WHERE a.is_active = true
     ORDER BY u.created_at ASC, a.id ASC`,
  );
  return res.rows.map((r) => ({ id: r.id, user_id: r.user_id, tz: r.timezone }));
}

export async function getActiveAgentByUserId(userId: string): Promise<AgentRow | null> {
  const res = await getPool().query<AgentRow>(
    "SELECT * FROM agents WHERE user_id = $1 AND is_active = true LIMIT 1",
    [userId],
  );
  return res.rows[0] ?? null;
}

export async function updateAgent(
  agentId: string,
  patch: { name?: string; settings?: Record<string, unknown>; system_prompt?: string | null },
): Promise<AgentRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) {
    values.push(patch.name);
    sets.push(`name = $${values.length}`);
  }
  if (patch.settings !== undefined) {
    values.push(JSON.stringify(patch.settings));
    sets.push(`settings = $${values.length}::jsonb`);
  }
  if (patch.system_prompt !== undefined) {
    values.push(patch.system_prompt);
    sets.push(`system_prompt = $${values.length}`);
  }
  if (sets.length === 0) return getAgentById(agentId);
  values.push(agentId);
  const res = await getPool().query<AgentRow>(
    `UPDATE agents SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING *`,
    values,
  );
  return res.rows[0] ?? null;
}

export async function getAgentById(agentId: string): Promise<AgentRow | null> {
  const res = await getPool().query<AgentRow>("SELECT * FROM agents WHERE id = $1", [agentId]);
  return res.rows[0] ?? null;
}
