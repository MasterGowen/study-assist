/**
 * scripts/link-telegram.ts — линковка Telegram-чата (F2-3).
 *
 *   npx tsx scripts/link-telegram.ts <chatId>
 *
 * users.telegram_user_id = chatId (bootstrap-пользователь; персональный
 * инстанс §6). Альтернатива: /start в боте (тот же эффект). chatId видно
 * в @userinfobot / @getidsbot, либо в update-ссылке.
 */
import { loadConfig } from "../src/config.js";
import { getPool, closePool } from "../src/db/pool.js";
import { getFirstUser, setTelegramUserId } from "../src/db/users.js";

async function main(): Promise<void> {
  const raw = process.argv[2];
  const chatId = Number.parseInt(raw ?? "", 10);
  if (raw === undefined || !Number.isSafeInteger(chatId) || chatId === 0) {
    console.error("usage: npx tsx scripts/link-telegram.ts <chatId>");
    process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();
  getPool();
  const user = await getFirstUser();
  if (!user) {
    console.error("link-telegram: bootstrap-пользователь не найден (запустите npm run start один раз)");
    process.exitCode = 1;
    return;
  }
  await setTelegramUserId(user.id, chatId);
  console.log(`linked: user ${user.id} <-> telegram chat ${chatId}`);
  await closePool();
}

main().catch((err) => {
  console.error("link-telegram fatal:", err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
