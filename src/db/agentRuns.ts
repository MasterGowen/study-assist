/**
 * src/db/agentRuns.ts — agent_runs: аудит циклов воркеров (ADR-010/016).
 *
 * Принцип 4 tech spec: воркер без записи в agent_runs не допускается.
 * Каждый запуск цикла = одна строка: startRun (status='running',
 * finished_at NULL) → finishRun ('ok'/'error', finished_at, items_found, log).
 *
 * recoverInFlight: при старте процесса — остатки 'running' без finished_at
 * (kill -9/рестарт) → 'error' (критерий F2-1 №2). Помечает только строки,
 * начатые ДО processStartedAt (новое поколение процесса не задеваем).
 *
 * tryCycleLock/releaseCycleLock: БД-замок от двойного запуска одного цикла
 * (timers + pg_cron/внешний HTTP-триггер одновременно, критерий F2-1 №4):
 * pg advisory lock на выделенном соединении (pg_try_advisory_lock).
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface AgentRunRow {
  id: number;
  agent_id: string;
  source_id: string | null;
  run_kind: string;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  items_found: number;
  log: string | null;
}

/** Открытие цикла: строка agent_runs status='running'. Возвращает id. */
export async function startRun(client: PoolClient, agentId: string, runKind: string, sourceId?: string | null): Promise<number> {
  const res = await client.query<{ id: number }>(
    "INSERT INTO agent_runs (agent_id, source_id, run_kind) VALUES ($1, $2, $3) RETURNING id",
    [agentId, sourceId ?? null, runKind],
  );
  return res.rows[0]!.id;
}

/** Закрытие цикла: status ok/error + finished_at + items_found + log. */
export async function finishRun(
  client: PoolClient,
  runId: number,
  status: "ok" | "error",
  itemsFound = 0,
  log?: string | null,
): Promise<void> {
  await client.query(
    "UPDATE agent_runs SET finished_at = now(), status = $1, items_found = $2, log = $3 WHERE id = $4",
    [status, itemsFound, log ?? null, runId],
  );
}

/**
 * Остатки 'running' без finished_at, начатые до processStartedAt → 'error'
 * (процесс рестартовал, цикл не завершился). Возвращает число помеченных.
 */
export async function recoverInFlight(processStartedAt: Date): Promise<number> {
  const res = await getPool().query(
    `UPDATE agent_runs
     SET status = 'error',
         finished_at = now(),
         log = left(coalesce(log, '') || ' | recovered: process restart while running', 4000)
     WHERE status = 'running' AND finished_at IS NULL AND started_at < $1`,
    [processStartedAt],
  );
  return res.rowCount ?? 0;
}

/**
 * Advisory lock на цикл (критерий F2-1 №4): соединение-держатель, пока
 * цикл выполняется; null — lock занят другим держателем (таймер/pg_cron/
 * другой процесс), запуск пропускается.
 */
export async function tryCycleLock(cycleName: string): Promise<PoolClient | null> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    const res = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS ok",
      [`worker:${cycleName}`],
    );
    if (res.rows[0]?.ok) return client;
    client.release();
    return null;
  } catch (err) {
    client.release();
    throw err;
  }
}

/** Освобождает lock цикла (best-effort; соединение возвращается в пул). */
export function releaseCycleLock(client: PoolClient, cycleName: string): void {
  void client
    .query("SELECT pg_advisory_unlock(hashtext($1))", [`worker:${cycleName}`])
    .catch(() => {})
    .finally(() => client.release());
}
