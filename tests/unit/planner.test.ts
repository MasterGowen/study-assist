/**
 * tests/unit/planner.test.ts — F1-4 (unit, без БД):
 *  - buildDeterministicDraft: детерминированность, бюджет дня, дедлайн-
 *    приоритет, запас 1 день, блоки 30–120 мин, занятия/personal-события
 *    в свободных минутах, defaults capacity;
 *  - applyLlmPatch / explanationsCoverAll: контракт JSON-патча (ADR-015);
 *  - validatePlan: все классы нарушений (бюджет, живые ссылки, период,
 *    диапазон минут);
 *  - parseLlmPatch: невалидный JSON -> null.
 */
import { describe, expect, it } from "vitest";
import {
  applyLlmPatch,
  buildDeterministicDraft,
  changedIndices,
  explanationsCoverAll,
  freeMinutesForDay,
  validatePlan,
  type DraftAssignment,
  type PlannerContext,
} from "../../src/services/planner.js";
import { parseLlmPatch, type LlmPatch } from "../../src/llm/prompts/planner.js";

const START = "2026-12-01";
const END = "2026-12-07";

function makeCtx(overrides: Partial<PlannerContext> = {}): PlannerContext {
  return {
    start: START,
    end: END,
    assignments: [],
    capacity: {},
    occupancy: {},
    defaultAvailableMinutes: 240,
    ...overrides,
  };
}

function asg(partial: Partial<DraftAssignment> & { id: string; due_date: string | null; estimated_minutes: number }): DraftAssignment {
  return { title: partial.id, course_id: null, priority: 3, ...partial };
}

describe("buildDeterministicDraft: правила раскладки", () => {
  it("детерминированность: два вызова с тем же ctx -> идентичный вывод (критерий F1-4 №1)", () => {
    const ctx = makeCtx({
      assignments: [
        asg({ id: "a1", due_date: "2026-12-05", estimated_minutes: 240, priority: 2 }),
        asg({ id: "a2", due_date: "2026-12-03", estimated_minutes: 120, priority: 1 }),
      ],
    });
    const a = buildDeterministicDraft(ctx);
    const b = buildDeterministicDraft(ctx);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.length).toBeGreaterThan(0);
  });

  it("не превышает свободные минуты ни на один день (критерий F1-4 №1)", () => {
    const ctx = makeCtx({
      assignments: [
        asg({ id: "a1", due_date: "2026-12-07", estimated_minutes: 720, priority: 1 }),
        asg({ id: "a2", due_date: "2026-12-06", estimated_minutes: 480, priority: 2 }),
      ],
      capacity: { "2026-12-01": { user_id: "u", day: "2026-12-01", available_minutes: 60, busy_minutes: 0, energy_level: null, note: null } },
      occupancy: { "2026-12-02": { class_minutes: 120, personal_minutes: 0 } },
    });
    const items = buildDeterministicDraft(ctx);
    const perDay = new Map<string, number>();
    for (const it of items) perDay.set(it.day, (perDay.get(it.day) ?? 0) + it.planned_minutes);
    for (const [day, sum] of perDay) {
      expect(sum).toBeLessThanOrEqual(freeMinutesForDay(ctx, day));
    }
  });

  it("задание с дедлайном завтра полностью разложено до дедлайна (критерий F1-4 №2)", () => {
    const ctx = makeCtx({
      assignments: [asg({ id: "a1", due_date: "2026-12-02", estimated_minutes: 180, priority: 3 })],
    });
    const items = buildDeterministicDraft(ctx);
    expect(items.length).toBeGreaterThan(0);
    // все блоки — до дедлайна (запас 1 день: только 2026-12-01)
    for (const it of items) expect(it.day).toBe("2026-12-01");
    // полная сумма = estimated_minutes
    const sum = items.reduce((s, it) => s + it.planned_minutes, 0);
    expect(sum).toBe(180);
  });

  it("дедлайн-приоритет: задание с ближайшим дедлайном заполняет слоты первым (критерий F1-4 №2)", () => {
    const ctx = makeCtx({
      // B имеет больший приоритет (1), но более поздний дедлайн;
      // A — ближний дедлайн. A должен занять свободные минуты первым.
      assignments: [
        asg({ id: "A", due_date: "2026-12-03", estimated_minutes: 240, priority: 5 }),
        asg({ id: "B", due_date: "2026-12-07", estimated_minutes: 480, priority: 1 }),
      ],
    });
    const items = buildDeterministicDraft(ctx);
    // A полностью разложен до 2026-12-02 (запас), B — в остатке
    const aSum = items.filter((i) => i.assignment_id === "A").reduce((s, i) => s + i.planned_minutes, 0);
    expect(aSum).toBe(240);
    const aDays = items.filter((i) => i.assignment_id === "A").map((i) => i.day);
    for (const d of aDays) expect(d < "2026-12-03").toBe(true);
    // B получает только то, что осталось после A
    const bSum = items.filter((i) => i.assignment_id === "B").reduce((s, i) => s + i.planned_minutes, 0);
    expect(bSum).toBeLessThanOrEqual(480);
  });

  it("блоки 30–120 мин (финальный фрагмент может быть 15–29)", () => {
    const ctx = makeCtx({
      assignments: [asg({ id: "a1", due_date: "2026-12-07", estimated_minutes: 300, priority: 1 })],
    });
    const items = buildDeterministicDraft(ctx);
    const sum = items.reduce((s, it) => s + it.planned_minutes, 0);
    expect(sum).toBe(300);
    // все блоки, кроме, возможно, финального фрагмента, в [30,120]
    for (const it of items) {
      if (it.planned_minutes < 30) expect(it.planned_minutes).toBeGreaterThanOrEqual(15);
      expect(it.planned_minutes).toBeLessThanOrEqual(120);
    }
    // нет дублей «одного задания на блок» — каждый блок одно задание
    for (const it of items) expect(it.assignment_id).toBe("a1");
  });

  it("запас 1 день: дедлайн = первый день периода -> блоков нет", () => {
    const ctx = makeCtx({
      assignments: [asg({ id: "a1", due_date: "2026-12-01", estimated_minutes: 120, priority: 1 })],
    });
    expect(buildDeterministicDraft(ctx)).toHaveLength(0);
  });

  it("не планирует поверх занятий: занятия вычитаются из свободных минут", () => {
    const ctx = makeCtx({
      assignments: [asg({ id: "a1", due_date: "2026-12-07", estimated_minutes: 600, priority: 1 })],
      occupancy: { "2026-12-01": { class_minutes: 240, personal_minutes: 0 } },
    });
    // 2026-12-01: free = 240 - 0 - 240 = 0
    const items = buildDeterministicDraft(ctx);
    expect(items.filter((i) => i.day === "2026-12-01")).toHaveLength(0);
  });

  it("personal-события = busy при отсутствии day_capacity", () => {
    const ctx = makeCtx({
      occupancy: { "2026-12-01": { class_minutes: 0, personal_minutes: 120 } },
    });
    expect(freeMinutesForDay(ctx, "2026-12-01")).toBe(120); // 240 default - 120 personal
  });

  it("default capacity при отсутствии строк: available из settings", () => {
    const ctx = makeCtx({ defaultAvailableMinutes: 90 });
    expect(freeMinutesForDay(ctx, "2026-12-01")).toBe(90);
  });

  it("day_capacity переопределяет default (available и busy)", () => {
    const ctx = makeCtx({
      capacity: {
        "2026-12-01": { user_id: "u", day: "2026-12-01", available_minutes: 100, busy_minutes: 40, energy_level: null, note: null },
      },
      occupancy: { "2026-12-01": { class_minutes: 20, personal_minutes: 999 } },
    });
    // busy берётся из capacity (40), personal-события игнорируются
    expect(freeMinutesForDay(ctx, "2026-12-01")).toBe(40); // 100 - 40 - 20
  });

  it("day вне периода: free = 0, раскладка его не использует", () => {
    const ctx = makeCtx();
    expect(freeMinutesForDay(ctx, "2026-11-30")).toBe(0);
    expect(freeMinutesForDay(ctx, "2026-12-08")).toBe(0);
  });
});

