/**
 * src/db/sources.ts — источники мониторинга + секреты (F2-2, §2.1, §5).
 *
 * Секреты (принцип 7 tech spec): в БД только шифртекст AES-256-GCM
 * (CryptoService: nonce(12B) || ciphertext || tag); в ответах API
 * секреты не возвращаются; расшифровка — только во fetchSource.
 */
import type { Pool, PoolClient } from "pg";
import { getPool } from "./pool.js";
import { CryptoService } from "../core/crypto.js";

export interface SourceRow {
  id: string;
  user_id: string;
  course_id: string | null;
  kind: string;
  title: string;
  url: string | null;
  parser_config: Record<string, unknown>;
  check_interval: string; // PG interval как текст ("6 hours")
  is_enabled: boolean;
  last_checked_at: Date | null;
  last_status: string | null;
  created_at: Date;
}

export interface CreateSourceInput {
  kind: string;
  title: string;
  url?: string | null;
  parser_config?: Record<string, unknown>;
  /** Число = часы; строка — PG interval одного вида ("90 minutes", "2 days"). */
  check_interval?: number | string;
  course_id?: string | null;
}

const SOURCE_KINDS = ["lms", "email", "telegram", "site", "rss", "api", "manual"];
/** interval из числа (часы) или строки одного вида — безопасный whitelist. */
export function normalizeCheckInterval(v: number | string | undefined): string {
  if (v === undefined) return "6 hours";
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) throw new Error("check_interval: positive number (hours) or interval string");
    return `${v} hours`;
  }
  const m = /^(\d+)\s*(hours?|minutes?|days?|weeks?)$/.exec(v.trim());
  if (!m || !m[1] || !m[2]) throw new Error("check_interval: 'N hours|minutes|days|weeks'");
  return `${m[1]} ${m[2].replace(/s$/, "")}s`;
}

export function isValidSourceKind(v: unknown): boolean {
  return typeof v === "string" && (SOURCE_KINDS as string[]).includes(v);
}

export async function createSource(userId: string, input: CreateSourceInput): Promise<SourceRow> {
  const res = await getPool().query<SourceRow>(
    `INSERT INTO sources (user_id, course_id, kind, title, url, parser_config, check_interval)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::interval)
     RETURNING *`,
    [
      userId,
      input.course_id ?? null,
      input.kind,
      input.title,
      input.url ?? null,
      JSON.stringify(input.parser_config ?? {}),
      normalizeCheckInterval(input.check_interval),
    ],
  );
  return res.rows[0]!;
}

export async function listSources(userId: string): Promise<SourceRow[]> {
  const res = await getPool().query<SourceRow>("SELECT * FROM sources WHERE user_id = $1 ORDER BY created_at", [userId]);
  return res.rows;
}

export async function getSource(client: PoolClient, userId: string, id: string): Promise<SourceRow | null> {
  const res = await client.query<SourceRow>("SELECT * FROM sources WHERE id = $1 AND user_id = $2", [id, userId]);
  return res.rows[0] ?? null;
}

export interface UpdateSourceInput {
  kind?: string;
  title?: string;
  url?: string | null;
  parser_config?: Record<string, unknown>;
  check_interval?: number | string;
  is_enabled?: boolean;
  course_id?: string | null;
}

export async function updateSource(userId: string, id: string, patch: UpdateSourceInput): Promise<SourceRow> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, v: unknown): void => {
    values.push(v);
    sets.push(`${col} = $${values.length}`);
  };
  if (patch.kind !== undefined) add("kind", patch.kind);
  if (patch.title !== undefined) add("title", patch.title);
  if (patch.url !== undefined) add("url", patch.url);
  if (patch.parser_config !== undefined) add("parser_config", `${JSON.stringify(patch.parser_config)}::jsonb`);
  if (patch.check_interval !== undefined) add("check_interval", `${normalizeCheckInterval(patch.check_interval)}::interval`);
  if (patch.is_enabled !== undefined) add("is_enabled", patch.is_enabled);
  if (patch.course_id !== undefined) add("course_id", patch.course_id);
  if (sets.length === 0) return (await getSourceFromPool(userId, id))!;
  const res = await getPool().query<SourceRow>(`UPDATE sources SET ${sets.join(", ")} WHERE id = $1 AND user_id = $2 RETURNING *`, [
    ...values,
    id,
    userId,
  ]);
  if (!res.rows[0]) throw new Error("source not found");
  return res.rows[0];
}

