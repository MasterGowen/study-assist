/**
 * tests/unit/featureService.test.ts — кэш FeatureService на время запроса (F0-3).
 *
 * Критерий: повторяющиеся вызовы в пределах одного инстанса (запроса/цикла)
 * обслуживаются из памяти — ровно ОДИН запрос к БД на agent. Инвалидация не
 * требуется: инстансы короткие (per-request / per-cycle).
 */
import { describe, expect, it, vi } from "vitest";

const listAgentFeatures = vi.fn();
const featureDefaultsMap = vi.fn();
vi.mock("../../src/db/features.js", () => ({
  listAgentFeatures: (...args: unknown[]) => listAgentFeatures(...args),
  featureDefaultsMap: (...args: unknown[]) => featureDefaultsMap(...args),
}));

import { FeatureService } from "../../src/core/featureService.js";

const CATALOG = new Map([
  ["monitoring", true],
  ["calendar", true],
  ["planner", true],
  ["reminders", true],
  ["morning_digest", true],
  ["review", false],
  ["chat", false],
]);

function setup(rows: Array<{ agent_id: string; feature_key: string; enabled: boolean; settings: Record<string, unknown> }>) {
  listAgentFeatures.mockReset();
  featureDefaultsMap.mockReset();
  listAgentFeatures.mockImplementation(async (agentId: string) => rows.filter((r) => r.agent_id === agentId));
  featureDefaultsMap.mockResolvedValue(CATALOG);
}

describe("FeatureService", () => {
  it("повторные вызовы в пределах инстанса — один запрос к БД (кэш на время запроса)", async () => {
    setup([
      { agent_id: "A", feature_key: "chat", enabled: true, settings: {} },
    ]);
    const svc = new FeatureService();
    await svc.all("A");
    await svc.isEnabled("A", "chat");
    await svc.settings("A", "chat");
    await svc.isEnabled("A", "review");
    expect(listAgentFeatures).toHaveBeenCalledTimes(1);
    expect(featureDefaultsMap).toHaveBeenCalledTimes(1);
  });

  it("enabled: строка agent_features переопределяет is_default каталога", async () => {
    setup([
      { agent_id: "A", feature_key: "chat", enabled: true, settings: {} },
    ]);
    const svc = new FeatureService();
    expect(await svc.isEnabled("A", "chat")).toBe(true); // каталог: off, агент: on
    expect(await svc.isEnabled("A", "review")).toBe(false); // строки нет -> каталог off
    expect(await svc.isEnabled("A", "planner")).toBe(true); // строки нет -> каталог on
  });

  it("settings читаются из agent_features; отсутствующие -> {}", async () => {
    setup([
      { agent_id: "A", feature_key: "monitoring", enabled: true, settings: { auto_import_threshold: 0.9 } },
    ]);
    const svc = new FeatureService();
    expect(await svc.settings("A", "monitoring")).toEqual({ auto_import_threshold: 0.9 });
    expect(await svc.settings("A", "planner")).toEqual({});
  });

  it("разные агенты — разные кэши", async () => {
    setup([
      { agent_id: "A", feature_key: "chat", enabled: true, settings: {} },
    ]);
    const svc = new FeatureService();
    expect(await svc.isEnabled("A", "chat")).toBe(true);
    expect(await svc.isEnabled("B", "chat")).toBe(false);
    expect(listAgentFeatures).toHaveBeenCalledTimes(2);
  });
});