describe("LLM-патч: applyLlmPatch + explanations", () => {
  const draft = [
    { day: "2026-12-01", assignment_id: "a", course_id: null, title: "A", planned_minutes: 60, priority: 1, position: 0 },
    { day: "2026-12-02", assignment_id: "a", course_id: null, title: "A", planned_minutes: 60, priority: 1, position: 0 },
    { day: "2026-12-02", assignment_id: "b", course_id: null, title: "B", planned_minutes: 30, priority: 2, position: 1 },
  ];

  it("moves: перенос блока в другой день", () => {
    const patch: LlmPatch = {
      moves: [{ index: 0, new_day: "2026-12-03" }],
      skips: [],
      merges: [],
      explanations: [{ index: 0, reason: "завтра легче" }],
    };
    const out = applyLlmPatch(draft, patch)!;
    expect(out[0]!.day).toBe("2026-12-03");
  });

  it("moves: индекс вне диапазона -> null (деградация)", () => {
    const patch: LlmPatch = {
      moves: [{ index: 99, new_day: "2026-12-03" }],
      skips: [],
      merges: [],
      explanations: [],
    };
    expect(applyLlmPatch(draft, patch)).toBeNull();
  });

  it("skips: удаление блока", () => {
    const patch: LlmPatch = {
      moves: [],
      skips: [{ index: 2, reason: "не укладывается" }],
      merges: [],
      explanations: [{ index: 2, reason: "не укладывается" }],
    };
    const out = applyLlmPatch(draft, patch)!;
    expect(out).toHaveLength(2);
    expect(out.every((i) => i.assignment_id !== "b")).toBe(true);
  });

  it("merges: объединение блоков одного задания", () => {
    const patch: LlmPatch = {
      moves: [],
      skips: [],
      merges: [{ a: 0, b: 1 }],
      explanations: [
        { index: 0, reason: "объединяю" },
        { index: 1, reason: "объединяю" },
      ],
    };
    const out = applyLlmPatch(draft, patch)!;
    expect(out).toHaveLength(2);
    const merged = out.find((i) => i.assignment_id === "a")!;
    expect(merged.planned_minutes).toBe(120);
  });

  it("merges: разные задания -> null", () => {
    const patch: LlmPatch = {
      moves: [],
      skips: [],
      merges: [{ a: 0, b: 2 }],
      explanations: [],
    };
    expect(applyLlmPatch(draft, patch)).toBeNull();
  });

  it("explanationsCoverAll: изменение без объяснения -> false (контракт ADR-015)", () => {
    const noExplain: LlmPatch = {
      moves: [{ index: 0, new_day: "2026-12-03" }],
      skips: [],
      merges: [],
      explanations: [],
    };
    expect(changedIndices(noExplain)).toEqual([0]);
    expect(explanationsCoverAll(noExplain)).toBe(false);

    const withExplain: LlmPatch = {
      moves: [{ index: 0, new_day: "2026-12-03" }],
      skips: [],
      merges: [],
      explanations: [{ index: 0, reason: "текст" }],
    };
    expect(explanationsCoverAll(withExplain)).toBe(true);
  });

  it("пустой патч: объяснения не обязательны, изменений нет", () => {
    const empty: LlmPatch = { moves: [], skips: [], merges: [], explanations: [] };
    expect(changedIndices(empty)).toEqual([]);
    expect(explanationsCoverAll(empty)).toBe(true);
    expect(applyLlmPatch(draft, empty)).toHaveLength(3);
  });
});

