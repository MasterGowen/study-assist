/**
 * tests/unit/workers.test.ts — F2-1 (unit, без БД):
 *  - WorkerRuntime.tick: unknown cycle, guard in-flight (критерий №4 —
 *    process-local часть), checkFeature (критерий №3: выключенная функция
 *    -> цикл не стартует, runAgentCycle не вызывается);
 *  - runAgentCycle-обёртка: holdMs, propagation handler-результата;
 *  - msUntilNextDaily: TZ-математика ежесуточных триггеров.
 * БД-seams (tryLock/releaseLock/featureCheck/listAgents) — инжект-фейки;
 * runAgentCycle перехватывается SpyRuntime (аудит-контракт — интеграция).
 */
import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { WorkerRuntime, msUntilNextDaily, type ActiveAgent, type CycleDef } from "../../src/workers/runtime.js";

const AGENTS: ActiveAgent[] = [{ id: "agent-1", user_id: "user-1", tz: "UTC" }];
const FAKE_CLIENT = {} as PoolClient; // «lock приобретён» (не-null = acquired)

class SpyRuntime extends WorkerRuntime {
  cyclesRun: Array<{ agentId: string; runKind: string }> = [];
  override async runAgentCycle(
    agentId: string,
    runKind: string,
    fn: (run: { runId: number }) => Promise<{ itemsFound?: number; log?: string | null } | void>,
  ): Promise<{ id: number; status: "ok" | "error"; itemsFound: number; log: string | null }> {
    this.cyclesRun.push({ agentId, runKind });
    const res = await fn({ runId: 101 });
    return { id: 101, status: "ok", itemsFound: res?.itemsFound ?? 0, log: res?.log ?? null };
  }
}

function makeRuntime(opts: { enabled?: boolean } = {}): SpyRuntime {
  return new SpyRuntime(new Date(), {
    internalToken: "tok",
    featureCheck: async () => opts.enabled ?? true,
    listAgents: async () => AGENTS,
    tryLock: async () => FAKE_CLIENT, // acquired
    releaseLock: () => {},
    log: () => {},
  });
}

function registerCycle(rt: WorkerRuntime, name: string, handler?: CycleDef["handler"]): void {
  rt.register({
    name,
    runKind: "dispatch",
    featureKey: "reminders",
    intervalMs: null,
    handler: handler ?? (async () => {}),
  });
}

describe("WorkerRuntime.tick: guards и feature-gate", () => {
  it("unknown cycle: started=false, reason 'unknown cycle'", async () => {
    const rt = makeRuntime();
    expect(await rt.tick("nope")).toEqual({ started: false, reason: "unknown cycle: nope", runIds: [] });
    expect(rt.cyclesRun).toEqual([]);
  });

  it("выключенная функция: цикл не стартует, runAgentCycle не вызывается (критерий F2-1 №3)", async () => {
    const rt = makeRuntime({ enabled: false });
    let handlerCalls = 0;
    registerCycle(rt, "c-disabled", async () => {
      handlerCalls++;
    });
    const res = await rt.tick("c-disabled");
    expect(res.started).toBe(false);
    expect(res.reason).toBe("feature disabled");
    expect(res.runIds).toEqual([]);
    expect(rt.cyclesRun).toEqual([]);
    expect(handlerCalls).toBe(0);
  });

  it("enabled: runAgentCycle по активному агенту с его runKind; holdMs и результат handler'а проходят", async () => {
    const rt = makeRuntime({ enabled: true });
    let seenHoldMs = -1;
    registerCycle(rt, "c-enabled", async (ctx) => {
      seenHoldMs = ctx.holdMs;
      return { log: "done", itemsFound: 3 };
    });
    const res = await rt.tick("c-enabled", { holdMs: 1 });
    expect(res.started).toBe(true);
    expect(res.runIds).toEqual([101]);
    expect(rt.cyclesRun).toEqual([{ agentId: "agent-1", runKind: "dispatch" }]);
    expect(seenHoldMs).toBe(1);
  });

  it("in-flight guard: повторный tick того же цикла -> 'already running' (критерий F2-1 №4, process-local)", async () => {
    const rt = makeRuntime();
    let release!: () => void;
    registerCycle(
      rt,
      "c-slow",
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const first = rt.tick("c-slow");
    await new Promise((r) => setTimeout(r, 20));
    const second = await rt.tick("c-slow");
    expect(second).toEqual({ started: false, reason: "already running", runIds: [] });
    release();
    await first;
    expect(rt.cyclesRun).toHaveLength(1);
  });

  it("БД-lock занят (tryLock -> null): 'locked by another holder', runAgentCycle нет (критерий F2-1 №4)", async () => {
    const rt = new SpyRuntime(new Date(), {
      internalToken: "tok",
      featureCheck: async () => true,
      listAgents: async () => AGENTS,
      tryLock: async () => null, // null = lock занят другим держателем
      releaseLock: () => {},
      log: () => {},
    });
    registerCycle(rt, "c-locked");
    const res = await rt.tick("c-locked");
    expect(res).toEqual({ started: false, reason: "locked by another holder", runIds: [] });
    expect(rt.cyclesRun).toEqual([]);
  });

  it("info()/names()/has(): снимок реестра", () => {
    const rt = makeRuntime();
    registerCycle(rt, "c-info");
    expect(rt.names()).toContain("c-info");
    expect(rt.has("c-info")).toBe(true);
    expect(rt.has("nope")).toBe(false);
    const info = rt.info();
    const row = info.find((i) => i.name === "c-info");
    expect(row?.runKind).toBe("dispatch");
    expect(row?.featureKey).toBe("reminders");
    expect(row?.inFlight).toBe(false);
  });
});

describe("msUntilNextDaily: TZ-математика daily-триггеров", () => {
  // Europe/Moscow = UTC+3 круглый год (без DST)
  it("якорь ещё не наступил сегодня -> сегодня", () => {
    // 2026-12-01T00:30Z = 03:30 MSK; якорь 04:00 MSK = 01:00Z
    expect(msUntilNextDaily("04:00", "Europe/Moscow", new Date("2026-12-01T00:30:00Z"))).toBe(30 * 60_000);
  });

  it("якорь уже прошёл сегодня -> завтра", () => {
    // 2026-12-01T01:30Z = 04:30 MSK; следующий 04:00 MSK = 2026-12-02T01:00Z (UTC+3)
    expect(msUntilNextDaily("04:00", "Europe/Moscow", new Date("2026-12-01T01:30:00Z"))).toBe(84_600_000);
  });

  it("UTC: якорь прошёл -> полночь следующего дня", () => {
    expect(msUntilNextDaily("00:00", "UTC", new Date("2026-12-01T05:00:00Z"))).toBe(19 * 3600_000);
  });

  it("битый dailyAt -> ошибка", () => {
    expect(() => msUntilNextDaily("25:00", "UTC", new Date("2026-12-01T00:00:00Z"))).toThrow();
  });
});
