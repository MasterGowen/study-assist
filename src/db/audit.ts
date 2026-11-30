/**
 * src/db/audit.ts — запись в agent_actions (audit, ADR-016/007).
 *
 * agent_actions = полный аудит действий агента: run_id (nullable),
 * action ('llm_call', 'extract_failed', ...), entity, payload jsonb.
 * Запись аудита — best-effort: сбой аудита не роняет сам вызов
 * (ошибка — в лог), но в критических точках оркестраторы решают сами.
 */
import { getPool } from "./pool.js";

export interface AgentActionInput {
  agentId: string;
  runId?: number | null;
  action: string;
  entity?: { type: string; id: string } | null;
  payload?: Record<string, unknown>;
}

/** Вставляет строку аудита; возвращает id или null при сбое (best-effort). */
export async function logAgentAction(input: AgentActionInput): Promise<number | null> {
  try {
    const res = await getPool().query<{ id: number }>(
      `INSERT INTO agent_actions (agent_id, run_id, action, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING id`,
      [
        input.agentId,
        input.runId ?? null,
        input.action,
        input.entity?.type ?? null,
        input.entity?.id ?? null,
        JSON.stringify(input.payload ?? {}),
      ],
    );
    return res.rows[0]?.id ?? null;
  } catch (err) {
    console.error(`[audit] agent_actions write failed (${input.action}):`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Агент для вызовов без явного контекста (tech spec F1-1: тесты, фоновые
 * утилиты) — bootstrap-агент: активный агент старейшего пользователя.
 */
export async function getBootstrapAgentId(): Promise<string | null> {
  const res = await getPool().query<{ id: string }>(
    `SELECT a.id
     FROM agents a
     JOIN users u ON u.id = a.user_id
     WHERE a.is_active = true
       AND u.id = (SELECT id FROM users ORDER BY created_at ASC, id ASC LIMIT 1)
     LIMIT 1`,
  );
  return res.rows[0]?.id ?? null;
}