describe("validatePlan: все классы нарушений", () => {
  const ctx = makeCtx({
    assignments: [
      asg({ id: "a1", due_date: "2026-12-07", estimated_minutes: 120, priority: 1 }),
      asg({ id: "a2", due_date: "2026-12-07", estimated_minutes: 120, priority: 2 }),
    ],
  });
  const validIds = new Set(["a1", "a2"]);

  it("валидный план -> valid", () => {
    const items = buildDeterministicDraft(ctx);
    const res = validatePlan(items, ctx, validIds);
    expect(res.valid).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it("бюджет дня: Σ planned > free -> invalid", () => {
    const over = [
      { day: "2026-12-01", assignment_id: "a1", course_id: null, title: "A", planned_minutes: 200, priority: 1, position: 0 },
      { day: "2026-12-01", assignment_id: "a2", course_id: null, title: "B", planned_minutes: 200, priority: 1, position: 1 },
    ];
    // 2*200 = 400 > free 240
    const res = validatePlan(over, ctx, validIds);
    expect(res.valid).toBe(false);
    expect(res.violations.some((v) => v.includes("2026-12-01"))).toBe(true);
  });

  it("мертвое задание (не в validIds) -> invalid", () => {
    const res = validatePlan(
      [
        { day: "2026-12-01", assignment_id: "dead", course_id: null, title: "X", planned_minutes: 30, priority: 1, position: 0 },
      ],
      ctx,
      validIds,
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some((v) => v.includes("dead"))).toBe(true);
  });

  it("day вне периода -> invalid", () => {
    const res = validatePlan(
      [
        { day: "2026-12-15", assignment_id: "a1", course_id: null, title: "X", planned_minutes: 30, priority: 1, position: 0 },
      ],
      ctx,
      validIds,
    );
    expect(res.valid).toBe(false);
    expect(res.violations.some((v) => v.includes("out of period"))).toBe(true);
  });

  it("planned_minutes вне [15,480] -> invalid", () => {
    expect(
      validatePlan(
        [
          { day: "2026-12-01", assignment_id: "a1", course_id: null, title: "X", planned_minutes: 10, priority: 1, position: 0 },
        ],
        ctx,
        validIds,
      ).valid,
    ).toBe(false);
    expect(
      validatePlan(
        [
          { day: "2026-12-01", assignment_id: "a1", course_id: null, title: "X", planned_minutes: 500, priority: 1, position: 0 },
        ],
        ctx,
        validIds,
      ).valid,
    ).toBe(false);
  });
});

describe("parseLlmPatch: деградация на невалидном входе", () => {
  it("валидный JSON-патч -> разбор", () => {
    const p = parseLlmPatch('{"moves":[{"index":0,"new_day":"2026-12-03","new_minutes":45}],"skips":[],"merges":[],"explanations":[{"index":0,"reason":"ok"}]}');
    expect(p).not.toBeNull();
    expect(p!.moves).toHaveLength(1);
  });

  it("не-JSON -> null", () => {
    expect(parseLlmPatch("это не json")).toBeNull();
  });

  it("markdown-ограждения допускаются", () => {
    const p = parseLlmPatch('```json\n{"moves":[],"skips":[],"merges":[],"explanations":[]}\n```');
    expect(p).not.toBeNull();
  });

  it("невалидный new_day -> null", () => {
    expect(parseLlmPatch('{"moves":[{"index":0,"new_day":"12/03"}],"skips":[],"merges":[],"explanations":[]}')).toBeNull();
  });

  it("отсутствующие ключи -> пустой патч", () => {
    const p = parseLlmPatch("{}");
    expect(p).toEqual({ moves: [], skips: [], merges: [], explanations: [] });
  });
});
