/**
 * src/telegram/handlers.ts — коллбэки Telegram-бота (F2-3, F3-1).
 *
 * /start — линковка: users.telegram_user_id = chatId (персональный
 * инстанс, §6: bootstrap-пользователь один; повторный /start из другого
 * чата — перелинковка, CLI link-telegram — то же самое).
 *
 * F3-1 (бот как клиент): команды — прямые вызовы сервисов
 * (HTTP-роуты не задействуются, auth-контекст = bootstrap-пользователь):
 *   /today — повестка дня (CalendarService.dayAgenda, TZ пользователя);
 *   /tasks [дата] — открытые задания + overdue-флаг (listAssignments);
 *   /add <текст> — задание: parseAddText (LLM generate с деградацией на
 *      локальный парсер) -> AssignmentService.create (авто-напоминание
 *      — хук F2-4);
 *   /sources — источники + состояние (StatusService.agentStatus);
 *   /status — сводка StatusService (F2-5, формат formatStatusText).
 *
 * callback 'scraped:<item_id>:(import|ignore)' — те же решения, что
 * POST /v1/scraped/:id (F2-2): ImportService.confirm. Ошибки (404/409)
 * — человекочитаемый ответ вместо падения polling.
 */
import { ApiError } from "../api/http.js";
import { getFirstUser, getUserTimezone, setTelegramUserId } from "../db/users.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { listAgentFeatures } from "../db/features.js";
import { listAssignments } from "../db/assignments.js";
import { logAgentAction } from "../db/audit.js";
import type { ImportService, ScrapeDecision } from "../services/monitoring/import.js";
import { CalendarService, type AgendaItem } from "../services/calendar.js";
import { AssignmentService } from "../services/assignments.js";
import { StatusService, formatStatusText } from "../services/status.js";
import type { LLMAdapter } from "../llm/adapter.js";
import { parseAddText, parseDateArg } from "./parse.js";
import { dateStrOf } from "../core/timezones.js";
import type { CallbackQuery, TelegramHandlers } from "./bot.js";

const SCRAPED_CB = /^scraped:([0-9a-fA-F-]{36}):(import|ignore)$/;

export interface TelegramHandlerDeps {
  importService: ImportService;
  /** /status (F2-5): сводка StatusService; по умолчанию создаётся. */
  statusService?: StatusService;
  /** F3-1: повестка дня; по умолчанию создаётся. */
  calendar?: CalendarService;
  /** F3-1: /add; по умолчанию создаётся. */
  assignments?: AssignmentService;
  /** F3-1: /add-парсинг через LLM; null/отсутствует — только локальный парсер. */
  llm?: LLMAdapter | null;
  log?: (msg: string) => void;
}

/** Время HH:MM в TZ (node full-icu). */
function fmtTime(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(d);
}
/** DD.MM в TZ. */
function fmtDay(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "2-digit", month: "2-digit" }).format(d);
}
/** Строка повестки: время (или «весь день») + заголовок + место + overdue. */
function agendaLine(it: AgendaItem, tz: string): string {
  const when = it.all_day ? "весь день" : `${fmtTime(new Date(it.starts_at), tz)}${it.ends_at ? "–" + fmtTime(new Date(it.ends_at), tz) : ""}`;
  const parts = [when, it.title];
  if (it.location) parts.push(it.location);
  return parts.join(" — ") + (it.overdue ? " [Просрочено]" : "");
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
    // F3-1: клиентские команды (прямые вызовы сервисов)
    onCommand: async (cmd: string, args: string[], chatId: number): Promise<string> => {
      const user = await getFirstUser();
      if (!user) return "Bootstrap-пользователь не найден";
      const tz = await getUserTimezone(undefined, user.id);
      const now = new Date();
      try {
        switch (cmd) {
          case "/today": {
            const agenda = await (deps.calendar ?? new CalendarService()).dayAgenda(user.id, dateStrOf(now, tz));
            if (agenda.length === 0) return "Повестка на сегодня пуста";
            return ["Повестка " + dateStrOf(now, tz) + ":", ...agenda.map((it) => agendaLine(it, tz))].join("\n");
          }
          case "/tasks": {
            let to: string | undefined;
            if (args.length > 0) {
              const d = parseDateArg(args.join(" "), now, tz);
              if (!d) return "Не понял дату. Пример: /tasks 15.12";
              to = d.toISOString();
            }
            const rows = (await listAssignments(user.id, to ? { to } : {})).filter(
              (r) => r.status === "todo" || r.status === "in_progress",
            );
            if (rows.length === 0) return "Открытых заданий нет";
            const lines = rows.slice(0, 20).map((r) =>
              (r.overdue ? "⚠ " : "• ") + r.title +
              (r.due_at ? " — до " + fmtDay(r.due_at, tz) + " " + fmtTime(r.due_at, tz) : "") +
              (r.status === "in_progress" ? " (в работе)" : ""),
            );
            if (rows.length > 20) lines.push(`…ещё ${rows.length - 20}`);
            return ["Открытые задания:", ...lines].join("\n");
          }
          case "/add": {
            const raw = args.join(" ").trim();
            if (!raw) return "Использование: /add <текст задания [дата]>";
            const agent = await getActiveAgentByUserId(user.id);
            const parsed = await parseAddText(raw, {
              llm: deps.llm && agent ? (p) => deps.llm!.generate("generation", p, { agentId: agent.id }) : undefined,
              now,
              tz,
            });
            if (!parsed.title) return "Не понял название задания";
            const assignments = deps.assignments ?? new AssignmentService();
            const a = await assignments.create(user.id, {
              title: parsed.title,
              due_at: parsed.deadline ? parsed.deadline.toISOString() : null,
              type: "homework",
            });
            if (agent) {
              await logAgentAction({
                agentId: agent.id,
                action: "telegram_task_added",
                entity: { type: "assignment", id: a.id },
                payload: { title: a.title, due_at: a.due_at ? a.due_at.toISOString() : null },
              });
            }
            let tail = "";
            if (parsed.deadline && agent) {
              const feats = Object.fromEntries((await listAgentFeatures(agent.id)).map((r) => [r.feature_key, r.enabled]));
              if (feats["reminders"] === true) tail = " Напоминание создано.";
            }
            return (
              `✅ «${a.title}»` +
              (parsed.deadline ? ` — дедлайн ${fmtDay(parsed.deadline, tz)} ${fmtTime(parsed.deadline, tz)}` : "") +
              tail
            );
          }
          case "/sources": {
            const st = await statusService.agentStatus(user.id);
            if (st.sources.length === 0) return "Источники не настроены (POST /v1/sources)";
            return [
              "Источники:",
              ...st.sources.map((s) =>
                (s.is_enabled ? "" : "⏸ ") + s.title +
                ": " + (s.last_status ?? "ещё не проверялся") +
                (s.silent ? " [молчит]" : ""),
              ),
            ].join("\n");
          }
          default:
            return (
              "Неизвестная команда. Команды: /today, /tasks [дата], /add <текст>, /sources, /status, /start."
            );
        }
      } catch (err) {
        deps.log?.(`telegram: ${cmd} failed: ${err instanceof Error ? err.message : String(err)}`);
        return `Ошибка: ${err instanceof Error ? err.message : String(err)}`;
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
