/**
 * tests/unit/materials_path.test.ts — F3-3: сборка пути storage_path -> abs
 * (src/services/materials.ts, storagePathToAbs). Чистая функция, БД не
 * требуется. Формат local:// и структура тома <userId>/<materialId><ext>.
 */
import { describe, expect, it } from "vitest";
import { storagePathToAbs } from "../../src/services/materials.js";

const ROOT = "/data/files";

describe("storagePathToAbs: local:// -> abs в пределах корня", () => {
  it("корректный путь -> abs внутри корня", () => {
    expect(storagePathToAbs(ROOT, "local://u1/abc123.pdf")).toBe("/data/files/u1/abc123.pdf");
  });

  it("без схемы local:// -> notFound", () => {
    expect(() => storagePathToAbs(ROOT, "s3://bucket/key")).toThrow(/unsupported scheme/);
    expect(() => storagePathToAbs(ROOT, "file/u1/x.bin")).toThrow(/unsupported scheme/);
  });

  it("traversal (..) -> notFound", () => {
    expect(() => storagePathToAbs(ROOT, "local://u1/../../etc/passwd")).toThrow(/bad relative path|outside/);
  });

  it("абсолютный rel-путь (ведущий /) -> notFound", () => {
    expect(() => storagePathToAbs(ROOT, "local:///etc/passwd")).toThrow(/bad relative path|outside/);
  });

  it("выход за корень (prefix-обман) -> notFound", () => {
    // ROOT = /data/files; /data/filesX не является подкаталогом
    expect(() => storagePathToAbs(ROOT, "local://../filesX/secret")).toThrow(/bad relative path|outside/);
  });

  it("пустой rel после схемы -> notFound (не корень)", () => {
    expect(() => storagePathToAbs(ROOT, "local://")).toThrow();
  });
});
