/**
 * src/db/features.ts — каталог функций (features) и включение per-агент (agent_features).
 * ADR-006: каждый пользователь сам определяет функционал своего агента.
 */
import { getPool } from "./pool.js";

export interface FeatureRow {
  key: string;
  title: string;
  description: string | null;
  is_default: boolean;
}

export interface AgentFeatureRow {
  agent_id: string;
  feature_key: string;
  enabled: boolean;
  settings: Record<string, unknown>;
}

export async function listFeatures(): Promise<FeatureRow[]> {
  const res = await getPool().query<FeatureRow>("SELECT * FROM features ORDER BY key");
  return res.rows;
}

/** Каталог как Map: key -> is_default (для фолбэков, когда строки agent_features нет). */
export async function featureDefaultsMap(): Promise<Map<string, boolean>> {
  const rows = await listFeatures();
  return new Map(rows.map((r) => [r.key, r.is_default]));
}

export async function listAgentFeatures(agentId: string): Promise<AgentFeatureRow[]> {
  const res = await getPool().query<AgentFeatureRow>("SELECT * FROM agent_features WHERE agent_id = $1 ORDER BY feature_key", [agentId]);
  return res.rows;
}

export async function upsertAgentFeature(
  agentId: string,
  patch: { feature_key: string; enabled?: boolean; settings?: Record<string, unknown> },
): Promise<AgentFeatureRow> {
  // Новая строка — enabled по каталогу (is_default), settings = {}
  const ins = await getPool().query<AgentFeatureRow>(
    `INSERT INTO agent_features (agent_id, feature_key)
     SELECT $1, f.key FROM features f WHERE f.key = $2
     ON CONFLICT (agent_id, feature_key) DO NOTHING
     RETURNING *`,
    [agentId, patch.feature_key],
  );
  let row = ins.rows[0];
  if (!row) {
    row = (await getPool().query<AgentFeatureRow>("SELECT * FROM agent_features WHERE agent_id=$1 AND feature_key=$2", [agentId, patch.feature_key])).rows[0];
    if (!row) throw new Error(`feature ${patch.feature_key} not in catalog`);
  }
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.enabled !== undefined) {
    values.push(patch.enabled);
    sets.push(`enabled = $${values.length}`);
  }
  if (patch.settings !== undefined) {
    values.push(JSON.stringify(patch.settings));
    sets.push(`settings = $${values.length}::jsonb`);
  }
  if (sets.length > 0) {
    values.push(agentId, patch.feature_key);
    const upd = await getPool().query<AgentFeatureRow>(
      `UPDATE agent_features SET ${sets.join(", ")}
       WHERE agent_id = $${values.length - 1} AND feature_key = $${values.length}
       RETURNING *`,
      values,
    );
    row = upd.rows[0] ?? row;
  }
  return row;
}
