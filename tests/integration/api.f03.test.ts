/**
 * api.f03.test.ts — F0-3: API-контракты core (tech spec §5).
 *
 * Покрытые критерии приёмки F0-3:
 *  - POST /v1/auth/token: неверный токен -> 401; верный -> {user, agent, features};
 *  - GET /v1/me: без токена 401; с токеном — user + agent + features + notification_settings;
 *  - PATCH /v1/agents/self и /features: валидация (400), 404 при отсутствии агента;
 *  - PATCH /v1/notification-settings: валидация enum/форматов (400), линковка telegram_user_id;
 *  - source_credentials: зашифрованное ≠ исходному, roundtrip (CryptoService).
 *
 * Инфраструктура: реальный HTTP-сервер (buildRouter + startServer, ephemeral port)
 * против тестовой БД; bootstrap идемпотентен и вызывается в beforeAll.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { CryptoService } from "../../src/core/crypto.js";
import { closePool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

const cfg = testConfig();
const TOKEN = cfg.personalToken;
let app: AppHandle;
let base = "";

const authHeaders = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function j(method: string, path: string, body?: unknown, token?: string | null) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token ?? TOKEN}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

beforeAll(async () => {
  await bootstrap(cfg); // идемпотентно
  // Нормализуем состояние, затёртое предыдущими прогонами (общий PG):
  // тесты ниже предполагают bootstrap-дефолты.
  await query("UPDATE notification_settings SET morning_digest_at='08:00', quiet_hours=NULL, default_channels='{telegram}', digest_enabled=true");
  await query("UPDATE users SET telegram_user_id = NULL");
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app.close();
  await testPool.end();
  await closePool();
});

describe("POST /v1/auth/token", () => {
  it("неверный токен -> 401 unauthorized", async () => {
    const r = await j("POST", "/v1/auth/token", { token: "wrong-token" });
    expect(r.status).toBe(401);
    expect((r.json as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("отсутствующий токен -> 401", async () => {
    const r = await j("POST", "/v1/auth/token", {});
    expect(r.status).toBe(401);
  });

  it("верный токен -> 200 {user, agent, features}", async () => {
    const r = await j("POST", "/v1/auth/token", { token: TOKEN });
    expect(r.status).toBe(200);
    const body = r.json as { user: { id: string }; agent: { id: string }; features: Array<{ key: string }> };
    expect(body.user.id).toBeTruthy();
    expect(body.agent.id).toBeTruthy();
    expect(body.features).toHaveLength(7);
  });
});

describe("auth-middleware (Bearer PERSONAL_TOKEN)", () => {
  it("GET /v1/me без токена -> 401", async () => {
    const r = await j("GET", "/v1/me", undefined, null);
    expect(r.status).toBe(401);
  });

  it("GET /v1/me с неверным токеном -> 401", async () => {
    const r = await j("GET", "/v1/me", undefined, "bad");
    expect(r.status).toBe(401);
  });
});

describe("GET /v1/me", () => {
  it("возвращает user + agent + features(7) + notification_settings", async () => {
    const r = await j("GET", "/v1/me");
    expect(r.status).toBe(200);
    const body = r.json as {
      user: { id: string; timezone: string };
      agent: { id: string; settings: Record<string, unknown> };
      features: Array<{ key: string; enabled: boolean }>;
      notificationSettings: { morning_digest_at: string; default_channels: string[] };
    };
    expect(body.user.id).toBeTruthy();
    expect(body.agent.id).toBeTruthy();
    expect(body.features).toHaveLength(7);
    expect(body.notificationSettings.morning_digest_at).toBe("08:00");
    expect(body.notificationSettings.default_channels).toEqual(["telegram"]);
  });
});

describe("PATCH /v1/agents/self", () => {
  it("обновляет name/system_prompt/settings", async () => {
    const r = await j("PATCH", "/v1/agents/self", {
      name: "My Agent",
      system_prompt: "Будь краток",
      settings: { planner: { run_at: "07:30" } },
    });
    expect(r.status).toBe(200);
    const agent = r.json as { name: string; system_prompt: string; settings: { planner: { run_at: string } } };
    expect(agent.name).toBe("My Agent");
    expect(agent.system_prompt).toBe("Будь краток");
    expect(agent.settings.planner.run_at).toBe("07:30");
  });

  it("валидация: пустое имя -> 400", async () => {
    const r = await j("PATCH", "/v1/agents/self", { name: "   " });
    expect(r.status).toBe(400);
    expect((r.json as { error: { code: string } }).error.code).toBe("validation");
  });

  it("валидация: settings не объект -> 400", async () => {
    const r = await j("PATCH", "/v1/agents/self", { settings: [1, 2] });
    expect(r.status).toBe(400);
  });

  it("404, если активного агента нет (чужой/отсутствующий контекст)", async () => {
    const before = await query("SELECT id FROM agents WHERE is_active = true LIMIT 1");
    const agentId = singleRow(before).id as string;
    await query("UPDATE agents SET is_active = false WHERE id = $1", [agentId]);
    const r = await j("PATCH", "/v1/agents/self", { name: "X" });
    expect(r.status).toBe(404);
    await query("UPDATE agents SET is_active = true WHERE id = $1", [agentId]);
  });
});

describe("PATCH /v1/agents/self/features", () => {
  it("неизвестный feature_key -> 400", async () => {
    const r = await j("PATCH", "/v1/agents/self/features", [{ feature_key: "nope" }]);
    expect(r.status).toBe(400);
  });

  it("enabled не boolean -> 400", async () => {
    const r = await j("PATCH", "/v1/agents/self/features", [{ feature_key: "chat", enabled: "yes" }]);
    expect(r.status).toBe(400);
  });

  it("валидный PATCH -> обновление; chat включается, settings пишутся", async () => {
    const r = await j("PATCH", "/v1/agents/self/features", [
      { feature_key: "chat", enabled: true, settings: { mode: "off" } },
      { feature_key: "monitoring", settings: { auto_import_threshold: 0.95 } },
    ]);
    expect(r.status).toBe(200);
    const features = (r.json as Array<{ key: string; enabled: boolean; settings: Record<string, unknown> }>).sort((a, b) =>
      a.key < b.key ? -1 : 1,
    );
    const chat = features.find((f) => f.key === "chat");
    expect(chat?.enabled).toBe(true);
    expect(chat?.settings).toEqual({ mode: "off" });
    const monitoring = features.find((f) => f.key === "monitoring");
    expect(monitoring?.settings).toEqual({ auto_import_threshold: 0.95 });
    // и через /v1/me видна актуальная включённость
    const me = await j("GET", "/v1/me");
    const meChat = ((me.json as { features: Array<{ key: string; enabled: boolean }> }).features.find((f) => f.key === "chat"));
    expect(meChat?.enabled).toBe(true);
  });

  it("пустой массив -> 400", async () => {
    const r = await j("PATCH", "/v1/agents/self/features", []);
    expect(r.status).toBe(400);
  });
});

describe("PATCH /v1/notification-settings", () => {
  it("валидация: некорректное время -> 400", async () => {
    const r = await j("PATCH", "/v1/notification-settings", { morning_digest_at: "25:00" });
    expect(r.status).toBe(400);
    const r2 = await j("PATCH", "/v1/notification-settings", { morning_digest_at: "8:00" });
    expect(r2.status).toBe(400);
  });

  it("валидация: quiet_hours вне 0..24 -> 400", async () => {
    const r = await j("PATCH", "/v1/notification-settings", { quiet_hours: [23, 25] });
    expect(r.status).toBe(400);
  });

  it("валидация: default_channels вне enum -> 400", async () => {
    const r = await j("PATCH", "/v1/notification-settings", { default_channels: ["sms"] });
    expect(r.status).toBe(400);
  });

  it("валидный PATCH: digest-время, quiet_hours [23,7), channels, digest_enabled", async () => {
    const r = await j("PATCH", "/v1/notification-settings", {
      morning_digest_at: "07:15",
      quiet_hours: [23, 7],
      default_channels: ["telegram", "webchat"],
      digest_enabled: false,
    });
    expect(r.status).toBe(200);
    const body = r.json as {
      morning_digest_at: string;
      quiet_hours: [number, number];
      default_channels: string[];
      digest_enabled: boolean;
    };
    expect(body.morning_digest_at).toBe("07:15");
    expect(body.quiet_hours).toEqual([23, 7]);
    expect(body.default_channels).toEqual(["telegram", "webchat"]);
    expect(body.digest_enabled).toBe(false);
  });

  it("линковка telegram_user_id: значение пишется в users, в ответе отражается; null — разлинковка", async () => {
    const link = await j("PATCH", "/v1/notification-settings", { telegram_user_id: 770001234 });
    expect(link.status).toBe(200);
    expect((link.json as { telegram_user_id: number }).telegram_user_id).toBe(770001234);
    const inDb = await query(
      "SELECT telegram_user_id::int AS telegram_user_id FROM users WHERE id = (SELECT id FROM users ORDER BY created_at ASC, id ASC LIMIT 1)",
    );
    expect(singleRow(inDb).telegram_user_id).toBe(770001234);

    const unlink = await j("PATCH", "/v1/notification-settings", { telegram_user_id: null });
    expect(unlink.status).toBe(200);
    expect((unlink.json as { telegram_user_id: number | null }).telegram_user_id).toBeNull();
  });

  it("telegram_user_id не-целое -> 400", async () => {
    const r = await j("PATCH", "/v1/notification-settings", { telegram_user_id: 1.5 });
    expect(r.status).toBe(400);
  });
});

describe("source_credentials: шифрование (CryptoService) в БД", () => {
  it("зашифрованное значение ≠ исходному и расшифровывается обратно", async () => {
    const user = await query("SELECT id FROM users ORDER BY created_at LIMIT 1");
    const userId = singleRow(user).id as string;
    const sourceId = crypto.randomUUID();
    await query("INSERT INTO sources (id, user_id, kind, title) VALUES ($1, $2, 'site', 'creds-test')", [sourceId, userId]);
    try {
      const svc = new CryptoService(cfg.cryptoKey);
      const secret = "top-secret-password";
      const enc = svc.encrypt(secret);
      expect(enc.equals(Buffer.from(secret, "utf8"))).toBe(false);
      await query("INSERT INTO source_credentials (source_id, secret_enc, cookie_blob) VALUES ($1, $2, $3)", [
        sourceId,
        enc,
        svc.encrypt("cookie=a=1"),
      ]);
      const row = await query("SELECT secret_enc, cookie_blob FROM source_credentials WHERE source_id = $1", [sourceId]);
      const encRow = singleRow(row);
      // в БД не plaintext (важен roundtrip)
      expect(svc.decryptText(encRow.secret_enc as Buffer)).toBe(secret);
      expect(svc.decryptText(encRow.cookie_blob as Buffer)).toBe("cookie=a=1");
      // plaintext в зашифрованном блоке не присутствует
      expect((encRow.secret_enc as Buffer).includes(Buffer.from(secret, "utf8"))).toBe(false);
    } finally {
      await query("DELETE FROM sources WHERE id = $1", [sourceId]);
    }
  });
});
