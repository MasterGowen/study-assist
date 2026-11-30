/**
 * src/api/ws.ts — WS-канал /v1/ws (F2-3, §3.2).
 *
 * Upgrade на том же HTTP-сервере (один процесс, ADR-014). Auth — токен из
 * query-string (?token=...): заголовки при upgrade не читать нельзя
 * (WebSocket-хендшейк), timing-safe сравнение — как REST Bearer.
 * Неверный токен -> 401 на хендшейке (клиент видит закрытие без hello).
 *
 * Регистрация клиента: bootstrap-пользователь (персональный инстанс, §6).
 * События (server -> client): { event, data, ts } — см. webChannel.ts.
 */
import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import { safeTokenEquals } from "../core/auth.js";
import { getFirstUser } from "../db/users.js";
import type { WebChannel } from "../services/delivery/webChannel.js";

export interface AttachWsOpts {
  personalToken: string;
  channel: WebChannel;
  log?: (msg: string) => void;
}

export function attachWebSocket(server: Server, opts: AttachWsOpts): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/v1/ws") {
      // чужой upgrade (не наш путь) — закрываем, не разбираем
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token") ?? "";
    if (!safeTokenEquals(token, opts.personalToken)) {
      opts.log?.("[ws] upgrade rejected: bad token");
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      getFirstUser()
        .then((user) => {
          if (!user) {
            ws.close(1011, "bootstrap user missing");
            return;
          }
          opts.channel.add(user.id, ws);
          ws.on("close", () => opts.channel.remove(user.id, ws));
          ws.on("error", () => {});
          ws.send(JSON.stringify({ event: "hello", data: { user_id: user.id }, ts: new Date().toISOString() }));
        })
        .catch((err) => {
          opts.log?.(`[ws] user lookup failed: ${err instanceof Error ? err.message : String(err)}`);
          ws.close(1011, "db error");
        });
    });
  });
  return wss;
}
