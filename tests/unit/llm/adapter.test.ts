/**
 * tests/unit/llm/adapter.test.ts — LLMAdapter против мок-сервера
 * OpenAI-compatible (критерии приёмки F1-1).
 *
 * Сценарии (spec F1-1 ✅): успешный вызов; таймаут (ретраи + TimeoutError);
 * 429 с ретраем (Retry-After); не-JSON-ответ -> InvalidResponse без ретрая;
 * 500 с ретраем; 401 без ретрая; лимиты токенов (max_tokens/temperature в
 * теле); переопределение профиля в agents.settings подхватывается БЕЗ
 * рестарта ENV (разрешение на каждый вызов).
 *
 * Аудит: каждая попытка -> entry (инжект-коллектор, без БД).
 */
import { describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { LLMAdapter, type LlmCallAuditEntry } from "../../../src/llm/adapter.js";
import { AuthError, InvalidResponse, RateLimitError, TimeoutError } from "../../../src/llm/errors.js";
import type { AppConfig } from "../../../src/config.js";
import { testConfig } from "../../integration/config.js";

interface MockHttp {
  port: number;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function startMock(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<MockHttp> {
  const requests: MockHttp["requests"] = [];
  const server: Server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      requests.push({ url: req.url ?? "/", body: data ? JSON.parse(data) : {} });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function jsonResponse(res: ServerResponse, obj: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

const okBody = (content: string, model = "mock-model") => ({
  id: "cmpl-1",
  model,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
});

const AGENT_ID = "11111111-2222-3333-4444-555555555555";

/**
 * cfgOverrides: статичные поля AppConfig ИЛИ фабрика (mockBase -> поля),
 * чтобы указать ENV baseUrl на мок (ENV-пути).
 */
type CfgOverrides = Partial<AppConfig> | ((mockBase: string) => Partial<AppConfig>);

async function withMock(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (mock: MockHttp, audits: LlmCallAuditEntry[], adapter: LLMAdapter) => Promise<void>,
  cfgOverrides: CfgOverrides = {},
): Promise<void> {
  const mock = await startMock(handler);
  const audits: LlmCallAuditEntry[] = [];
  const overrides = typeof cfgOverrides === "function" ? cfgOverrides(`http://127.0.0.1:${mock.port}/v1`) : cfgOverrides;
  const adapter = new LLMAdapter({
    cfg: testConfig(overrides),
    audit: (e) => {
      audits.push(e);
    },
    retryBaseMs: 5,
  });
  try {
    await fn(mock, audits, adapter);
  } finally {
    await mock.close();
  }
}

const ENV_TO_MOCK: Record<string, CfgOverrides> = {
  generation: (base: string) => ({
    llmGeneration: { baseUrl: base, apiKey: "k", model: "test-model", maxTokens: 100, timeoutMs: 1000 },
  }),
  extraction: (base: string) => ({
    llmExtraction: { baseUrl: base, apiKey: "k", model: "test-model", maxTokens: 100, timeoutMs: 1000 },
  }),
};

describe("LLMAdapter: успешные вызовы", () => {
  it("generate: 200 -> content; аудит 1 попытки, ok=true, токены из usage", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, okBody("привет, мир")),
      async (mock, audits, adapter) => {
        const text = await adapter.generate("generation", "привет", { agentId: AGENT_ID, agentSettings: {} });
        expect(text).toBe("привет, мир");
        expect(mock.requests).toHaveLength(1);
        expect(mock.requests[0]!.url).toBe("/v1/chat/completions");
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          profile: "generation",
          model: "mock-model",
          tokens_in: 42,
          tokens_out: 7,
          ok: true,
          attempt: 1,
        });
      },
      ENV_TO_MOCK.generation,
    );
  });

  it("extract: JSON-ответ парсится; markdown-ограждения допускаются", async () => {
    let call = 0;
    await withMock(
      (_req, res) => {
        call += 1;
        if (call === 1) jsonResponse(res, okBody('```json\n[{"title":"контрольная","deadline":"2026-12-01"}]\n```'));
        else jsonResponse(res, okBody('[{"title":"эссе","confidence":0.8}]'));
      },
      async (_mock, audits, adapter) => {
        const items = (await adapter.extract("extraction", "текст", { agentId: AGENT_ID, agentSettings: {} })) as Array<{ title: string }>;
        expect(items[0]?.title).toBe("контрольная");
        const items2 = (await adapter.extract("extraction", "текст", { agentId: AGENT_ID, agentSettings: {} })) as Array<{ title: string }>;
        expect(items2[0]?.title).toBe("эссе");
        expect(audits).toHaveLength(2);
        expect(audits.every((a) => a.profile === "extraction")).toBe(true);
      },
      ENV_TO_MOCK.extraction,
    );
  });
});

describe("LLMAdapter: таймаут и ретраи", () => {
  it("таймаут: TimeoutError после 3 попыток; каждая попытка в аудите (ok=false)", async () => {
    await withMock(
      (_req, res) => {
        // отвечает позже, чем таймаут профиля (150 мс из settings)
        setTimeout(() => jsonResponse(res, okBody("поздно")), 800);
      },
      async (_mock, audits, adapter) => {
        await expect(
          adapter.generate("generation", "x", {
            agentId: AGENT_ID,
            // timeout_ms переопределён в settings — без рестарта ENV
            agentSettings: { llm: { generation: { timeout_ms: 150 } } },
          }),
        ).rejects.toBeInstanceOf(TimeoutError);
        expect(audits).toHaveLength(3);
        expect(audits.every((a) => a.ok === false)).toBe(true);
        expect(audits.map((a) => a.attempt)).toEqual([1, 2, 3]);
      },
      ENV_TO_MOCK.generation,
    );
  });

  it("500,500,200: ServerError ретраится, третий вызов успешен", async () => {
    let call = 0;
    await withMock(
      (_req, res) => {
        call += 1;
        if (call <= 2) jsonResponse(res, { error: { message: "boom" } }, 500);
        else jsonResponse(res, okBody("ок"));
      },
      async (_mock, audits, adapter) => {
        const text = await adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: {} });
        expect(text).toBe("ок");
        expect(audits).toHaveLength(3);
        expect(audits[2]).toMatchObject({ ok: true });
      },
      ENV_TO_MOCK.generation,
    );
  });
});

