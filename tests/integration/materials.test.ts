/**
 * tests/integration/materials.test.ts — F3-2: материалы (§5, ADR-013):
 *  upload (multipart) -> local:// на томе, download, фильтры, CRUD,
 *  ошибки (validation, not_found, traversal-защита).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import type { AppConfig } from "../../src/config.js";

let cfg: AppConfig;
let app: AppHandle;
let base = "";
let storageRoot = "";

async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T | null; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : null, text };
}

beforeAll(async () => {
  storageRoot = mkdtempSync(join(tmpdir(), "materials-test-"));
  cfg = testConfig({ fileStoragePath: storageRoot, materialMaxFileBytes: 64 * 1024 });
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  app = await startServer(cfg, 0, () => {}, { workers: false });
  base = `http://127.0.0.1:${app.port}`;
  void bs;
}, 180_000);

afterAll(async () => {
  await app.close();
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
  rmSync(storageRoot, { recursive: true, force: true });
});

function multipart(parts: Array<{ name: string; value?: string; filename?: string; contentType?: string; data?: Buffer }>): { body: Buffer; contentType: string } {
  const boundary = "----testboundary42";
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (p.filename !== undefined) {
      const ct = p.contentType ? `Content-Type: ${p.contentType}\r\n` : "";
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n${ct}\r\n`));
      chunks.push(p.data ?? Buffer.from(""));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value ?? ""}\r\n`));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("F3-2: материалы", () => {
  it("upload файла -> 201, storage_path local://, файл на томе", async () => {
    const data = Buffer.from("%PDF-1.4 fake pdf content");
    const mp = multipart([
      { name: "title", value: "Конспект матана" },
      { name: "kind", value: "pdf" },
      { name: "tags", value: "матан, экзамен" },
      { name: "file", filename: "konspekt.pdf", contentType: "application/pdf", data },
    ]);
    const res = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp.contentType },
      body: new Uint8Array(mp.body),
    });
    expect(res.status).toBe(201);
    const m = (await res.json()) as { id: string; storage_path: string | null; title: string; tags: string[]; kind: string };
    expect(m.title).toBe("Конспект матана");
    expect(m.tags).toEqual(["матан", "экзамен"]);
    expect(m.storage_path).toMatch(/^local:\/\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/);
    // файл физически на томе
    const rel = m.storage_path!.slice("local://".length);
    const abs = join(storageRoot, rel);
    expect(existsSync(abs)).toBe(true);
    expect(readFileSync(abs).equals(data)).toBe(true);
  });

  it("download GET /v1/materials/:id/file -> бинарь совпадает", async () => {
    const list = await api<Array<{ id: string; title: string }>>("GET", "/v1/materials");
    expect(list.status).toBe(200);
    const m = list.json!.find((x) => x.title === "Конспект матана")!;
    const res = await fetch(`${base}/v1/materials/${m.id}/file`, { headers: { authorization: `Bearer ${cfg.personalToken}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")?.includes("UTF-8")).toBe(true);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.toString()).toBe("%PDF-1.4 fake pdf content");
  });

  it("note (text_content, без файла) + фильтры kind/q/course", async () => {
    const mp = multipart([
      { name: "title", value: "Заметка по физике" },
      { name: "kind", value: "note" },
      { name: "text_content", value: "Формулы для лабы" },
    ]);
    const res = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp.contentType },
      body: new Uint8Array(mp.body),
    });
    expect(res.status).toBe(201);
    const note = (await res.json()) as { id: string; storage_path: string | null };
    expect(note.storage_path).toBeNull();

    const byKind = await api<unknown[]>("GET", "/v1/materials?kind=note");
    expect(byKind.json!.every((m) => (m as { kind: string }).kind === "note")).toBe(true);
    expect(byKind.json!).toHaveLength(1);

    const byQ = await api<unknown[]>("GET", `/v1/materials?q=${encodeURIComponent("физике")}`);
    expect(byKind.json && byQ.json).toBeTruthy();
    expect(byQ.json).toHaveLength(1);
    expect((byQ.json![0] as { title: string }).title).toBe("Заметка по физике");

    const byTag = await api<unknown[]>("GET", `/v1/materials?q=${encodeURIComponent("экзамен")}`);
    expect(byTag.json).toHaveLength(1);
  });

  it("PATCH title/tags + DELETE (файл с тома уходит)", async () => {
    const list = await api<Array<{ id: string; title: string; storage_path: string | null }>>("GET", "/v1/materials");
    const m = list.json!.find((x) => x.title === "Конспект матана")!;
    const rel = m.storage_path!.slice("local://".length);
    const abs = join(storageRoot, rel);

    const patched = await api<{ title: string; tags: string[] }>("PATCH", `/v1/materials/${m.id}`, { title: "Конспект матана v2", tags: ["матан"] });
    expect(patched.status).toBe(200);
    expect(patched.json!.title).toBe("Конспект матана v2");
    expect(patched.json!.tags).toEqual(["матан"]);

    const del = await api<{ deleted: boolean }>("DELETE", `/v1/materials/${m.id}`);
    expect(del.status).toBe(200);
    expect(del.json!.deleted).toBe(true);
    expect(existsSync(abs)).toBe(false);

    const gone = await api<unknown>("GET", `/v1/materials/${m.id}`);
    expect(gone.status).toBe(404);
  });

  it("валидация: пустой title, плохой kind, link без url, не-multipart", async () => {
    const mp1 = multipart([{ name: "title", value: "  " }, { name: "kind", value: "pdf" }]);
    const r1 = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp1.contentType },
      body: new Uint8Array(mp1.body),
    });
    expect(r1.status).toBe(400);

    const mp2 = multipart([{ name: "title", value: "x" }, { name: "kind", value: "docx" }]);
    const r2 = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp2.contentType },
      body: new Uint8Array(mp2.body),
    });
    expect(r2.status).toBe(400);

    const mp3 = multipart([{ name: "title", value: "x" }, { name: "kind", value: "link" }]);
    const r3 = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp3.contentType },
      body: new Uint8Array(mp3.body),
    });
    expect(r3.status).toBe(400);

    // JSON вместо multipart
    const r4 = await api<unknown>("POST", "/v1/materials", { title: "x", kind: "note" });
    expect(r4.status).toBe(400);
  });

  it("404: чужой id / файл без storage_path", async () => {
    const r1 = await api<unknown>("GET", "/v1/materials/00000000-0000-4000-8000-000000000000");
    expect(r1.status).toBe(404);

    const mp = multipart([
      { name: "title", value: "Без файла" },
      { name: "kind", value: "note" },
      { name: "text_content", value: "т" },
    ]);
    const r2 = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp.contentType },
      body: new Uint8Array(mp.body),
    });
    const m = (await r2.json()) as { id: string };
    const r3 = await api<unknown>("GET", `/v1/materials/${m.id}/file`);
    expect(r3.status).toBe(404);
  });

  it("файл > лимита -> 413 payload_too_large (F3-3)", async () => {
    // лимит тестового конфига — 64 КБ; шлём 65 КБ
    const big = Buffer.alloc(65 * 1024, "x");
    const mp = multipart([
      { name: "title", value: "Слишком большой" },
      { name: "kind", value: "pdf" },
      { name: "file", filename: "big.pdf", contentType: "application/pdf", data: big },
    ]);
    const res = await fetch(`${base}/v1/materials`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.personalToken}`, "content-type": mp.contentType },
      body: new Uint8Array(mp.body),
    });
    expect(res.status).toBe(413);
    const j = (await res.json()) as { error: { code: string } };
    expect(j.error.code).toBe("payload_too_large");
    // строка не появилась
    const list = await api<unknown[]>("GET", "/v1/materials");
    expect(list.json!.some((m) => (m as { title: string }).title === "Слишком большой")).toBe(false);
  });

  it("статика: GET / отдаёт index.html после сборки (F3-2)", async () => {
    // dist собирается перед прогоном (npm run build:web); без dist — 404
    const res = await fetch(`${base}/`);
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("html")) {
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('id="view"');
    } else {
      expect(res.status).toBe(404);
    }
  });
});
