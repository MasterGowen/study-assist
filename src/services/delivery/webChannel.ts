/**
 * src/services/delivery/webChannel.ts — WS-канал доставки (F2-3, §3.2).
 *
 * WebChannel = реестр подключённых WS-клиентов по userId + push событий.
 * Сами сокеты управляет src/api/ws.ts (upgrade /v1/ws, auth по token).
 *
 * Протокол (server -> client): JSON { event, data, ts }, event:
 *   - 'notification' — новая запись notifications (webchat-доставка, enqueue);
 *   - 'scraped'      — новый элемент, ожидающий подтверждения (F2-2);
 *   - 'agenda'       — смена повестки/плана (F2-4).
 * Клинты сами перезапрашивают состояние (GET /v1/...); события — только
 * сигнал «перечитай» (идемпотентность клиента, ADR-014 один процесс).
 */
import { WebSocket } from "ws";

export class WebChannel {
  private readonly clients = new Map<string, Set<WebSocket>>();

  add(userId: string, ws: WebSocket): void {
    let set = this.clients.get(userId);
    if (!set) {
      set = new Set();
      this.clients.set(userId, set);
    }
    set.add(ws);
  }

  remove(userId: string, ws: WebSocket): void {
    const set = this.clients.get(userId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.clients.delete(userId);
  }

  connectedCount(userId: string): number {
    return this.clients.get(userId)?.size ?? 0;
  }

  /**
   * Push события всем сокетам пользователя. Неподключённые клиенты
   * ничего не теряют: строка уже в notifications/scraped_items (feed),
   * событие — лишь сигнал. Ошибки отправки не бросают наружу (мёртвый
   * сокет уйдёт по 'close').
   */
  push(userId: string, event: string, data: Record<string, unknown>): void {
    const set = this.clients.get(userId);
    if (!set || set.size === 0) return;
    const msg = JSON.stringify({ event, data, ts: new Date().toISOString() });
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(msg);
        } catch {
          /* сокет закроется сам; remove по 'close' */
        }
      }
    }
  }

  closeAll(): void {
    for (const set of this.clients.values()) {
      for (const ws of set) {
        try {
          ws.close(1001, "server shutting down");
        } catch {
          /* ignore */
        }
      }
    }
    this.clients.clear();
  }
}