describe("LLMAdapter: RateLimit (429)", () => {
  it("429 (Retry-After) -> ретрай -> успех; 2 записи аудита", async () => {
    let call = 0;
    await withMock(
      (_req, res) => {
        call += 1;
        if (call === 1) jsonResponse(res, { error: "rate limited" }, 429, { "retry-after": "0" });
        else jsonResponse(res, okBody("в лимите"));
      },
      async (_mock, audits, adapter) => {
        const text = await adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: {} });
        expect(text).toBe("в лимите");
        expect(audits).toHaveLength(2);
        expect(audits[0]).toMatchObject({ ok: false, attempt: 1 });
        expect(audits[1]).toMatchObject({ ok: true, attempt: 2 });
      },
      ENV_TO_MOCK.generation,
    );
  });

  it("постоянный 429 -> RateLimitError после 3 попыток", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, { error: "rate limited" }, 429),
      async (_mock, audits, adapter) => {
        await expect(
          adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: {} }),
        ).rejects.toBeInstanceOf(RateLimitError);
        expect(audits).toHaveLength(3);
      },
      ENV_TO_MOCK.generation,
    );
  });
});

describe("LLMAdapter: невалидные ответы", () => {
  it("не-JSON -> InvalidResponse, ретраев НЕТ (1 попытка)", async () => {
    await withMock(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("просто текст без json");
      },
      async (_mock, audits, adapter) => {
        await expect(
          adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: {} }),
        ).rejects.toBeInstanceOf(InvalidResponse);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ ok: false, error: expect.stringContaining("non-JSON") });
      },
      ENV_TO_MOCK.generation,
    );
  });

  it("JSON без choices -> InvalidResponse", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, { id: "x", choices: [] }),
      async (_mock, audits, adapter) => {
        await expect(
          adapter.extract("extraction", "x", { agentId: AGENT_ID, agentSettings: {} }),
        ).rejects.toBeInstanceOf(InvalidResponse);
        expect(audits).toHaveLength(1);
      },
      ENV_TO_MOCK.extraction,
    );
  });

  it("401 -> AuthError, ретраев НЕТ", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, { error: "bad key" }, 401),
      async (_mock, audits, adapter) => {
        await expect(
          adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: {} }),
        ).rejects.toBeInstanceOf(AuthError);
        expect(audits).toHaveLength(1);
      },
      ENV_TO_MOCK.generation,
    );
  });
});

describe("LLMAdapter: конфигурация профилей (ADR-007)", () => {
  it("лимиты токенов: max_tokens и temperature из профиля в теле запроса", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, okBody("{}")),
      async (mock, _audits, adapter) => {
        await adapter.extract("extraction", "x", { agentId: AGENT_ID, agentSettings: {} });
        const body = mock.requests[0]!.body;
        // ENV-значения из overrides (max_tokens=100) + temperature профиля extraction = 0
        expect(body.max_tokens).toBe(100);
        expect(body.temperature).toBe(0);
        expect(body.model).toBe("test-model");
      },
      ENV_TO_MOCK.extraction,
    );
  });

  it("переопределение в agents.settings подхватывается без рестарта ENV", async () => {
    // ENV-база (testConfig) — мёртвый порт :9; settings указывают на мок
    await withMock(
      (_req, res) => jsonResponse(res, okBody("из settings")),
      async (mock, _audits, adapter) => {
        const base = `http://127.0.0.1:${mock.port}/v1`;
        // 1) ENV недоступен -> settings: base_url + model + max_tokens
        const text = await adapter.generate("generation", "x", {
          agentId: AGENT_ID,
          agentSettings: { llm: { generation: { base_url: base, model: "settings-model", max_tokens: 77 } } },
        });
        expect(text).toBe("из settings");
        expect(mock.requests[0]!.url).toBe("/v1/chat/completions");
        expect(mock.requests[0]!.body.model).toBe("settings-model");
        expect(mock.requests[0]!.body.max_tokens).toBe(77);
        // 2) тот же адаптер, ДРУГИЕ settings -> другое разрешение (без рестарта)
        const text2 = await adapter.generate("generation", "x", {
          agentId: AGENT_ID,
          agentSettings: { llm: { generation: { base_url: base, model: "second-model", temperature: 0.9 } } },
        });
        expect(text2).toBe("из settings");
        expect(mock.requests[1]!.body.model).toBe("second-model");
        expect(mock.requests[1]!.body.temperature).toBe(0.9);
      },
    );
  });

  it("ENV-фолбэк: без settings берётся конфиг из ENV (baseUrl из AppConfig)", async () => {
    await withMock(
      (_req, res) => jsonResponse(res, okBody("из-env")),
      async (mock, _audits, adapter) => {
        const text = await adapter.generate("generation", "x", { agentId: AGENT_ID, agentSettings: null });
        expect(text).toBe("из-env");
        // запрос ушёл на мок: ENV baseUrl в overrides указывает на него
        expect(mock.requests[0]!.url).toBe("/v1/chat/completions");
        expect(mock.requests[0]!.body.model).toBe("test-model");
        expect(mock.requests[0]!.body.max_tokens).toBe(100);
      },
      ENV_TO_MOCK.generation,
    );
  });
});
