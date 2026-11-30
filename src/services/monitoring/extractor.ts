/**
 * src/services/monitoring/extractor.ts — Extractor (F2-2, §3.2/§3.3.3, ADR-004).
 *
 * `extract(raw, source)` -> LLMAdapter.extract (профиль extraction,
 * temperature 0, ретраи F1-1) -> строгая валидация JSON-схемы
 * (parseExtraction). external_id: устойчивый ID с источника, если LLM
 * его видел; иначе слой persist подставляет hashContent (body || title)
 * по §2.3 — дедуп повторных обходов.
 *
 * Сбой (принцип 6): LLM-ошибка или невалидный ответ -> agent_actions
 * 'extract_failed' + проброс ошибки в MonitorWorker: цикл помечает
 * источник (last_status='extract_error'), элементы НЕ создаются.
 *
 * F2-6 (лимиты входа LLM): перед промптом raw-текст проходит
 * prepareRawText (выкидывает навигацию/подвалы/скрипты, схлопывает
 * пробелы, обрезает до maxRawChars c маркером). Лимит —
 * cfg.extractionMaxRawChars (ENV EXTRACTION_MAX_RAW_CHARS),
 * override по источнику: parser_config.max_raw_chars.
 */
import type { LLMAdapter } from "../../llm/adapter.js";
import { ExtractorError, buildExtractionPrompt, parseExtraction, prepareRawText, resolveMaxRawChars, type ExtractedItem } from "../../llm/prompts/extractor.js";
import type { SourceRow } from "../../db/sources.js";
import { logAgentAction } from "../../db/audit.js";

export interface ExtractorDeps {
  /** F2-6: глобальный лимит raw-символов (default из config). */
  maxRawChars?: number;
}

export class Extractor {
  constructor(
    private readonly adapter: LLMAdapter,
    private readonly deps: ExtractorDeps = {},
  ) {}

  /**
   * Извлечение элементов из сырого содержимого источника.
   * @throws FetchSourceError|ExtractorError|LLM-ошибки F1-1 (цикл -> error по источнику)
   */
  async extract(
    agentId: string,
    runId: number | null,
    source: SourceRow,
    rawText: string,
  ): Promise<ExtractedItem[]> {
    const maxChars = resolveMaxRawChars(source.parser_config, this.deps.maxRawChars ?? 60_000);
    const prepared = prepareRawText(rawText, maxChars);
    const today = new Date().toISOString().slice(0, 10);
    const prompt = buildExtractionPrompt(source.parser_config, prepared, today);
    let value: unknown;
    try {
      value = await this.adapter.extract("extraction", prompt, { agentId, runId });
    } catch (err) {
      await logAgentAction({
        agentId,
        runId,
        action: "extract_failed",
        entity: { type: "source", id: source.id },
        payload: { error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
    try {
      return parseExtraction(value);
    } catch (err) {
      await logAgentAction({
        agentId,
        runId,
        action: "extract_failed",
        entity: { type: "source", id: source.id },
        payload: { error: err instanceof Error ? err.message : String(err) },
      });
      throw err instanceof ExtractorError ? err : new ExtractorError(`extract: ${err instanceof Error ? err.message : String(err)}`, err);
    }
  }
}
