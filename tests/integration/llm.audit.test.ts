/**
 * tests/integration/llm.audit.test.ts — F1-1 (интеграция):
 *   - каждая попытка LLM-вызова попадает в agent_actions (action='llm_call')
 *     с токенами/длительностью/окном (реальная БД, мок-HTTP);
 *   - вызов без agent-контекста пишет audit с bootstrap-агентом;
 *   - переопределение LLM-профиля в agents.settings (в БД) подхватывается
 *     без рестарта ENV.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { LLMAdapter } from "../../src/llm/adapter.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

let mock: { port: number; requests: Array<{ url: string; body: Record<string, unknown> }>; close: () => Promise<void> };
let bootstrapAgentId = "";

async function startMock(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      requests.push({ url: req.url ?? "/", body: data ? JSON.parse(data) : {} });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  mock = { port: (server.address() as AddressInfo).port, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const okBody = (content: string) => ({
  id: "cmpl-1",
  model: "mock-model",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
});

function mockCfg() {
  return testConfig({
    llmGeneration: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "k", model: "test-model", maxTokens: 100, timeoutMs: 5000 },
  });
}

async function llmCallCount(agentId: string): Promise<number> {
  const res = await query("SELECT count(*)::int AS n FROM agent_actions WHERE agent_id = $1 AND action = 'llm_call'", [agentId]);
  return singleRow(res).n as number;
}

beforeAll(async () => {
  getPool();
  // чистый bootstrap: аудит-агент предсказуем
  await query("TRUNCATE users CASCADE");
  await startMock((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(okBody("integration ok")));
  });
  const cfg = mockCfg();
  const bs = await bootstrap(cfg);
  bootstrapAgentId = bs.agentId;
});

afterAll(async () => {
  await mock.close();
  await query("TRUNCATE users CASCADE"); // каскадно: agents, agent_actions
  await testPool.end();
  await closePool();
});

describe("LLMAdapter: аудит в agent_actions (реальная БД)", () => {
  it("успешный вызов без agent-контекста -> llm_call с bootstrap-агентом и токенами", async () => {
    const before = await llmCallCount(bootstrapAgentId);
    const adapter = new LLMAdapter({ cfg: mockCfg(), retryBaseMs: 10 });
    const text = await adapter.generate("generation", "привет");
    expect(text).toBe("integration ok");

    const after = await llmCallCount(bootstrapAgentId);
    expect(after).toBe(before + 1);
    const row = singleRow(
      await query(
        `SELECT payload FROM agent_actions
         WHERE agent_id = $1 AND action = 'llm_call' ORDER BY id DESC LIMIT 1`,
        [bootstrapAgentId],
      ),
    );
    const payload = row.payload as Record<string, unknown>;
    expect(payload.profile).toBe("generation");
    expect(payload.model).toBe("mock-model");
    expect(payload.tokens_in).toBe(11);
    expect(payload.tokens_out).toBe(3);
    expect(payload.ms).toBeTypeOf("number");
    expect(payload.ok).toBe(true);
  });

  it("429 -> ретрай: ДВЕ строки llm_call (каждая попытка), вторая ok=true", async () => {
    // пересоздаём мок с поведением 429->200
    await mock.close();
    let call = 0;
    await startMock((_req, res) => {
      call += 1;
      if (call === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(okBody("after retry")));
    });

    const before = await llmCallCount(bootstrapAgentId);
    const adapter = new LLMAdapter({ cfg: mockCfg(), retryBaseMs: 10 });
    const text = await adapter.generate("generation", "x");
    expect(text).toBe("after retry");

    const after = await llmCallCount(bootstrapAgentId);
    expect(after).toBe(before + 2);
    const rows = await query(
      `SELECT payload FROM agent_actions
       WHERE agent_id = $1 AND action = 'llm_call' ORDER BY id DESC LIMIT 2`,
      [bootstrapAgentId],
    );
    const newest = rows.rows[0]!.payload as Record<string, unknown>;
    const older = rows.rows[1]!.payload as Record<string, unknown>;
    expect(newest.ok).toBe(true);
    expect(older.ok).toBe(false);
    expect(newest.attempt).toBe(2);
    expect(older.attempt).toBe(1);
  });

  it("agents.settings в БД переопределяет ENV без рестарта (model уходит в запрос)", async () => {
    await query("UPDATE agents SET settings = $2 WHERE id = $1", [
      bootstrapAgentId,
      JSON.stringify({ llm: { generation: { model: "from-db-settings", max_tokens: 66 } } }),
    ]);
    try {
      const adapter = new LLMAdapter({ cfg: mockCfg(), retryBaseMs: 10 });
      const text = await adapter.generate("generation", "x");
      expect(text).toBe("after retry");
      const last = mock.requests[mock.requests.length - 1]!;
      expect(last.body.model).toBe("from-db-settings");
      expect(last.body.max_tokens).toBe(66);
    } finally {
      await query("UPDATE agents SET settings = '{}'::jsonb WHERE id = $1", [bootstrapAgentId]);
    }
  });
});
