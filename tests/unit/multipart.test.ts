/**
 * tests/unit/multipart.test.ts — F3-2: парсер multipart/form-data
 * (src/api/multipart.ts). БД не требуется.
 */
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { boundaryFrom, MultipartError, parseMultipart, readMultipartBody } from "../../src/api/multipart.js";

function buildBody(boundary: string, parts: Array<{ headers: string; content: string }>): Buffer {
  let out = "";
  for (const p of parts) out += `--${boundary}\r\n${p.headers}\r\n\r\n${p.content}\r\n`;
  out += `--${boundary}--\r\n`;
  return Buffer.from(out, "utf8");
}

describe("boundaryFrom", () => {
  it("задаёт/снимает кавычки", () => {
    expect(boundaryFrom("multipart/form-data; boundary=AaB039")).toBe("AaB039");
    expect(boundaryFrom('multipart/form-data; boundary="x-y"')).toBe("x-y");
    expect(boundaryFrom("application/json")).toBeNull();
    expect(boundaryFrom(undefined)).toBeNull();
  });
});

describe("parseMultipart: поля и файлы", () => {
  it("поле + файл", () => {
    const body = buildBody("B", [
      { headers: 'Content-Disposition: form-data; name="title"', content: "Материал" },
      { headers: 'Content-Disposition: form-data; name="kind"', content: "pdf" },
      {
        headers: 'Content-Disposition: form-data; name="file"; filename="otchet.pdf"\r\nContent-Type: application/pdf',
        content: "%PDF-1.4 fake",
      },
    ]);
    const r = parseMultipart(body, "B");
    expect(r.fields).toEqual({ title: "Материал", kind: "pdf" });
    expect(r.files).toHaveLength(1);
    expect(r.files[0]!.field).toBe("file");
    expect(r.files[0]!.filename).toBe("otchet.pdf");
    expect(r.files[0]!.contentType).toBe("application/pdf");
    expect(r.files[0]!.data.toString("utf8")).toBe("%PDF-1.4 fake");
  });

  it("только поля; пустое значение — пустая строка", () => {
    const body = buildBody("B", [
      { headers: 'Content-Disposition: form-data; name="a"', content: "1" },
      { headers: 'Content-Disposition: form-data; name="b"', content: "" },
    ]);
    const r = parseMultipart(body, "B");
    expect(r.fields).toEqual({ a: "1", b: "" });
    expect(r.files).toHaveLength(0);
  });

  it("несколько файлов в разных полях", () => {
    const body = buildBody("B", [
      { headers: 'Content-Disposition: form-data; name="file"; filename="a.txt"', content: "AAA" },
      { headers: 'Content-Disposition: form-data; name="file"; filename="b.txt"', content: "BBB" },
    ]);
    const r = parseMultipart(body, "B");
    expect(r.files.map((f) => f.filename)).toEqual(["a.txt", "b.txt"]);
    expect(r.files.map((f) => f.data.toString())).toEqual(["AAA", "BBB"]);
  });

  it("бинарные данные без потери (null-байты)", () => {
    const bin = Buffer.from([0, 1, 2, 0xff, 0, 3]);
    const header = `--B\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const out = Buffer.concat([Buffer.from(header, "utf8"), bin, Buffer.from("\r\n--B--\r\n", "utf8")]);
    const r = parseMultipart(out, "B");
    expect(r.files[0]!.data.equals(bin)).toBe(true);
  });
});

describe("readMultipartBody (стрим)", () => {
  it("собирает тело из чанков", async () => {
    const full = buildBody("B", [{ headers: 'Content-Disposition: form-data; name="t"', content: "hello" }]);
    const chunks = [full.subarray(0, 5), full.subarray(5)];
    const req = Readable.from(chunks) as unknown as import("node:http").IncomingMessage;
    const r = await readMultipartBody(req, "multipart/form-data; boundary=B");
    expect(r.fields).toEqual({ t: "hello" });
  });

  it("без boundary -> MultipartError", async () => {
    const req = Readable.from([Buffer.from("x")]) as unknown as import("node:http").IncomingMessage;
    await expect(readMultipartBody(req, "application/json")).rejects.toThrow(MultipartError);
  });

  it("превышение лимита -> MultipartError со статусом 413 (F3-3)", async () => {
    const big = Buffer.alloc(1024, "a");
    const req = Readable.from([big]) as unknown as import("node:http").IncomingMessage;
    await expect(readMultipartBody(req, "multipart/form-data; boundary=B", 100)).rejects.toSatisfy(
      (e: unknown) => e instanceof MultipartError && e.status === 413,
    );
    // прочие ошибки multipart остаются 400
    await expect(readMultipartBody(Readable.from([Buffer.from("x")]) as never, "application/json")).rejects.toSatisfy(
      (e: unknown) => e instanceof MultipartError && e.status === 400,
    );
  });
});
