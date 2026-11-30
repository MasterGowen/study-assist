/**
 * src/llm/adapter.ts — LLMAdapter (tech spec §3.2, ADR-007).
 *
 * Один адаптер, протокол OpenAI-compatible:
 *   POST {base_url}/chat/completions  {model, messages, max_tokens, temperature}
 *
 * Методы (§3.2):
 *   - generate(profile, prompt, opts?) -> string
 *   - extract<T>(profile, input, opts?) -> T   (ответ должен быть JSON;
 *     терпимо к markdown-ограждениям ```json ... ```)
 *
 * Поведение `call` (spec §3.2 «таймаут, ретраи (2, backoff), лимиты токенов»):
 *   - таймаут = profile.timeout_ms (AbortController на попытку);
 *   - ретраи: 2 ретрая (итого 3 попытки) с экспоненциальным backoff
 *     (retryBaseMs * 2^(n-1)); ретраятся TimeoutError, RateLimitError,
 *     ServerError(5xx); НЕ ретраятся InvalidResponse, AuthError, прочие 4xx;
 *   - 429: если заголовок Retry-After (сек) — берётся как задержка;
 *   - лимиты токенов: max_tokens/temperature из разрешённого профиля
 *     (agents.settings.llm.<profile> -> ENV, см. profiles.ts).
 *
 * Аудит (ADR-007, наблюдаемость расходов): КАЖДАЯ попытка пишется в
 * agent_actions (action='llm_call', payload={profile, model, tokens_in,
 * tokens_out, ms, ok, attempt, error?}). Без agent-контекста (opts.agentId
 * не задан) — bootstrap-агент (tech spec F1-1).
 *
 * Профили и ENV-фолбэки:
 *   | профиль    | ENV                     | деф. max_tokens | деф. timeout_ms | temperature |
 *   |------------|-------------------------|-----------------|-----------------|-------------|
 *   | extraction | LLM_EXTRACTION_*        | 4096            | 120000          | 0           |
 *   | generation | LLM_GENERATION_*        | 2048            | 60000           | 0.3         |
 * Переопределение в agents.settings.llm.<profile> (snake_case-ключи) —
 * без рестарта: разрешение происходит на каждый вызов.
 */
import type { AppConfig } from "../config.js";
import { logAgentAction, getBootstrapAgentId } from "../db/audit.js";
import { getFirstUser } from "../db/users.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { resolveLlmProfile, type LlmProfileName, type ResolvedLlmProfile } from "./profiles.js";
import { AuthError, InvalidResponse, LLMError, RateLimitError, ServerError, TimeoutError } from "./errors.js";

export interface LlmUsage {
  tokens_in: number;
  tokens_out: number;
}

export interface LlmCallResult {
  content: string;
  model: string;
  usage: LlmUsage;
}

/** Параметры конкретного вызова (опционально). */
export interface LlmCallOptions {
  /** Агент-инициатор аудита; по умолчанию — bootstrap-агент. */
  agentId?: string;
  /** run_id, если вызов идёт внутри agent_runs (ADR-016). */
  runId?: number | null;
  /**
   * settings агента. Не задан -> подтягиваются из БД (bootstrap-агент).
   * Передавать из оркестрации, где агент уже известен (избежать доп. запроса).
   */
  agentSettings?: Record<string, unknown> | null;
}

export interface LlmCallAuditEntry {
  agentId: string;
  runId: number | null;
  profile: LlmProfileName;
  model: string;
  tokens_in: number;
  tokens_out: number;
  ms: number;
  ok: boolean;
  attempt: number;
  error?: string;
}

export interface LlmAdapterDeps {
  cfg: AppConfig;
  /** Точка входа HTTP; по умолчанию глобальный fetch (инжект для тестов). */
  fetchImpl?: typeof fetch;
  /** Задержка backoff; по умолчанию setTimeout (инжект для тестов). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Запись аудита; по умолчанию — agent_actions в БД (best-effort).
   * Инжект в unit-тестах.
   */
  audit?: (entry: LlmCallAuditEntry) => Promise<void> | void;
  /** Базовая задержка backoff, мс (деф. 500: 500, 1000). */
  retryBaseMs?: number;
}

const MAX_ATTEMPTS = 3; // 1 вызов + 2 ретрая (spec §3.2)

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function defaultAudit(entry: LlmCallAuditEntry): Promise<void> {
  return logAgentAction({
    agentId: entry.agentId,
    runId: entry.runId,
    action: "llm_call",
    payload: {
      profile: entry.profile,
      model: entry.model,
      tokens_in: entry.tokens_in,
      tokens_out: entry.tokens_out,
      ms: entry.ms,
      ok: entry.ok,
      attempt: entry.attempt,
      ...(entry.error ? { error: entry.error } : {}),
    },
  }).then(() => undefined);
}

