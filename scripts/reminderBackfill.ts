/**
 * scripts/reminderBackfill.ts — бэкалл-создание напоминаний (F2-4).
 *
 *   npx tsx scripts/reminderBackfill.ts [--force]
 *
 * Однократный прогон: для уже существующих заданий с due_at в будущем
 * создаёт напоминания (remind_at = due_at - offset, default '1 day',
 * channel = default_channels[0]) — только при включённой фиче 'reminders'.
 * Гвард «однократности»: строка agent_actions 'reminders_backfill'
 * (записывается при создании >=1 напоминания). --force — ручной повтор.
 * Тот же прогон вызывается автоматически при первом старте диспетчера
 * (server.ts) — скрипт для явного/повторного запуска.
 */
import { loadConfig } from "../src/config.js";
import { closePool, getPool } from "../src/db/pool.js";
import { runReminderBackfill } from "../src/services/reminders.js";

async function main(): Promise<void> {
  const force = process.argv.includes("--force");
  loadConfig();
  getPool();
  const created = await runReminderBackfill(force);
  console.log(
    created > 0
      ? `reminder backfill: создано напоминаний: ${created}`
      : "reminder backfill: напоминаний не создано (нет кандидатов или уже выполнен)",
  );
  await closePool();
}

main().catch((err) => {
  console.error("reminderBackfill fatal:", err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
