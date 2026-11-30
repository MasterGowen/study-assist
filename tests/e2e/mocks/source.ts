/**
 * tests/e2e/mocks/source.ts — F4-1: мок HTTP-источника (реальный HTTP,
 * управляемое содержимое). Альтернатива «реального сайта» — та же
 * семантика для MonitorWorker (fetch -> extract).
 */
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockSource {
  url: string;
  /** HTML, который вернёт источник (по умолчанию — публичная страница). */
  setHtml(html: string): void;
  /** true -> 500 (fetch_error, критерий деградации). */
  setFail(fail: boolean): void;
  /** Запросы к источнику (аудит: обходы не «пропали»). */
  requests(): number;
  stop(): Promise<void>;
}

export async function createMockSource(initialHtml: string = "<html><body>e2e source</body></html>"): Promise<MockSource> {
  let html = initialHtml;
  let fail = false;
  let requests = 0;
  const server: Server = httpCreateServer((req, res) => {
    requests++;
    if (fail) {
      res.writeHead(500);
      res.end("boom");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    setHtml: (h: string) => (html = h),
    setFail: (f: boolean) => (fail = f),
    requests: () => requests,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}
