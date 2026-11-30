/**
 * src/api/http.ts — мини-роутер + единый формат ошибок (tech spec §5).
 *
 * Ошибки: {error: {code, message}}; коды: validation, not_found, conflict,
 * unauthorized, llm_unavailable (деградация задокументирована в ответе).
 * Публичный контракт — /v1 (принцип 14: ломающие изменения только в /v2).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { MultipartError, readMultipartBody } from "./multipart.js";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }

  static validation(message: string): ApiError {
    return new ApiError(400, "validation", message);
  }
  static unauthorized(message = "unauthorized"): ApiError {
    return new ApiError(401, "unauthorized", message);
  }
  static notFound(message = "not found"): ApiError {
    return new ApiError(404, "not_found", message);
  }
  static conflict(message: string): ApiError {
    return new ApiError(409, "conflict", message);
  }
  static llmUnavailable(message: string): ApiError {
    return new ApiError(503, "llm_unavailable", message);
  }
  static badRequest(message: string): ApiError {
    return new ApiError(400, "validation", message);
  }
}

export interface UserLike {
  id: string;
  display_name: string;
  timezone: string;
  locale: string;
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  userId: string;
  user: UserLike;
  log: (msg: string) => void;
}

export type Handler = (ctx: Ctx) => Promise<void> | void;

export type Middleware = (ctx: Ctx) => Promise<void> | void;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
  middlewares: Middleware[];
}

const MAX_BODY = 1024 * 1024; // 1 МБ (multipart — F3-3, отдельно)

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(data);
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw ApiError.badRequest("body too large");
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw ApiError.badRequest("invalid json body");
  }
}

function matchPath(pattern: string[], urlPath: string[]): boolean {
  if (pattern.length !== urlPath.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;
    if (p.startsWith(":")) continue;
    if (p !== urlPath[i]) return false;
  }
  return true;
}

export class Router {
  private routes: Route[] = [];

  constructor(private readonly opts: { multipartMaxBytes?: number } = {}) {}

  add(method: string, path: string, handler: Handler, middlewares: Middleware[] = []): this {
    this.routes.push({ method: method.toUpperCase(), segments: path.split("/").filter(Boolean), handler, middlewares });
    return this;
  }

  async dispatch(req: IncomingMessage, res: ServerResponse, log: (msg: string) => void): Promise<void> {
    const url = new URL(req.url ?? "/", "http://internal");
    const urlSegments = url.pathname.split("/").filter(Boolean);
    const route = this.routes.find(
      (r) => r.method === (req.method ?? "GET").toUpperCase() && matchPath(r.segments, urlSegments),
    );
    if (!route) {
      sendJson(res, 404, { error: { code: "not_found", message: `no route ${req.method} ${url.pathname}` } });
      return;
    }
    const params: Record<string, string> = {};
    route.segments.forEach((seg, i) => {
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(urlSegments[i] ?? "");
    });
    const ctx: Ctx = {
      req,
      res,
      params,
      query: url.searchParams,
      body: null,
      userId: "",
      user: { id: "", display_name: "", timezone: "", locale: "" },
      log,
    };
    try {
      const contentType = req.headers["content-type"];
      if ((req.method === "POST" || req.method === "PATCH" || req.method === "PUT") && contentType?.startsWith("application/json")) {
        ctx.body = await readJsonBody(req);
      } else if ((req.method === "POST" || req.method === "PUT") && contentType?.startsWith("multipart/form-data")) {
        ctx.body = await readMultipartBody(req, contentType, this.opts.multipartMaxBytes);
      }
      for (const mw of route.middlewares) await mw(ctx);
      await route.handler(ctx);
    } catch (err) {
      if (err instanceof MultipartError) {
        log(`api ${req.method} ${url.pathname} -> ${err.status} multipart: ${err.message}`);
        sendJson(res, err.status, {
          error: { code: err.status === 413 ? "payload_too_large" : "validation", message: err.message },
        });
        return;
      }
      if (err instanceof ApiError) {
        log(`api ${req.method} ${url.pathname} -> ${err.status} ${err.code}: ${err.message}`);
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      // Не-ApiError — внутренняя ошибка; детали — в лог, клиенту — 500
      log(`api ${req.method} ${url.pathname} -> 500: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
    }
  }
}
