/**
 * scripts/migrate.ts — минимальный загрузчик SQL-миграций (эквивалент node-pg-migrate,
 * tech spec §6 п.2: «загрузчик миграций как npm-скрипт»).
 *
 * Семантика:
 *  - миграции — файлы migrations/*.sql, порядок = лексикографический (префикс NNNN_);
 *  - каждая миграция применяется в ОДНОЙ транзакции одной командой (ON_ERROR_STOP):
 *    первая ошибка откатывает весь файл, файл не помечается применённым;
 *  - реестр: таблица schema_migrations (имя файла + отметка времени);
 *  - идемпотентно: уже применённые файлы пропускаются;
 *  - выходной код != 0 при любой ошибке.
 *
 * Запуск: npm run migrate  (или: tsx scripts/migrate.ts)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import "dotenv/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "..", "migrations");

const databaseUrl = process.env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study";
const pool = new Pool({ connectionString: databaseUrl });

async function ensureRegistry(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name        text PRIMARY KEY,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )`);
}

async function appliedNames(client: PoolClient): Promise<Set<string>> {
  const res = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
  return new Set(res.rows.map((r) => r.name));
}

async function main(): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const client = await pool.connect();
  try {
    await ensureRegistry(client);
    const done = await appliedNames(client);
    let n = 0;
    let skipped = 0;
    for (const file of files) {
      if (done.has(file)) {
        process.stdout.write(`skip    ${file}\n`);
        skipped += 1;
        continue;
      }
      const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      process.stdout.write(`apply   ${file} ...\n`);
      await client.query("BEGIN");
      try {
        // Одна команда — ON_ERROR_STOP-семантика: ошибка = полный откат файла.
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        process.stdout.write(`ok      ${file}\n`);
        n += 1;
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Seed'ы (tech spec §6 п.3): применяются после миграций, идемпотентны
    // (UPSERT), фиксируются в том же реестре с префиксом seed/.
    const seedsDir = path.resolve(__dirname, "..", "seeds");
    if (existsSync(seedsDir)) {
      for (const file of readdirSync(seedsDir).filter((f) => f.endsWith(".sql")).sort()) {
        const name = `seed:${file}`;
        if (done.has(name)) {
          process.stdout.write(`skip    ${name}\n`);
          continue;
        }
        const sql = readFileSync(path.join(seedsDir, file), "utf8");
        process.stdout.write(`apply   ${name} ...\n`);
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
          await client.query("COMMIT");
          process.stdout.write(`ok      ${name}\n`);
          n += 1;
        } catch (err) {
          await client.query("ROLLBACK");
          throw new Error(`seed ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    process.stdout.write(`migrate: ${n} applied, ${skipped} skipped\n`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(async (err) => {
  process.stderr.write(`migrate: ERROR ${err instanceof Error ? err.message : String(err)}\n`);
  await (pool as { end: () => Promise<void> }).end().catch(() => {});
  process.exitCode = 1;
});
