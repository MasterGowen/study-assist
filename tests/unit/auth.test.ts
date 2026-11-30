/**
 * tests/unit/auth.test.ts — parseBearer / safeTokenEquals (чистые функции).
 */
import { describe, expect, it } from "vitest";
import { parseBearer, safeTokenEquals } from "../../src/core/auth.js";

describe("parseBearer", () => {
  it("корректный заголовок", () => {
    expect(parseBearer("Bearer abc.def-123")).toBe("abc.def-123");
    expect(parseBearer("bearer abc")).toBe("abc");
  });
  it("пустота/мусор -> null", () => {
    expect(parseBearer(undefined)).toBeNull();
    expect(parseBearer("")).toBeNull();
    expect(parseBearer("Basic abc")).toBeNull();
    expect(parseBearer("Bearer")).toBeNull();
    expect(parseBearer("Bearer   ")).toBeNull();
  });
});

describe("safeTokenEquals", () => {
  it("равные -> true", () => {
    expect(safeTokenEquals("same-token", "same-token")).toBe(true);
  });
  it("неравные -> false", () => {
    expect(safeTokenEquals("a", "b")).toBe(false);
    expect(safeTokenEquals("token-1", "token-2")).toBe(false);
  });
  it("разные длины -> false (без утечки по времени сравнения)", () => {
    expect(safeTokenEquals("short", "much-longer-token")).toBe(false);
  });
});
