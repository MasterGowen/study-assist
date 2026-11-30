/**
 * tests/e2e/mocks/llm.ts — F4-1: мок LLM (OpenAI-совместимый
 * /v1/chat/completions, как в tests/integration/monitor.test.ts).
 *
 * Два инстанса в сценариях: профиль extraction (извлечение элементов)
 * и профиль generation (план-подстройка + текст дайджеста). Маршрутизация
 * generation-ответа — по маркерам в промпте (не по порядку вызовов):
 * таймерные циклы (1-мин план/дайджест) могут конкурировать с ручными
 * тиками, и «очередной» ответ мог бы уйти не туда.
 *
 * down: 500 (retryable) — LLMAdapter отработает retries и упадёт на
 * деградацию (план=черновик, дайджест=шаблон, extract=без элементов).
 */
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockLlm {
  /** Базовый URL (http://127.0.0.1:port) — в profile.baseUrl + "/v1". */
  url: string;
  /** Содержимое для план-подстройки (маркер в промпте: moves/explanations). */
  setPlanRefine(content: string): void;
  /**
   * Содержимое для ВСЕХ остальных запросов (извлечение элементов,
   * дайджест-текст): маршрутизация не по порядку, а по маркерам —
   * таймерные циклы не сбивают очередность.
   */
  setContent(content: string): void;
  /** true -> 500 на любой запрос (деградация). */
  setDown(down: boolean): void;
  /** Сколько запросов получено (аудит LLM-вызовов). */
  calls(): number;
  stop(): Promise<void>;
}

const PLAN_MARKERS = ["explanations", "moves"];

export async function createMockLlm(): Promise<MockLlm> {
  let planRefine = JSON.stringify({ moves: [], skips: [], merges: [], explanations: [] });
  let content = "[]";
  let down = false;
  let calls = 0;

  const server: Server = httpCreateServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      calls++;
      if (down) {
        res.writeHead(500);
        res.end("llm down (e2e mock)");
        return;
      }
      let reply: string;
      try {
        const body = data ? (JSON.parse(data) as { messages?: Array<{ content?: string }> }) : {};
        const prompt = body.messages?.[body.messages.length - 1]?.content ?? "";
        if (PLAN_MARKERS.some((m) => prompt.includes(m))) reply = planRefine;
        else reply = content;
      } catch {
        reply = planRefine;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-e2e",
          model: "mock-e2e",
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    setPlanRefine: (c: string) => (planRefine = c),
    setContent: (c: string) => (content = c),
    setDown: (d: boolean) => (down = d),
    calls: () => calls,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}
