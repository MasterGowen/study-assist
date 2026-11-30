/**
 * src/db/pool.ts — пул соединений PostgreSQL (tech spec §7: DATABASE_URL).
 */
import { Pool } from "pg";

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
