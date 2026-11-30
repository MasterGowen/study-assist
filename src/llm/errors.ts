/**
 * src/llm/errors.ts — типизированные ошибки LLMAdapter (tech spec §3.2, ADR-007).
 *
 * Воркеры деградируют, не падают: перехватывают эти классы и пишут
 * деградацию в agent_actions (например extract_failed), не роняя цикл.
 *
 * Поведение ретраев (в adapter.call):
 *   - TimeoutError / RateLimitError / ServerError(5xx) — ретраятся (2 ретрая,
 *     экспоненциальный backoff; для 429 — Retry-After, если задан);
 *   - InvalidResponse / AuthError — НЕ ретраятся.
 */

/** Базовая ошибка LLM-вызова. */
export class LLMError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Таймаут попытки (profile.timeout_ms). Ретраится. */
export class TimeoutError extends LLMError {}

/** HTTP 429: лимиты провайдера. Ретраится (Retry-After, если есть). */
export class RateLimitError extends LLMError {
  constructor(
    message: string,
    cause?: unknown,
    readonly retryAfterMs?: number,
  ) {
    super(message, cause);
  }
}

/** HTTP 5xx: сбой провайдера. Ретраится. */
export class ServerError extends LLMError {}

/** Ответ не-JSON или без choices[0].message.content. НЕ ретраится. */
export class InvalidResponse extends LLMError {}

/** HTTP 401/403: неверный ключ. НЕ ретраится. */
export class AuthError extends LLMError {}
