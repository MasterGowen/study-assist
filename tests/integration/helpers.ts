/**
 * tests/integration/helpers.ts — общий пул к тестовой БД (postgres:16 из compose).
 *
 * Тесты предполагают, что миграции уже накатаны (`npm run migrate`) —
 * schema.smoke.test.ts проверяет именно результат накатки на ЧИСТОЙ базе.
 * Изоляция: каждый тест создаёт собственные fixtures со случайными id
 * и удаляет их (каскадно через users) в cleanup.
 */
import { DatabaseError, Pool, type QueryResult } from "pg";
import "dotenv/config";
import { randomUUID } from "node:crypto";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study";

export const testPool = new Pool({ connectionString: DATABASE_URL, max: 4 });

export async function query(text: string, params?: unknown[]): Promise<QueryResult> {
  return testPool.query(text, params as never[]);
}

/** Фикстура: новый пользователь (корень каскада для остального теста). */
export async function createTestUser(name?: string): Promise<{ id: string; displayName: string }> {
  const id = randomUUID();
  const displayName = name ?? `test-${randomUUID().slice(0, 8)}`;
  await query(
    "INSERT INTO users (id, display_name, timezone, locale) VALUES ($1, $2, 'Europe/Moscow', 'ru')",
    [id, displayName],
  );
  return { id, displayName };
}

/** Удалить пользователя и всё его (каскадное) содержимое. */
export async function dropTestUser(userId: string): Promise<void> {
  await query("DELETE FROM users WHERE id = $1", [userId]);
}

/** Код ошибки уникальности Postgres. */
export const PG_UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof DatabaseError && err.code === PG_UNIQUE_VIOLATION;
}

/** Первая строка результата (бросает, если пуст — защита от тихих regress). */
export function singleRow<R extends Record<string, unknown>>(res: QueryResult<R>): R {
  const row = res.rows[0];
  if (!row) throw new Error("expected at least one row, got 0");
  return row;
}