async function getSourceFromPool(userId: string, id: string): Promise<SourceRow | null> {
  const res = await getPool().query<SourceRow>("SELECT * FROM sources WHERE id = $1 AND user_id = $2", [id, userId]);
  return res.rows[0] ?? null;
}

export async function deleteSource(userId: string, id: string): Promise<boolean> {
  const res = await getPool().query("DELETE FROM sources WHERE id = $1 AND user_id = $2", [id, userId]);
  return (res.rowCount ?? 0) > 0;
}

export interface CredentialsInput {
  login?: string | null;
  secret?: string | null;
  cookie?: string | null;
}

export interface DecryptedCredentials {
  login: string | null;
  secret: string | null;
  cookie: string | null;
}

/**
 * Запись секретов: AES-GCM шифртекст в БД, секреты в ответ не попадают.
 * null-поле = сброс (колонка в null).
 */
export async function saveCredentials(sourceId: string, input: CredentialsInput, crypto: CryptoService): Promise<void> {
  const login = input.login ?? null;
  const secretEnc = input.secret != null && input.secret !== "" ? crypto.encrypt(input.secret) : null;
  const cookieBlob = input.cookie != null && input.cookie !== "" ? crypto.encrypt(input.cookie) : null;
  await getPool().query(
    `INSERT INTO source_credentials (source_id, login, secret_enc, cookie_blob, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (source_id) DO UPDATE SET
       login = EXCLUDED.login,
       secret_enc = EXCLUDED.secret_enc,
       cookie_blob = EXCLUDED.cookie_blob,
       updated_at = now()`,
    [sourceId, login, secretEnc, cookieBlob],
  );
}

/** Расшифрованные креденшелы для fetchSource (принцип 7: только сюда). */
export async function getDecryptedCredentials(sourceId: string, crypto: CryptoService): Promise<DecryptedCredentials> {
  const res = await getPool().query<{ login: string | null; secret_enc: Buffer | null; cookie_blob: Buffer | null }>(
    "SELECT login, secret_enc, cookie_blob FROM source_credentials WHERE source_id = $1",
    [sourceId],
  );
  const row = res.rows[0];
  if (!row) return { login: null, secret: null, cookie: null };
  return {
    login: row.login,
    secret: row.secret_enc ? crypto.decryptText(row.secret_enc) : null,
    cookie: row.cookie_blob ? crypto.decryptText(row.cookie_blob) : null,
  };
}

/** Источники «пришли обход» (§3.3.3, sources_due_idx). */
export async function dueSources(userId: string): Promise<SourceRow[]> {
  const res = await getPool().query<SourceRow>(
    `SELECT * FROM sources
     WHERE user_id = $1 AND is_enabled = true
       AND (last_checked_at IS NULL OR last_checked_at + check_interval <= now())
     ORDER BY last_checked_at NULLS FIRST`,
    [userId],
  );
  return res.rows;
}

/** «Молчащие» источники: N интервалов без успешной проверки (§3.3.3 alertSilentSources). */
export async function silentSources(userId: string, nIntervals: number): Promise<SourceRow[]> {
  const res = await getPool().query<SourceRow>(
    `SELECT * FROM sources
     WHERE user_id = $1 AND is_enabled = true AND last_checked_at IS NOT NULL
       AND last_checked_at + ($2::int * check_interval) < now()`,
    [userId, nIntervals],
  );
  return res.rows;
}

/**
 * last_checked_at обновляем только для УСПЕШНОЙ проверки (семантика:
 * «последний успешный обход»). Сбой проверки -> источник остаётся due
 * (повтор на следующем цикле) и после N интервалов — молчащий.
 */
/**
 * last_checked_at обновляем только для УСПЕШНОЙ проверки (семантика:
 * «последний успешный обход»). Сбой проверки -> источник остаётся due
 * (повтор на следующем цикле) и после N интервалов — молчащий.
 * client — транзакция обхода; undefined — вне транзакции (пул).
 */
export async function markChecked(client: PoolClient | Pool | undefined, sourceId: string, status: string): Promise<void> {
  await (client ?? getPool()).query("UPDATE sources SET last_checked_at = now(), last_status = $2 WHERE id = $1", [sourceId, status]);
}

export async function markFailed(client: PoolClient | Pool | undefined, sourceId: string, status: string): Promise<void> {
  await (client ?? getPool()).query("UPDATE sources SET last_status = $2 WHERE id = $1", [sourceId, status]);
}
