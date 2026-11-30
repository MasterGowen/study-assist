/**
 * bootstrap.test.ts — F0-3: идемпотентность bootstrap (критерии приёмки F0-3).
 *
 * Сценарий: ПУСТАЯ users -> первый bootstrap создаёт 1 пользователя, 1 агента,
 * 7 agent_features (дефолты из seed), 1 notification_settings; повторный
 * bootstrap — 0 дублей (created=false, данные без изменений).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

const cfg = testConfig();

beforeAll(async () => {
  // чистота: только users-поддерево (features-каталог — миграционный seed, трогать не нужно)
  getPool();
  await query("TRUNCATE users CASCADE");
});

afterAll(async () => {
  await testPool.end();
  await closePool();
});

describe("bootstrap (tech spec §6)", () => {
  it("первый запуск: 1 пользователь, 1 агент, 7 agent_features, 1 notification_settings", async () => {
    const res = await bootstrap(cfg);
    expect(res.created).toBe(true);
    expect(res.userId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.agentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.featuresCount).toBe(7);

    const users = await query("SELECT count(*)::int AS n FROM users");
    const agents = await query("SELECT count(*)::int AS n FROM agents WHERE is_active = true");
    const features = await query("SELECT count(*)::int AS n FROM agent_features");
    const notif = await query("SELECT count(*)::int AS n FROM notification_settings");
    expect(singleRow(users).n).toBe(1);
    expect(singleRow(agents).n).toBe(1);
    expect(singleRow(features).n).toBe(7);
    expect(singleRow(notif).n).toBe(1);
  });

  it("дефолты: agent_features по is_default каталога; notification_settings — digest 08:00, channels {telegram}", async () => {
    const fs = await query(
      `SELECT f.key, af.enabled, f.is_default FROM agent_features af
       JOIN features f ON f.key = af.feature_key ORDER BY f.key`,
    );
    expect(fs.rows).toHaveLength(7);
    for (const r of fs.rows) {
      expect(r.enabled).toBe(r.is_default);
    }
    const review = fs.rows.find((r) => r.key === "review");
    const chat = fs.rows.find((r) => r.key === "chat");
    expect(review?.enabled).toBe(false);
    expect(chat?.enabled).toBe(false);
    const monitoring = fs.rows.find((r) => r.key === "monitoring");
    expect(monitoring?.enabled).toBe(true);

    const ns = await query("SELECT to_char(morning_digest_at, 'HH24:MI') AS morning_digest_at, default_channels::text AS ch, digest_enabled FROM notification_settings");
    expect(singleRow(ns).morning_digest_at).toBe("08:00");
    expect(singleRow(ns).ch).toBe("{telegram}");
    expect(singleRow(ns).digest_enabled).toBe(true);
  });

  it("повторный запуск: created=false, 0 дублей", async () => {
    const before = await query("SELECT (SELECT count(*) FROM users) u, (SELECT count(*) FROM agents) a, (SELECT count(*) FROM agent_features) f");
    const res = await bootstrap(cfg);
    expect(res.created).toBe(false);
    expect(res.userId).toBeTruthy();
    expect(res.agentId).toBeTruthy();
    const after = await query("SELECT (SELECT count(*) FROM users) u, (SELECT count(*) FROM agents) a, (SELECT count(*) FROM agent_features) f");
    expect(singleRow(after).u).toBe(singleRow(before).u);
    expect(singleRow(after).a).toBe(singleRow(before).a);
    expect(singleRow(after).f).toBe(singleRow(before).f);
  });
});
