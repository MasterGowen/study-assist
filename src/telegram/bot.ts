/**
 * src/telegram/bot.ts — TelegramAdapter (F2-3, §3.2, ADR-011).
 *
 * Bot API (https://core.telegram.org/bots/api): long polling getUpdates
 * (timeout=30 c) + sendMessage (text + inline_keyboard) +
 * answerCallbackQuery. `baseUrl` переопределяется для локального
 * эмьюлейтора в тестах (критерий F2-3 №2).
 *
 * Линковка пользователей — handlers.onStart (/start) и CLI
 * scripts/link-telegram.ts (users.telegram_user_id).
 *
 * Ошибки: TelegramError со status HTTP; 429 (flood) — retry_after из
 * parameters; 401/403 (битый токен) — polling останавливается
 * (повторный старт бессмысленен).
 */
import type { InlineKeyboard } from "./inline.js";

export interface CallbackQuery {
  id: string;
  from: { id: number; first_name?: string; username?: string };
  data?: string;
  message?: { message_id: number; chat: { id: number } };
}

export interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; first_name?: string; username?: string };
    text?: string;
  };
  callback_query?: CallbackQuery;
}

export interface TelegramHandlers {
  /** /start: линковка chatId -> bootstrap-пользователь. Возвращает текст ответа. */
  onStart?: (chatId: number) => Promise<string>;
  /** /status: сводка StatusService (F2-5). Возвращает текст ответа. */
  onStatus?: () => Promise<string>;
  /**
   * F3-1: клиентские команды (/today, /tasks, /add, /sources, /status).
   * Возвращает текст ответа.
   */
  onCommand?: (command: string, args: string[], chatId: number) => Promise<string>;
  /** callback_query: возврат — description для answerCallbackQuery. */
  onCallbackQuery?: (q: CallbackQuery) => Promise<string | void>;
}

export class TelegramError extends Error {
  constructor(
    public status: number,
    description: string,
    public retryAfterMs?: number,
  ) {
    super(`telegram ${status}: ${description}`);
    this.name = "TelegramError";
  }
}

interface TgDeps {
  token: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  handlers?: TelegramHandlers;
  log?: (msg: string) => void;
  /** Пауза между опросами, когда getUpdates вернул пусто (молоток по API). */
  pollIntervalMs?: number;
}

const DEFAULT_BASE_URL = "https://api.telegram.org";

export class TelegramAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private offset = 0;
  private stopped = false;
  private loopPromise: Promise<void> | null = null;

  constructor(private readonly deps: TgDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.baseUrl = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  private api(method: string, body?: unknown): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}/bot${this.deps.token}/${method}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Отправка текста (+ inline-клавиатура). Ошибка -> TelegramError. */
  async sendMessage(chatId: number, text: string, inlineKeyboard?: InlineKeyboard | null): Promise<void> {
    await this.requestOk("sendMessage", {
      chat_id: chatId,
      text,
      ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
    });
  }

  /** Ответ на callback_query (spinner у пользователя). */
  async answerCallbackQuery(callbackId: string, description: string): Promise<void> {
    await this.requestOk("answerCallbackQuery", { callback_query_id: callbackId, text: description });
  }

  private async requestOk(method: string, body: Record<string, unknown>): Promise<void> {
    let res: Response;
    try {
      res = await this.api(method, body);
    } catch (err) {
      throw new TelegramError(0, err instanceof Error ? err.message : String(err));
    }
    const out = (await res.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
      parameters?: { retry_after?: number };
    } | null;
    if (!res.ok || out?.ok === false) {
      const desc = out?.description ?? `HTTP ${res.status}`;
      throw new TelegramError(res.status, desc, out?.parameters?.retry_after ? out.parameters.retry_after * 1000 : undefined);
    }
  }

  // ============================== polling ==============================

  startPolling(): void {
    if (this.loopPromise) return;
    this.stopped = false;
    this.log("telegram: polling started");
    this.loopPromise = this.loop();
  }

  /** Остановка между итерациями; возвращает, когда цикл завершился. */
  stopPolling(): Promise<void> {
    this.stopped = true;
    const p = this.loopPromise;
    this.loopPromise = null;
    return p ?? Promise.resolve();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      let slept = 0;
      try {
        const updates = await this.getUpdates();
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.handleUpdate(u);
        }
      } catch (err) {
        if (err instanceof TelegramError && (err.status === 401 || err.status === 403)) {
          this.log(`telegram: ${err.status} (invalid token?) — polling stopped`);
          return;
        }
        // 429 flood / сеть: respect retry_after, иначе пауза 30 c
        if (err instanceof TelegramError && err.status === 429 && err.retryAfterMs) {
          slept = err.retryAfterMs;
          await this.sleep(slept);
        }
        this.log(`telegram polling: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (this.stopped) return;
      if (slept === 0) await this.sleep(this.deps.pollIntervalMs ?? 500);
    }
  }

  private async getUpdates(): Promise<TgUpdate[]> {
    const q = `offset=${this.offset}&timeout=30&allowed_updates=${encodeURIComponent(JSON.stringify(["message", "callback_query"]))}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/bot${this.deps.token}/getUpdates?${q}`, { method: "GET" });
    } catch (err) {
      throw new TelegramError(0, err instanceof Error ? err.message : String(err));
    }
    const out = (await res.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
      parameters?: { retry_after?: number };
      result?: TgUpdate[];
    } | null;
    if (!res.ok || out?.ok === false) {
      const desc = out?.description ?? `HTTP ${res.status}`;
      throw new TelegramError(res.status, desc, out?.parameters?.retry_after ? out.parameters.retry_after * 1000 : undefined);
    }
    return out?.result ?? [];
  }

  private static readonly HELP =
    "Команды: /today (повестка дня), /tasks [дата] (задания), " +
    "/add <текст задания> (создать), /sources (источники), /status (сводка), /start (линковка).";

  private async handleUpdate(u: TgUpdate): Promise<void> {
    const h = this.deps.handlers;
    try {
      if (u.message?.text === "/start" && u.message.chat) {
        const reply = (await h?.onStart?.(u.message.chat.id)) ?? "Готово";
        await this.sendMessage(u.message.chat.id, reply);
        return;
      }
      if (u.message?.text && u.message.chat && u.message.text.startsWith("/")) {
        const [cmd = "", ...args] = u.message.text.split(/\s+/);
        if (cmd === "/status") {
          const reply = (await h?.onStatus?.()) ?? "Нет данных";
          await this.sendMessage(u.message.chat.id, reply);
          return;
        }
        const reply = (await h?.onCommand?.(cmd, args, u.message.chat.id)) ?? TelegramAdapter.HELP;
        await this.sendMessage(u.message.chat.id, reply);
        return;
      }
      if (u.callback_query) {
        const desc = (await h?.onCallbackQuery?.(u.callback_query)) ?? "ok";
        await this.answerCallbackQuery(u.callback_query.id, desc);
      }
    } catch (err) {
      this.log(`telegram: handleUpdate failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private log(msg: string): void {
    this.deps.log?.(`[telegram] ${msg}`);
  }
}
