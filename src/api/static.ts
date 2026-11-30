/**
 * src/api/static.ts — F3-2: раздача web-клиента (web/dist, офлайн-сборка
 * esbuild: scripts/build-web.mjs).
 *
 * Пространство имён (GET/HEAD): '/', '/index.html', '/manifest.webmanifest',
 * '/sw.js', '/icons/*', '/assets/*'. Всё остальное (в т.ч. /v1/*) — API.
 * Защита от traversal: normalize + префикс корня; кэш: /assets/* — долгий
 * (имена с content-hash'ом), корневые файлы — no-cache.
 */
import { existsSync, statSync, createReadStream } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

const ASSET_PREFIXES = ["/assets/", "/icons/"];

export class StaticHandler {
  constructor(private readonly root: string) {}

  /** true — запрос обработан (200/404/405), false — не наш (API). */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? "/", "http://localhost");
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "validation", message: "bad url encoding" } }));
      return true;
    }
    if (path !== "/" && !path.startsWith("/index.html") && !ASSET_PREFIXES.some((p) => path.startsWith(p))) {
      return false;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "method_not_allowed", message: "GET/HEAD only" } }));
      return true;
    }
    const rel = path === "/" ? "index.html" : path.slice(1);
    const file = normalize(join(this.root, rel));
    if (!file.startsWith(this.root + sep) || file.includes(sep + ".." + sep)) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
      return true;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
      return true;
    }
    const headers: Record<string, string> = {
      "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": ASSET_PREFIXES.some((p) => path.startsWith(p)) ? "public, max-age=31536000, immutable" : "no-cache",
    };
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    createReadStream(file).pipe(res);
    return true;
  }
}
