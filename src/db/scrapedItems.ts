/**
 * src/db/scrapedItems.ts — сырой слой мониторинга (F2-2, §2.3, ADR-004).
 *
 * Поведение (§2.3): агент ничего не удаляет; повторный обход — UPSERT
 * по (source_id, external_id): обновляет last_seen_at, raw_payload,
 * extraction_confidence; при import_status != 'new' статус НЕ сбрасывает.
 * `xmax = 0` в RETURNING отличает вставку от обновления (новые элементы).
 */
import type { PoolClient } from "pg";

export interface ScrapedItemRow {
  id: string;
  user_id: string;
  source_id: string;
  external_id: string;
  item_kind: string;
  title: string;
  url: string | null;
  deadline: Date | null;
  raw_payload: Record<string, unknown>;
  extraction_confidence: string | null; // numeric -> string (pg JS)
  import_status: string;
  imported_assignment_id: string | null;
  error_text: string | null;
  processed_at: Date | null;
  first_seen_at: Date;
  last_seen_at: Date;
}

export interface UpsertItemInput {
  external_id: string;
  item_kind: string;
  title: string;
  url: string | null;
  deadline: Date | null;
  raw_payload: Record<string, unknown>;
  extraction_confidence: number;
}

export interface UpsertResult {
  id: string;
  external_id: string;
  inserted: boolean;
}

/**
 * UPSERT пачки элементов. Возвращает id + inserted (вставлен новый vs
 * повторное обнаружение). Порядок RETURNING не гарантирован (и ORDER BY в
 * INSERT ... RETURNING в PG нет) — вызывающий зипует по external_id
 * (уникален в рамках source). Вызывать внутри транзакции цикла (client).
 */
export async function upsertItems(
  client: PoolClient,
  userId: string,
  sourceId: string,
  items: UpsertItemInput[],
): Promise<UpsertResult[]> {
  if (items.length === 0) return [];
  const values: unknown[] = [userId, sourceId];
  for (const it of items) {
    values.push(it.external_id, it.item_kind, it.title, it.url, it.deadline, JSON.stringify(it.raw_payload), it.extraction_confidence);
  }
  const valueClause = items
    .map(
      (_, i) =>
        `($1, $2, $${3 + i * 7}, $${4 + i * 7}, $${5 + i * 7}, $${6 + i * 7}, $${7 + i * 7}, $${8 + i * 7}::jsonb, $${9 + i * 7}::numeric)`,
    )
    .join(", ");
  const res = await client.query<{ id: string; external_id: string; xmax: number }>(
    `INSERT INTO scraped_items
       (user_id, source_id, external_id, item_kind, title, url, deadline, raw_payload, extraction_confidence)
     VALUES ${valueClause}
     ON CONFLICT (source_id, external_id) DO UPDATE
       SET last_seen_at = now(),
           raw_payload = EXCLUDED.raw_payload,
           extraction_confidence = EXCLUDED.extraction_confidence
     RETURNING id, external_id, xmax`,
    values,
  );
  return res.rows.map((r) => ({ id: r.id, external_id: r.external_id, inserted: Number(r.xmax) === 0 }));
}

export async function listItems(client: PoolClient, userId: string, status?: string): Promise<ScrapedItemRow[]> {
  if (status) {
    const res = await client.query<ScrapedItemRow>(
      "SELECT * FROM scraped_items WHERE user_id = $1 AND import_status = $2 ORDER BY last_seen_at DESC",
      [userId, status],
    );
    return res.rows;
  }
  const res = await client.query<ScrapedItemRow>(
    "SELECT * FROM scraped_items WHERE user_id = $1 ORDER BY last_seen_at DESC",
    [userId],
  );
  return res.rows;
}

export async function getItem(client: PoolClient, userId: string, id: string): Promise<ScrapedItemRow | null> {
  const res = await client.query<ScrapedItemRow>("SELECT * FROM scraped_items WHERE id = $1 AND user_id = $2", [id, userId]);
  return res.rows[0] ?? null;
}

/** Та же запись с блокировкой строки (confirm — конкурентные решения). */
export async function getItemForUpdate(client: PoolClient, userId: string, id: string): Promise<ScrapedItemRow | null> {
  const res = await client.query<ScrapedItemRow>("SELECT * FROM scraped_items WHERE id = $1 AND user_id = $2 FOR UPDATE", [id, userId]);
  return res.rows[0] ?? null;
}

/** Переход в обработанный статус (imported/ignored/failed) + processed_at. */
export async function markProcessed(
  client: PoolClient,
  id: string,
  status: "imported" | "ignored" | "failed",
  extra?: { assignmentId?: string | null; errorText?: string | null },
): Promise<void> {
  await client.query(
    `UPDATE scraped_items
     SET import_status = $2,
         imported_assignment_id = COALESCE($3, imported_assignment_id),
         error_text = $4,
         processed_at = now()
     WHERE id = $1`,
    [id, status, extra?.assignmentId ?? null, extra?.errorText ?? null],
  );
}

/**
 * Был ли успешный обход монитора в период (для alertSilentSources:
 * «нет agent_runs ok за этот период» — spec §3.3.3).
 */
export async function hasOkMonitorRunSince(client: PoolClient, since: Date, userId: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM agent_runs r
     JOIN agents a ON a.id = r.agent_id
     WHERE r.run_kind = 'monitor' AND r.status = 'ok' AND r.started_at >= $1 AND a.user_id = $2
     LIMIT 1`,
    [since, userId],
  );
  return (res.rowCount ?? 0) > 0;
}
