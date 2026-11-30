/**
 * tests/unit/assignments.test.ts — F1-2 (unit):
 *  - машина статусов: ВСЕ пары 6x6 — допустимые проходят, недопустимые нет;
 *  - computeOverdue на фиксированном now (вычисляемый флаг, ADR-003).
 */
import { describe, expect, it } from "vitest";
import { canTransition, computeOverdue, TRANSITIONS, type AssignmentStatus } from "../../src/services/assignments.js";

const STATUSES: AssignmentStatus[] = ["todo", "in_progress", "submitted", "done", "graded", "canceled"];

const EXPECTED_ALLOWED: Record<AssignmentStatus, readonly AssignmentStatus[]> = {
  todo: ["in_progress", "submitted", "done", "canceled"],
  in_progress: ["submitted", "done", "canceled"],
  submitted: ["graded", "canceled"],
  done: ["graded"],
  graded: [],
  canceled: [],
};

describe("машина статусов (§3.1): полная таблица переходов", () => {
  it("таблица TRANSITIONS совпадает со спецификацией", () => {
    for (const from of STATUSES) {
      expect(TRANSITIONS[from]).toEqual(EXPECTED_ALLOWED[from]);
    }
  });

  it.each(STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as const)))(
    "переход %s -> %s: %s",
    (from, to) => {
      expect(canTransition(from, to)).toBe(EXPECTED_ALLOWED[from].includes(to));
    },
  );

  it("graded/canceled — тупики: исходящих переходов нет", () => {
    expect(TRANSITIONS.graded).toHaveLength(0);
    expect(TRANSITIONS.canceled).toHaveLength(0);
  });
});

describe("computeOverdue: вычисляемый флаг на фиксированном now", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const past = new Date("2026-11-30T09:00:00Z");
  const future = new Date("2026-12-02T09:00:00Z");

  it("todo с due_at < now -> true", () => {
    expect(computeOverdue("todo", past, now)).toBe(true);
  });

  it("in_progress с due_at < now -> true", () => {
    expect(computeOverdue("in_progress", past, now)).toBe(true);
  });

  it("submitted с due_at < now -> false (статус не 'открытый')", () => {
    expect(computeOverdue("submitted", past, now)).toBe(false);
  });

  it("done/graded/canceled -> всегда false", () => {
    expect(computeOverdue("done", past, now)).toBe(false);
    expect(computeOverdue("graded", past, now)).toBe(false);
    expect(computeOverdue("canceled", past, now)).toBe(false);
  });

  it("due_at в будущем -> false; due_at=null -> false", () => {
    expect(computeOverdue("todo", future, now)).toBe(false);
    expect(computeOverdue("todo", null, now)).toBe(false);
  });
});