export class LLMAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly audit: (entry: LlmCallAuditEntry) => Promise<void> | void;
  private readonly retryBaseMs: number;

  constructor(private readonly deps: LlmAdapterDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.audit = deps.audit ?? defaultAudit;
    this.retryBaseMs = deps.retryBaseMs ?? 500;
  }

  /**
   * Генерация текста (§3.2: LLMAdapter.generate(profile, prompt): string).
   */
  async generate(profile: LlmProfileName, prompt: string, opts: LlmCallOptions = {}): Promise<string> {
    const res = await this.call(profile, [{ role: "user", content: prompt }], opts);
    return res.content;
  }

  /**
   * Извлечение структурированных данных (§3.2: extract(profile, input)).
   * Ответ LLM должен быть JSON (markdown-ограждения допускаются);
   * валидацию СХЕМЫ (ExtractedItem[]) делает вызывающий (Extractor, F1-3).
   */
  async extract<T = unknown>(profile: LlmProfileName, input: string, opts: LlmCallOptions = {}): Promise<T> {
    const res = await this.call(profile, [{ role: "user", content: input }], opts);
    return parseJsonLoose<T>(res.content);
  }

  /**
   * Ядро: разрешение профиля -> HTTP-попытка с ретраями -> аудит КАЖДОЙ попытки.
   * Возвращает content+usage; бросает типизированную ошибку после исчерпания.
   */
  private async call(
    profileName: LlmProfileName,
    messages: Array<{ role: string; content: string }>,
    opts: LlmCallOptions,
  ): Promise<LlmCallResult> {
    const { cfg } = this.deps;
    // settings: из opts (если переданы) или bootstrap-агента (БД)
    const agentSettings = opts.agentSettings !== undefined ? opts.agentSettings : await this.bootstrapSettings();
    const profile = resolveLlmProfile(cfg, agentSettings, profileName);
    const agentId = (await this.resolveAgentId(opts.agentId)) ?? "00000000-0000-0000-0000-000000000000";

    const url = `${profile.base_url.replace(/\/+$/, "")}/chat/completions`;
    const body = JSON.stringify({
      model: profile.model,
      messages,
      max_tokens: profile.max_tokens,
      temperature: profile.temperature,
    });

    let lastError: LLMError | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const startedAt = Date.now();
      let result: LlmCallResult | null = null;
      let error: LLMError | null = null;
      let retryAfterMs: number | undefined;
      try {
        result = await this.attempt(url, body, profile);
      } catch (err) {
        error = toLlmError(err);
        if (error instanceof RateLimitError) retryAfterMs = error.retryAfterMs;
      }
      const ms = Date.now() - startedAt;

      // Аудит КАЖДОЙ попытки (spec §3.2: наблюдаемость расходов, ADR-007)
      await this.safeAudit({
        agentId,
        runId: opts.runId ?? null,
        profile: profileName,
        model: result?.model ?? profile.model,
        tokens_in: result?.usage.tokens_in ?? 0,
        tokens_out: result?.usage.tokens_out ?? 0,
        ms,
        ok: result !== null,
        attempt,
        error: error?.message,
      });

      if (result) return result;
      lastError = error;
      const retryable = error instanceof TimeoutError || error instanceof RateLimitError || error instanceof ServerError;
      if (!retryable || attempt === MAX_ATTEMPTS) throw lastError;
      const delay = retryAfterMs ?? this.retryBaseMs * 2 ** (attempt - 1);
      await this.sleep(delay);
    }
    throw lastError ?? new LLMError("llm: unreachable");
  }

  /** Одна HTTP-попытка: таймаут (AbortController), разбор ответа. */
  private async attempt(url: string, body: string, profile: ResolvedLlmProfile): Promise<LlmCallResult> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), profile.timeout_ms);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${profile.api_key}`,
        },
        body,
        signal: ac.signal,
      });
    } catch (err) {
      // AbortController -> abort; сетевые сбои (ECONNREFUSED и т.п.) тоже -> TimeoutError?
      // Нет: сетевой сбой — это ServerError (ретраится), abort — TimeoutError.
      if (err instanceof Error && err.name === "AbortError") throw new TimeoutError(`llm: timeout after ${profile.timeout_ms} ms`);
      throw new ServerError(`llm: network error: ${err instanceof Error ? err.message : String(err)}`, err);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      throw new RateLimitError(`llm: 429 rate limited`, undefined, Number.isFinite(ra) && ra >= 0 ? ra * 1000 : undefined);
    }
    if (res.status === 401 || res.status === 403) throw new AuthError(`llm: ${res.status} auth error`);
    if (!res.ok) throw new ServerError(`llm: ${res.status} ${text.slice(0, 200)}`);

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new InvalidResponse(`llm: non-JSON response: ${text.slice(0, 200)}`, err);
    }
    const choice = (json as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
    if (typeof choice !== "string") throw new InvalidResponse("llm: response without choices[0].message.content");

    const usage = (json as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
    return {
      content: choice,
      model: (json as { model?: string }).model ?? profile.model,
      usage: {
        tokens_in: usage?.prompt_tokens ?? 0,
        tokens_out: usage?.completion_tokens ?? 0,
      },
    };
  }

  private async bootstrapSettings(): Promise<Record<string, unknown> | null> {
    try {
      const user = await getFirstUser();
      if (!user) return null;
      const agent = await getActiveAgentByUserId(user.id);
      return agent?.settings ?? null;
    } catch {
      return null; // БД недоступна -> ENV-фолбэк
    }
  }

  private async resolveAgentId(explicit?: string): Promise<string | null> {
    if (explicit) return explicit;
    try {
      return await getBootstrapAgentId();
    } catch {
      return null; // БД недоступна -> плейсхолдер (аудит best-effort)
    }
  }

  private async safeAudit(entry: LlmCallAuditEntry): Promise<void> {
    try {
      await this.audit(entry);
    } catch (err) {
      console.error("[llm] audit failed:", err instanceof Error ? err.message : err);
    }
  }
}

/** JSON из ответа LLM: терпимо к ```json ... ``` (ollama/часть облачных моделей). */
export function parseJsonLoose<T>(content: string): T {
  let text = content.trim();
  const fence = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fence && fence[1]) text = fence[1].trim();
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new InvalidResponse(`llm: extract: response is not JSON: ${text.slice(0, 200)}`, err);
  }
}

function toLlmError(err: unknown): LLMError {
  if (err instanceof LLMError) return err;
  return new ServerError(`llm: unexpected: ${err instanceof Error ? err.message : String(err)}`, err);
}
