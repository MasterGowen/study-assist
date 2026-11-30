/**
 * types/ws.d.ts — офлайн-типы для пакета `ws` (@types/ws в локальном npm-кэше
 * нет, как и @types/pg — см. pg.d.ts). Только поверхность, которую
 * использует проект: серверный WebSocketServer (noServer + handleUpgrade)
 * и клиент (тесты: new WebSocket(url) + on('message')).
 */
declare module "ws" {
  import type { Duplex } from "node:stream";
  import type { IncomingMessage } from "node:http";

  export type RawData = Buffer;

  export declare class WebSocket {
    constructor(address: string, options?: { headers?: Record<string, string> });
    readonly readyState: number;
    static readonly CONNECTING: number;
    static readonly OPEN: number;
    static readonly CLOSING: number;
    static readonly CLOSED: number;
    on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: "open" | "close", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
  }

  export declare class WebSocketServer {
    constructor(options?: { noServer?: boolean });
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      cb: (ws: WebSocket) => void,
    ): void;
    on(event: "connection", listener: (ws: WebSocket, req: IncomingMessage) => void): this;
    on(event: "close", listener: () => void): this;
    close(cb?: () => void): void;
    readonly clients: Set<WebSocket>;
  }

  export declare function createServer(options?: { noServer?: boolean }): WebSocketServer;

  export default WebSocket;
}
