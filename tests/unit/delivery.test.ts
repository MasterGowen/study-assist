/**
 * tests/unit/delivery.test.ts — F2-3 (unit):
 *  - outbox-политика: isTransientDeliveryError (429/5xx/сеть -> повтор,
 *    прочий 4xx -> permanent);
 *  - inline/text по payload (callback_data 'scraped:<id>:(import|ignore)');
 *  - WebChannel: push только открытым сокетам, add/remove/closeAll;
 *  - TelegramAdapter: sendMessage (URL, body, reply_markup), ошибки
 *    Bot API (429 retry_after, 400), сеть -> TelegramError(0),
 *    polling: /start -> onStart (критерий F2-3 №2, mock-уровень).
 */
import { describe, expect, it, vi } from "vitest";
import { isTransientDeliveryError, Outbox } from "../../src/services/delivery/outbox.js";
import { WebChannel } from "../../src/services/delivery/webChannel.js";
import { inlineForPayload, textForPayload } from "../../src/telegram/inline.js";
import { TelegramAdapter, TelegramError } from "../../src/telegram/bot.js";
import { WebSocket } from "ws";

// ============================ outbox-политика ============================

describe("isTransientDeliveryError (повтор vs permanent)", () => {
  it("429 (flood) -> повтор", () => {
    expect(isTransientDeliveryError(new TelegramError(429, "flood"))).toBe(true);
  });
  it("5xx -> повтор", () => {
    expect(isTransientDeliveryError(new TelegramError(503, "unavailable"))).toBe(true);
  });
  it("сеть (status 0) -> повтор", () => {
    expect(isTransientDeliveryError(new TelegramError(0, "ECONNRESET"))).toBe(true);
  });
  it("прочий 4xx (400/401/404) -> permanent", () => {
    expect(isTransientDeliveryError(new TelegramError(400, "chat not found"))).toBe(false);
    expect(isTransientDeliveryError(new TelegramError(401, "unauthorized"))).toBe(false);
  });
  it("не-Telegram ошибки (сеть и пр.) -> повтор", () => {
    expect(isTransientDeliveryError(new Error("socket hang up"))).toBe(true);
  });
});

// ============================ inline / text ============================

describe("inlineForPayload / textForPayload", () => {
  it("scraped_item: две кнопки, callback_data 'scraped:<id>:(import|ignore)'", () => {
    const kb = inlineForPayload({ type: "scraped_item", item_id: "abc-123", title: "ДЗ" });
    expect(kb).toEqual([
      [
        { text: "✅ Импорт", callback_data: "scraped:abc-123:import" },
        { text: "❌ Игнор", callback_data: "scraped:abc-123:ignore" },
      ],
    ]);
  });
  it("source_silent / прочий payload -> без кнопок (null)", () => {
    expect(inlineForPayload({ type: "source_silent", title: "x" })).toBeNull();
    expect(inlineForPayload({ type: "scraped_item" })).toBeNull(); // нет item_id
    expect(inlineForPayload({})).toBeNull();
  });
  it("textForPayload: заголовок источника и типа присутствуют", () => {
    const t = textForPayload({
      type: "scraped_item",
      title: "ДЗ №3",
      source_title: "Кафедра",
      item_kind: "assignment",
      confidence: 0.85,
    });
    expect(t).toContain("ДЗ №3");
    expect(t).toContain("Кафедра");
    expect(t).toContain("assignment");
  });
});

// ============================ WebChannel ============================

function fakeWs(readyState: number): { readyState: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  return { readyState, send: vi.fn(), close: vi.fn() };
}

