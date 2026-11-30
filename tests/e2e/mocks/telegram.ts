/**
 * tests/e2e/mocks/telegram.ts — F4-1: мок Telegram Bot API (getUpdates /
 * sendMessage / answerCallbackQuery), как в tests/integration/delivery.test.ts.
 *
 * getUpdates отвечает СРАЗУ (без long-poll-выжидания) — цикл поллинга
 * бота оборачивается быстро, инъекции (callback_query, /start) попадают
 * в обработчик за секунды. sentMessages/answeredCallbacks — аудит
 * доставки (инлайн-кнопки подтверждений, дайджесты, алерты).
 *
 * Деградация: setChatFail400 (перманентный сбой чата -> failed+повторы+
 * алерт) и flood 429 (retry_after -> pending-повтор).
 */
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface TgSent {
  chat_id: number;
  text: string;
  reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> };
}

interface TgUpdate {
  update_id: number;
  message?: { message_id: number; chat: { id: number; first_name?: string }; text?: string };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } };
}

export interface MockTelegram {
  /** Базовый URL Bot API (http://127.0.0.1:port) — в cfg.telegramBaseUrl. */
  url: string;
  sentMessages: TgSent[];
  answeredCallbacks: Array<{ callback_query_id: string; text?: string }>;
  /** Пользовательское сообщение боту (update -> боту на getUpdates). */
  sendUserMessage(chatId: number, text: string): void;
  /** Нажатие инлайн-кнопки (callback_query -> боту). */
  sendCallbackQuery(callbackId: string, data: string): void;
  /** true -> sendMessage для chatId отвечает 400 (сбой доставки). */
  setChatFail400(chatId: number): void;
  /** true -> sendMessage для chatId отвечает 429 (flood, retry_after). */
  setFlood429(chatId: number): void;
  /** true -> ЛЮБЫЙ запрос Bot API получает 500 (провайдер down). */
  setAllFail500(down: boolean): void;
  /** Все callback_data, виденные в sentMessages (поиск кнопок). */
  inlineCallbacks(): string[];
  stop(): Promise<void>;
}

export async function createMockTelegram(): Promise<MockTelegram> {
  const sentMessages: TgSent[] = [];
  const answeredCallbacks: Array<{ callback_query_id: string; text?: string }> = [];
  let pending: TgUpdate[] = [];
  let nextUpdate = 1;
  let failChat = 0;
  let floodChat = 0;
  let allFail500 = false;

  const server: Server = httpCreateServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (allFail500) {
        res.writeHead(500);
        res.end("telegram provider down (e2e mock)");
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const body = data ? (JSON.parse(data) as Record<string, unknown>) : undefined;
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname.endsWith("/getUpdates")) {
        const updates = pending;
        pending = [];
        if (process.env.MOCK_TG_DEBUG) console.log(`[mock-tg] getUpdates offset=${url.searchParams.get("offset")} -> ${updates.length} updates`);
        send(200, { ok: true, result: updates });
        return;
      }
      if (url.pathname.endsWith("/sendMessage")) {
        if (body && failChat !== 0 && body.chat_id === failChat) {
          send(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
          return;
        }
        if (body && floodChat !== 0 && body.chat_id === floodChat) {
          send(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } });
          return;
        }
        if (body) sentMessages.push(body as unknown as TgSent);
        send(200, { ok: true, result: { message_id: sentMessages.length, chat: { id: body?.chat_id ?? 0 } } });
        return;
      }
      if (url.pathname.endsWith("/answerCallbackQuery")) {
        if (body) answeredCallbacks.push({ callback_query_id: String(body.callback_query_id), text: body.text ? String(body.text) : undefined });
        send(200, { ok: true, result: true });
        return;
      }
      send(404, { ok: false, error_code: 404, description: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;

  const inlineCallbacks = (): string[] => {
    const out: string[] = [];
    for (const m of sentMessages) {
      for (const row of m.reply_markup?.inline_keyboard ?? []) {
        for (const b of row) out.push(b.callback_data);
      }
    }
    return out;
  };

  return {
    url: `http://127.0.0.1:${port}`,
    sentMessages,
    answeredCallbacks,
    sendUserMessage: (chatId: number, text: string): void => {
      pending.push({ update_id: nextUpdate++, message: { message_id: nextUpdate, chat: { id: chatId }, text } });
    },
    sendCallbackQuery: (callbackId: string, data: string): void => {
      pending.push({
        update_id: nextUpdate++,
        callback_query: { id: callbackId, from: { id: 1 }, data, message: { message_id: 1, chat: { id: 0 } } },
      });
    },
    setChatFail400: (chatId: number): void => {
      failChat = chatId;
    },
    setFlood429: (chatId: number): void => {
      floodChat = chatId;
    },
    setAllFail500: (down: boolean): void => {
      allFail500 = down;
    },
    inlineCallbacks,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}
