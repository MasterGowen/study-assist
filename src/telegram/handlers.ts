/**
 * src/telegram/handlers.ts — коллбэки Telegram-бота (F2-3).
 *
 * /start — линковка: users.telegram_user_id = chatId (персональный
 * инстанс, §6: bootstrap-пользователь один; повторный /start из другого
 * чата — перелинковка, CLI link-telegram — то же самое).
 *
 * /status — сводка StatusService (F2-5, тот же контракт, что
 * GET /v1/status; текст — formatStatusText).
 *
 * callback 'scraped:<item_id>:(import|ignore)' — те же решения, что
 * POST /v1/scraped/:id (F2-2): ImportService.confirm. Ошибки (404/409)
 * — человекочитаемый ответ вместо падения polling.
 */
import { ApiError } from "../api/http.js";
import { getFirstUser, setTelegramUserId } from "../db/users.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { logAgentAction } from "../db/audit.js";
import type { ImportService, ScrapeDecision } from "../services/monitoring/import.js";
import { StatusService, formatStatusText } from "../services/status.js";
import type { CallbackQuery, TelegramHandlers } from "./bot.js";

const SCRAPED_CB = /^scraped:([0-9a-fA-F-]{36}):(import|ignore)$/;

export interface TelegramHandlerDeps {
  importService: ImportService;
  /** /status (F2-5): сводка StatusService; по умолчанию создаётся. */
  statusService?: StatusService;
  log?: (msg: string) => void;
}

export function createTelegramHandlers(deps: TelegramHandlerDeps): TelegramHandlers {
  const statusService = deps.statusService ?? new StatusService();
  return {
    onStatus: async () => {
      const user = await getFirstUser();
      if (!user) return "Bootstrap-пользователь не найден";
      try {
        return formatStatusText(await statusService.agentStatus(user.id));
      } catch (err) {
        deps.log?.(`telegram: /status failed: ${err instanceof Error ? err.message : String(err)}`);
        return `Ошибка статуса: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
    onStart: async (chatId: number) => {
      const user = await getFirstUser();
      if (!user) return "Сначала запустите bootstrap (npm run start)";
      await setTelegramUserId(user.id, chatId);
      const agent = await getActiveAgentByUserId(user.id);
      if (agent) {
        await logAgentAction({
          agentId: agent.id,
          action: "telegram_linked",
          entity: { type: "user", id: user.id },
          payload: { chat_id: chatId },
        });
      }
      return `Готово: чат ${chatId} привязан к study-assist. Кнопки под уведомлениями — подтверждение элементов.`;
    },

    onCallbackQuery: async (q: CallbackQuery) => {
      const m = SCRAPED_CB.exec(q.data ?? "");
      if (!m) return "Неизвестная команда";
      const user = await getFirstUser();
      if (!user) return "Bootstrap-пользователь не найден";
      const itemId = m[1]!;
      const decision = m[2] as ScrapeDecision;
      try {
        await deps.importService.confirm(user.id, itemId, decision);
        return decision === "import" ? "✅ Импортировано" : "🗑️ Пропущено";
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) return "Уже обработано";
        if (err instanceof ApiError && err.status === 404) return "Элемент не найден";
        deps.log?.(`telegram: callback failed: ${err instanceof Error ? err.message : String(err)}`);
        return `Ошибка: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
