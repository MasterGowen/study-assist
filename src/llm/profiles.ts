/**
 * src/llm/profiles.ts — разрешение LLM-профилей (tech spec §3.2, §7, ADR-007).
 *
 * Источник конфигурации — по приоритету (переопределение БЕЗ рестарта,
 * читается на каждый вызов):
 *   1. agents.settings.llm.<profile> — частичное переопределение
 *      (ключи snake_case: base_url, api_key, model, max_tokens,
 *      timeout_ms, temperature);
 *   2. ENV: LLM_EXTRACTION_* / LLM_GENERATION_* (AppConfig, §7).
 *
 * `temperature` в ENV отсутствует (таблицы §7) — только settings,
 * дефолт по профилю: extraction = 0 (строго JSON), generation = 0.3.
 *
 * | профиль      | ENV-префикс         | деф. max_tokens | деф. timeout_ms | temperature |
 * |--------------|---------------------|-----------------|-----------------|-------------|
 * | extraction   | LLM_EXTRACTION_*    | 4096            | 120000          | 0           |
 * | generation   | LLM_GENERATION_*    | 2048            | 60000           | 0.3         |
 *
 * ollama и облачный OpenAI-compatible API взаимозаменяемы именно здесь
 * (base_url + api_key + model) — кода ollama-специфики нет (ADR-007).
 */
import type { AppConfig } from "../config.js";

export type LlmProfileName = "extraction" | "generation";

export interface ResolvedLlmProfile {
  name: LlmProfileName;
  base_url: string;
  api_key: string;
  model: string;
  max_tokens: number;
  timeout_ms: number;
  temperature: number;
}

export const DEFAULT_TEMPERATURE: Record<LlmProfileName, number> = {
  extraction: 0,
  generation: 0.3,
};

function str(v: unknown, d: string): string {
  return typeof v === "string" && v.length > 0 ? v : d;
}

function num(v: unknown, d: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d;
}

export function resolveLlmProfile(
  cfg: AppConfig,
  agentSettings: Record<string, unknown> | null | undefined,
  name: LlmProfileName,
): ResolvedLlmProfile {
  const base = name === "extraction" ? cfg.llmExtraction : cfg.llmGeneration;
  const override = (agentSettings?.llm as Record<string, unknown> | undefined)?.[name] as
    | Record<string, unknown>
    | undefined;
  return {
    name,
    base_url: str(override?.base_url, base.baseUrl),
    api_key: str(override?.api_key, base.apiKey),
    model: str(override?.model, base.model),
    max_tokens: num(override?.max_tokens, base.maxTokens),
    timeout_ms: num(override?.timeout_ms, base.timeoutMs),
    temperature:
      typeof override?.temperature === "number" && Number.isFinite(override.temperature)
        ? (override.temperature as number)
        : DEFAULT_TEMPERATURE[name],
  };
}
