/**
 * src/services/monitoring/fetcher.ts — обход источника (F2-2, §3.3.3).
 *
 * fetchSource: HTTP GET (POST при parser_config.method='POST'); креденшелы
 * source_credentials (AES-GCM decrypt -> basic auth / Cookie-заголовок);
 * таймаут 30 c (AbortController); UA вежливого бота; повтор 1 раз
 * (сеть/таймаут/5xx/429). Сбой после повтора -> FetchSourceError.
 *
 * Поддерживаемые методы учёта (критерий F2-2 №7): none, basic
 * (login+secret), cookie (cookie_blob). OAuth-потоки/парсеры конкретных
 * LMS — вне v1 (F2-6). Ограничения: только http/https; тело ответа
 * читается как текст (бинарные форматы не поддерживаются).
 *
 * Принцип 7: секреты не попадают в логи/agent_actions — только заголовки.
 */
import type { DecryptedCredentials } from "../../db/sources.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const USER_AGENT = "StudyAssistBot/1.0 (personal study agent; polite crawler; +study-assist)";
const MAX_ATTEMPTS = 2; // 1 вызов + 1 повтор (spec §3.3.3)

export class FetchSourceError extends Error {
  constructor(message: string, readonly status?: number, readonly attempt?: number) {
    super(message);
    this.name = "FetchSourceError";
  }
}

export interface FetchSourceResult {
  status: number;
  text: string;
  ms: number;
  attempts: number;
}

export interface FetchSourceDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Повтор разрешён: сетевая ошибка/таймаут (status не задан), 5xx, 429. */
function isRetryable(status: number | undefined): boolean {
  if (status === undefined) return true;
  return status >= 500 || status === 429;
}

export async function fetchSource(
  url: string,
  parserConfig: Record<string, unknown> | null | undefined,
  creds: DecryptedCredentials | null,
  deps: FetchSourceDeps = {},
): Promise<FetchSourceResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new FetchSourceError(`fetch: invalid url '${url}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FetchSourceError(`fetch: unsupported protocol ${parsed.protocol}`);
  }

  const method: "GET" | "POST" = parserConfig?.method === "POST" ? "POST" : "GET";
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: "text/html, application/xhtml+xml, application/xml, application/json, text/*, */*",
  };
  if (creds?.cookie) headers["cookie"] = creds.cookie;
  if (creds?.login && creds?.secret != null) {
    headers["authorization"] = "Basic " + Buffer.from(`${creds.login}:${creds.secret}`).toString("base64");
  }
  if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(parsed, { method, headers, body: method === "POST" ? "" : undefined, signal: ac.signal });
      clearTimeout(timer);
      const text = await res.text();
      if (res.ok) {
        return { status: res.status, text, ms: Date.now() - started, attempts: attempt };
      }
      lastErr = new FetchSourceError(`fetch: HTTP ${res.status} from ${parsed.host}`, res.status, attempt);
      if (!isRetryable(res.status) || attempt === MAX_ATTEMPTS) throw lastErr;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof FetchSourceError) {
        lastErr = err;
        if (!isRetryable(err.status) || attempt === MAX_ATTEMPTS) throw err;
      } else {
        lastErr = err; // таймаут (AbortError) / сеть
        if (attempt === MAX_ATTEMPTS) throw new FetchSourceError(`fetch: ${String((err as Error)?.message ?? err)}`, undefined, attempt);
      }
    }
    if (attempt < MAX_ATTEMPTS) await sleep(500);
  }
  throw lastErr instanceof Error ? lastErr : new FetchSourceError(`fetch: ${String(lastErr)}`);
}
