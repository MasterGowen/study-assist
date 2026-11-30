/**
 * src/server.ts — единый процесс: REST API + WS + in-process воркеры (ADR-014).
 *
 * F0-2 (каркас): поднимает HTTP-сервер, служебный GET /v1/health
 * (health-пинг — часть каркаса, в таблице API §5 не фигурирует).
 * Роуты §5 и воркеры подключаются последующими задачами.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig } from "./config.js";

export interface AppHandle {
  server: Server;
  port: number;
  close: () => Promise<void>;
}

export function createApp(): (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void {
  return (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && (url === "/v1/health" || url === "/v1/health/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: `no route ${req.method} ${url}` } }));
  };
}

export function startServer(port: number, log = console.log): Promise<AppHandle> {
  return new Promise((resolve, reject) => {
    const server = createServer(createApp());
    server.once("error", reject);
    server.listen(port, () => {
      const addr = server.address() as AddressInfo;
      server.removeListener("error", reject);
      log(`[server] started on :${addr.port} (node:${process.version})`);
      resolve({
        server,
        port: addr.port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

/** CLI-вход: npm run start */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")) {
  const cfg = loadConfig();
  void startServer(cfg.appPort).catch((err) => {
    console.error("[server] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
