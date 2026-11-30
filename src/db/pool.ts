/**
 * src/db/pool.ts — пул соединений PostgreSQL (tech spec §7: DATABASE_URL).
 */
import { Pool, type PoolClient } from "pg";

let pool: Pool | null = null;

export function getPool(
  connectionString: string = process.env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study",
): Pool {
  if (!pool) {
    pool = new Pool({ connectionString, max: 10 });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * Запуск fn в одной транзакции (COMMIT/ROLLBACK сам). Используется там,
 * где атомарность обязательна: bootstrap, create задания + subtasks + progress,
 * transition (SELECT FOR UPDATE), reconcile-циклы.
 */
export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
