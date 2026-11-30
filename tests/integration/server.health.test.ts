/**
 * server.health.test.ts — F0-2: «сервер поднимается и отвечает на
 * служебный GET /v1/health» (критерий приёмки F0-2, тестовый контур).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { testConfig } from "./config.js";

const cfg = testConfig();
let app: AppHandle;

beforeAll(async () => {
  app = await startServer(cfg, 0, () => {});
});

afterAll(async () => {
  await app.close();
});

describe("GET /v1/health", () => {
  it("отвечает 200 {ok:true}", async () => {
    const res = await fetch(`http://127.0.0.1:${app.port}/v1/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("неизвестный роут → 404 в едином формате ошибки", async () => {
    const res = await fetch(`http://127.0.0.1:${app.port}/v1/nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
  });
});