describe("WebChannel", () => {
  it("push доставляет только открытым сокетам (OPEN=1)", () => {
    const ch = new WebChannel();
    const open = fakeWs(WebSocket.OPEN);
    const closed = fakeWs(WebSocket.CLOSED);
    ch.add("u1", open as unknown as WebSocket);
    ch.add("u1", closed as unknown as WebSocket);
    ch.push("u1", "notification", { id: 1 });
    expect(open.send).toHaveBeenCalledTimes(1);
    const msg = JSON.parse(String(open.send.mock.calls[0]![0])) as { event: string; data: { id: number }; ts: string };
    expect(msg.event).toBe("notification");
    expect(msg.data).toEqual({ id: 1 });
    expect(typeof msg.ts).toBe("string");
    expect(closed.send).not.toHaveBeenCalled();
  });
  it("push чужому userId и пустому каналу — без ошибок", () => {
    const ch = new WebChannel();
    expect(() => ch.push("nobody", "x", {})).not.toThrow();
  });
  it("remove/closeAll очищают реестр", () => {
    const ch = new WebChannel();
    const ws = fakeWs(WebSocket.OPEN);
    ch.add("u1", ws as unknown as WebSocket);
    expect(ch.connectedCount("u1")).toBe(1);
    ch.remove("u1", ws as unknown as WebSocket);
    expect(ch.connectedCount("u1")).toBe(0);
    ch.add("u2", ws as unknown as WebSocket);
    ch.closeAll();
    expect(ch.connectedCount("u2")).toBe(0);
  });
});

// ============================ TelegramAdapter ============================

function mockTelegram(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    const r = responses.shift();
    if (!r) return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const ok = (payload: unknown) =>
  new Response(JSON.stringify({ ok: true, result: payload }), { status: 200, headers: { "content-type": "application/json" } });

describe("TelegramAdapter", () => {
  it("sendMessage: URL bot<token>/sendMessage, body chat_id+text+inline", async () => {
    const { fetchImpl, calls } = mockTelegram([ok({ message_id: 1 })]);
    const ad = new TelegramAdapter({ token: "T", baseUrl: "http://tg.test", fetchImpl });
    await ad.sendMessage(42, "привет", [[{ text: "ОК", callback_data: "x" }]]);
    expect(calls[0]!.url).toBe("http://tg.test/botT/sendMessage");
    expect(calls[0]!.body).toEqual({
      chat_id: 42,
      text: "привет",
      reply_markup: { inline_keyboard: [[{ text: "ОК", callback_data: "x" }]] },
    });
  });

  it("429 flood: TelegramError c retryAfterMs из parameters.retry_after", async () => {
    const { fetchImpl } = mockTelegram([
      new Response(
        JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    ]);
    const ad = new TelegramAdapter({ token: "T", baseUrl: "http://tg.test", fetchImpl });
    await expect(ad.sendMessage(1, "x")).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 3000,
    });
  });

  it("400 (чата нет): TelegramError(400) без retry", async () => {
    const { fetchImpl } = mockTelegram([
      new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ]);
    const ad = new TelegramAdapter({ token: "T", baseUrl: "http://tg.test", fetchImpl });
    await expect(ad.sendMessage(1, "x")).rejects.toMatchObject({ status: 400, message: /chat not found/ });
  });

  it("сетевой сбой: TelegramError(0)", async () => {
    const { fetchImpl } = mockTelegram([new Error("ECONNRESET")]);
    const ad = new TelegramAdapter({ token: "T", baseUrl: "http://tg.test", fetchImpl });
    await expect(ad.sendMessage(1, "x")).rejects.toMatchObject({ status: 0 });
  });

  it("polling: /start -> onStart(chatId) + ответ ботом (критерий №2, mock-уровень)", async () => {
    const { fetchImpl } = mockTelegram([
      ok([{ update_id: 7, message: { message_id: 1, chat: { id: 555 }, text: "/start" } }]),
    ]);
    const started: number[] = [];
    const ad = new TelegramAdapter({
      token: "T",
      baseUrl: "http://tg.test",
      fetchImpl,
      // реальный sleep: без него тесный цикл затащит mock-массив (OOM)
      handlers: { onStart: async (chatId) => { started.push(chatId); return "linked"; } },
    });
    ad.startPolling();
    await new Promise((r) => setTimeout(r, 100));
    const stop = ad.stopPolling();
    expect(started).toEqual([555]);
    await stop;
  });
});

describe("Outbox (сборка)", () => {
  it("createDeliveryStack-зависимости: Outbox принимает webChannel (+telegram opt)", () => {
    const outbox = new Outbox({ webChannel: new WebChannel() });
    expect(outbox).toBeInstanceOf(Outbox);
  });
});
