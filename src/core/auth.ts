/**
 * src/core/auth.ts — аутентификация v1 (tech spec §5, §10-4: решение спецификации).
 *
 * Персональный инстанс (ADR-016):
 *   PWA  — Authorization: Bearer <PERSONAL_TOKEN> (ENV);
 *   бот  — chat_id -> users.telegram_user_id (линковка — F2-3/F3-1).
 * Ошибки — типизированные (src/api/http.ts): unauthorized (401) и т.п.
 */
import { timingSafeEqual } from "node:crypto";

/** Безопасное сравнение токенов (устойчиво к timing-атакам; разные длины = false). */
export function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Разбор Authorization: Bearer <token>. Возвращает null, если заголовок некорректен. */
export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m || !m[1]) return null;
  const token = m[1].trim();
  return token.length > 0 ? token : null;
}
