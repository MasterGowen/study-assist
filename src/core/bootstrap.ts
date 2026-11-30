/**
 * src/core/bootstrap.ts — идемпотентный bootstrap персонального инстанса (tech spec §6).
 *
 * При ПУСТОЙ users (первый старт): 1 пользователь из ENV (USER_NAME/USER_EMAIL/
 * USER_TIMEZONE/USER_LOCALE), 1 активный агент (ADR-005 — инвариант 1:1),
 * agent_features по is_default каталога (7 строк, seed §6), notification_settings
 * (digest 08:00, channels {telegram}). Повторный старт не дублирует.
 *
 * Гонка двух стартов защищена pg_advisory_xact_lock (одна транзакция).
 */
import { getPool } from "../db/pool.js";
import type { AppConfig } from "../config.js";

const ADVISORY_KEY = 20261101; // фиксированный int8-ключ bootstrap-транзакции
const AGENT_NAME = "Study Agent";

export interface BootstrapResult {
  created: boolean;
  userId: string;
  agentId: string;
  featuresCount: number;
}

export async function bootstrap(cfg: AppConfig): Promise<BootstrapResult> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Ожидание, если параллельный процесс уже ведёт bootstrap
    await client.query("SELECT pg_advisory_xact_lock($1)", [ADVISORY_KEY]);

    const existing = await client.query<{ id: string; agent_id: string | null }>(
      `SELECT u.id, a.id AS agent_id
       FROM users u
       LEFT JOIN agents a ON a.user_id = u.id AND a.is_active = true
       ORDER BY u.created_at ASC, u.id ASC
       LIMIT 1`,
    );
    const row = existing.rows[0];
    if (row) {
      await client.query("COMMIT");
      const featuresCount = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM agent_features WHERE agent_id = $1", [row.agent_id ?? "00000000-0000-0000-0000-000000000000"])).rows[0]?.n ?? 0;
      return { created: false, userId: row.id, agentId: row.agent_id ?? "", featuresCount };
    }

    // 1) пользователь
    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (display_name, email, timezone, locale)
       VALUES ($1, NULLIF($2, ''), $3, $4)
       RETURNING id`,
      [cfg.userName, cfg.userEmail, cfg.userTimezone, cfg.userLocale],
    );
    const userId = userRes.rows[0]!.id;

    // 2) агент (инвариант ADR-005: единственный активный)
    const agentRes = await client.query<{ id: string }>(
      "INSERT INTO agents (user_id, name, settings) VALUES ($1, $2, '{}'::jsonb) RETURNING id",
      [userId, AGENT_NAME],
    );
    const agentId = agentRes.rows[0]!.id;

    // 3) agent_features по is_default каталога (все строки)
    await client.query(
      `INSERT INTO agent_features (agent_id, feature_key, enabled, settings)
       SELECT $1, key, is_default, '{}'::jsonb FROM features`,
      [agentId],
    );
    const featuresRes = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM agent_features WHERE agent_id = $1",
      [agentId],
    );

    // 4) notification_settings (default: digest 08:00, channels {telegram})
    await client.query(
      `INSERT INTO notification_settings (user_id, morning_digest_at, default_channels, digest_enabled)
       VALUES ($1, '08:00', '{telegram}', true)`,
      [userId],
    );

    await client.query("COMMIT");
    return { created: true, userId, agentId, featuresCount: featuresRes.rows[0]!.n };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
