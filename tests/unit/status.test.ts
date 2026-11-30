/**
 * tests/unit/status.test.ts — F2-5, чистые функции:
 *  - aggregateLlmSpend: окна 24ч/7д, группировка по профилям,
 *    ok/failed, нечисловые токены -> 0;
 *  - formatStatusText: детерминированный текст /status (та же сводка,
 *    что и GET /v1/status — контракт AgentStatus).
 * БД не требуется.
 */
import { describe, expect, it } from "vitest";
import { aggregateLlmSpend, formatStatusText, type AgentStatus } from "../../src/services/status.js";

const NOW = new Date("2026-12-01T12:00:00Z");

function rowsForSpend(): Array<{ created_at: Date; payload: Record<string, unknown> | null }> {
  return [
    // 2 часа назад: в обоих окнах
    { created_at: new Date(NOW.getTime() - 2 * 3600_000), payload: { profile: "extraction", ok: true, tokens_in: 100, tokens_out: 50 } },
    // 23 часа назад: только 7д
    { created_at: new Date(NOW.getTime() - 23 * 3600_000), payload: { profile: "generation", ok: false, tokens_in: 10, tokens_out: 0, error: "timeout" } },
    // 3 дня назад: только 7д
    { created_at: new Date(NOW.getTime() - 3 * 86400_000), payload: { profile: "extraction", ok: true, tokens_in: 200, tokens_out: 80 } },
    // 10 дней назад: вне обоих окон
    { created_at: new Date(NOW.getTime() - 10 * 86400_000), payload: { profile: "extraction", ok: true, tokens_in: 999, tokens_out: 999 } },
    // мусор в payload: не падает, токены 0
    { created_at: new Date(NOW.getTime() - 1 * 3600_000), payload: { profile: "generation", ok: true, tokens_in: "x", tokens_out: null } },
    // payload null
    { created_at: new Date(NOW.getTime() - 4 * 3600_000), payload: null },
  ];
}

describe("aggregateLlmSpend", () => {
  it("пусто -> нулевые окна", () => {
    const r = aggregateLlmSpend([], NOW);
    expect(r.last_24h).toEqual({ calls: 0, ok: 0, failed: 0, tokens_in: 0, tokens_out: 0, by_profile: {} });
    expect(r.last_7d).toEqual({ calls: 0, ok: 0, failed: 0, tokens_in: 0, tokens_out: 0, by_profile: {} });
  });

  it("окна: 24ч vs 7д; 10-дневные строки вне окон", () => {
    const r = aggregateLlmSpend(rowsForSpend(), NOW);
    // 24ч: строки 2ч, 23ч, 1ч (мусор), 4ч (null) = 4 вызова
    expect(r.last_24h.calls).toBe(4);
    expect(r.last_24h.ok).toBe(2);
    expect(r.last_24h.failed).toBe(2);
    expect(r.last_24h.tokens_in).toBe(110); // 100 + 10 + 0 (мусор) + 0 (null)
    expect(r.last_24h.tokens_out).toBe(50);
    // 7д: все кроме 10-дневной = 5 вызовов
    expect(r.last_7d.calls).toBe(5);
    expect(r.last_7d.ok).toBe(3);
    expect(r.last_7d.failed).toBe(2);
    expect(r.last_7d.tokens_in).toBe(310); // 100+10+200
    expect(r.last_7d.tokens_out).toBe(130); // 50+0+80
  });

  it("группировка по профилям (unknown для пустого payload)", () => {
    const r = aggregateLlmSpend(rowsForSpend(), NOW);
    expect(r.last_7d.by_profile.extraction).toEqual({ calls: 2, ok: 2, tokens_in: 300, tokens_out: 130 });
    expect(r.last_7d.by_profile.generation).toEqual({ calls: 2, ok: 1, tokens_in: 10, tokens_out: 0 });
    expect(r.last_7d.by_profile.unknown).toEqual({ calls: 1, ok: 0, tokens_in: 0, tokens_out: 0 });
  });
});

function baseStatus(): AgentStatus {
  return {
    generated_at: NOW.toISOString(),
    agent: { id: "agent-1", user_id: "user-1", timezone: "Europe/Moscow", features: { planner: true } },
    runs: {
      window_days: 7,
      by_kind: [{ run_kind: "monitor", total: 5, ok: 4, error: 1, last_started_at: "2026-12-01T08:00:00.000Z", last_status: "ok", last_log: null }],
    },
    sources: [{ id: "s1", title: "ИЛС", is_enabled: true, check_interval: "6 hours", last_checked_at: "2026-12-01T06:00:00.000Z", last_status: "ok", silent: false }],
    digests: { window_days: 7, total: 3, sent: 2, failed: 1, pending: 0, last_digest_date: "2026-11-30", last_status: "sent" },
    llm: {
      last_24h: { calls: 1, ok: 1, failed: 0, tokens_in: 100, tokens_out: 50, by_profile: { extraction: { calls: 1, ok: 1, tokens_in: 100, tokens_out: 50 } } },
      last_7d: { calls: 2, ok: 1, failed: 1, tokens_in: 310, tokens_out: 130, by_profile: {} },
    },
    pending: { scraped_new: 2, notifications: 0 },
  };
}

describe("formatStatusText", () => {
  it("детерминирован, содержит все секции", () => {
    const s = baseStatus();
    const t1 = formatStatusText(s);
    const t2 = formatStatusText(s);
    expect(t1).toBe(t2);
    expect(t1).toContain("Агент: agent-1 (TZ Europe/Moscow)");
    expect(t1).toContain("Цикл monitor: 5 прогонов (ok 4/err 1)");
    expect(t1).toContain("Источники: 1");
    expect(t1).toContain("Дайджесты (7д): всего 3 (sent 2/failed 1/pending 0)");
    expect(t1).toContain("последн. 2026-11-30 [sent]");
    expect(t1).toContain("LLM 24ч: 1 вызовов (ok 1/fail 0), токенов 100+50");
    expect(t1).toContain("LLM 7д: 2 вызовов (ok 1/fail 1), токенов 310+130");
    expect(t1).toContain("подтверждения 2");
  });

  it("пустая система: нули, без секции прогонов", () => {
    const s: AgentStatus = {
      ...baseStatus(),
      agent: null,
      runs: { window_days: 7, by_kind: [] },
      sources: [],
      digests: { window_days: 7, total: 0, sent: 0, failed: 0, pending: 0, last_digest_date: null, last_status: null },
      llm: {
        last_24h: { calls: 0, ok: 0, failed: 0, tokens_in: 0, tokens_out: 0, by_profile: {} },
        last_7d: { calls: 0, ok: 0, failed: 0, tokens_in: 0, tokens_out: 0, by_profile: {} },
      },
      pending: { scraped_new: 0, notifications: 0 },
    };
    const t = formatStatusText(s);
    expect(t).toContain("Агент: нет");
    expect(t).toContain("Циклы (7д): нет прогонов");
    expect(t).toContain("Источники: 0");
    expect(t).toContain("Дайджесты (7д): всего 0");
    expect(t).toContain("LLM 24ч: 0 вызовов");
  });

  it("флаг «молчит» попадает в текст", () => {
    const s = baseStatus();
    s.sources = [{ ...s.sources[0]!, silent: true }];
    expect(formatStatusText(s)).toContain("молчит 1");
  });
});
