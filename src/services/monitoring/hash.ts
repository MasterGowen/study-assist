/**
 * src/services/monitoring/hash.ts — external_id для элементов без ID (ADR-004, §2.3).
 *
 * «ID на источнике; при отсутствии — sha256 хэш нормализованного
 * содержимого (нормализация: strip HTML-тегов, lower-case, схлопывание
 * пробельных символов)». Дедуп на этом слое: повторный вызов для того же
 * контента даёт тот же external_id → UPSERT, новых записей нет.
 */
import { createHash } from "node:crypto";

/** Нормализация контента (§2.3): strip HTML-тегов, lower-case, схлопывание whitespace. */
export function normalizeContent(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** sha256 нормализованного контента — стабильный external_id. */
export function hashContent(raw: string): string {
  return createHash("sha256").update(normalizeContent(raw), "utf8").digest("hex");
}
