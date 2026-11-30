/**
 * src/llm/prompts/planner.ts — промпт-контракт LLM-подстройки плана (F1-4,
 * tech spec §3.1 PlannerService.llmRefine, ADR-015).
 *
 * LLM получает детерминированный черновик + контекст и обязан вернуть
 * СТРОГИЙ JSON-патч:
 *   {
 *     "moves":        [{ "index": <int черновика>, "new_day": "YYYY-MM-DD", "new_minutes": <int> }],
 *     "skips":        [{ "index": <int>, "reason": "<text>" }],
 *     "merges":       [{ "a": <int>, "b": <int> }],        // только блоки одного задания
 *     "explanations": [{ "index": <int>, "reason": "<text>" }]
 *   }
 * Обязательное условие (сервер проверяет): объяснение (reason, непустое)
 * для ИЗМЕНЕНИЯ каждого затронутого блока. ЛЮБое нарушение формата,
 * выход индексов/дат/минут за пределы -> сервер откатывает к черновику
 * (деградация без потери функции, ADR-015).
 */
import type { PlanItemDraft } from "../../services/planner.js";

export interface LlmPatch {
  moves: Array<{ index: number; new_day: string; new_minutes?: number }>;
  skips: Array<{ index: number; reason?: string }>;
  merges: Array<{ a: number; b: number }>;
  explanations: Array<{ index: number; reason: string }>;
}

export interface RefineContextInfo {
  classesToday: string; // «чт 12:00–13:30 Матанализ (seminar)» или «нет»
  classesTomorrow: string;
  examsThisWeek: string;
  weekends: string; // «сб 28.11, вс 29.11»
  energy: string; // «28.11: 3/5» или «нет данных»
}

const EMPTY_PATCH: LlmPatch = { moves: [], skips: [], merges: [], explanations: [] };

/** Строгий разбор JSON-патча; null — любой неформат (деградация -> черновик). */
export function parseLlmPatch(content: string): LlmPatch | null {
  let parsed: unknown;
  try {
    const text = content.trim();
    const body = text.startsWith("```") ? text.replace(/^```[a-z]*\n?/i, "").replace(/```\s*$/, "").trim() : text;
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  const patch: LlmPatch = { moves: [], skips: [], merges: [], explanations: [] };

  if (o.moves !== undefined) {
    if (!Array.isArray(o.moves)) return null;
    for (const m of o.moves) {
      if (typeof m !== "object" || m === null) return null;
      const mm = m as Record<string, unknown>;
      if (typeof mm.index !== "number" || !Number.isInteger(mm.index)) return null;
      if (typeof mm.new_day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(mm.new_day)) return null;
      if (mm.new_minutes !== undefined && (typeof mm.new_minutes !== "number" || !Number.isInteger(mm.new_minutes))) return null;
      patch.moves.push({ index: mm.index, new_day: mm.new_day, new_minutes: mm.new_minutes as number | undefined });
    }
  }
  if (o.skips !== undefined) {
    if (!Array.isArray(o.skips)) return null;
    for (const s of o.skips) {
      if (typeof s !== "object" || s === null) return null;
      const ss = s as Record<string, unknown>;
      if (typeof ss.index !== "number" || !Number.isInteger(ss.index)) return null;
      patch.skips.push({ index: ss.index, reason: typeof ss.reason === "string" ? ss.reason : undefined });
    }
  }
  if (o.merges !== undefined) {
    if (!Array.isArray(o.merges)) return null;
    for (const g of o.merges) {
      if (typeof g !== "object" || g === null) return null;
      const gg = g as Record<string, unknown>;
      if (typeof gg.a !== "number" || !Number.isInteger(gg.a) || typeof gg.b !== "number" || !Number.isInteger(gg.b)) return null;
      patch.merges.push({ a: gg.a, b: gg.b });
    }
  }
  if (o.explanations !== undefined) {
    if (!Array.isArray(o.explanations)) return null;
    for (const e of o.explanations) {
      if (typeof e !== "object" || e === null) return null;
      const ee = e as Record<string, unknown>;
      if (typeof ee.index !== "number" || !Number.isInteger(ee.index)) return null;
      if (typeof ee.reason !== "string") return null;
      patch.explanations.push({ index: ee.index, reason: ee.reason });
    }
  }
  return patch;
}

/** Промпт подстройки (строгой JSON-конвенции, без свободного текста). */
export function buildRefinePrompt(draft: PlanItemDraft[], ctx: RefineContextInfo, period: { start: string; end: string }): string {
  const draftJson = JSON.stringify(
    draft.map((d, i) => ({
      index: i,
      day: d.day,
      assignment_id: d.assignment_id,
      title: d.title,
      minutes: d.planned_minutes,
    })),
    null,
    2,
  );
  return [
    `Период плана: ${period.start} .. ${period.end} (блоки можно размещать только в этих днях).`,
    "Ты — планировщик учёбы. Ниже детерминированный черновик плана (блоки с index).",
    "Ты МОЖЕШЬ: перенести блок (moves), объединить два блока ОДНОГО задания (merges),",
    "убрать блок (skips). Не изменяй title/assignment_id. Возвращай ТОЛЬКО JSON, без пояснений:",
    "",
    '{',
    '  "moves": [{"index": <int>, "new_day": "YYYY-MM-DD", "new_minutes": <int 15-480>}],',
    '  "skips": [{"index": <int>, "reason": "<text>"}],',
    '  "merges": [{"a": <int>, "b": <int>}],',
    '  "explanations": [{"index": <int>, "reason": "<text>"}]',
    "}",
    "",
    "ОБЯЗАТЕЛЬНО: в explanations — непустое reason для каждого изменённого блока",
    "(для merges — для обоих a и b). Если менять нечего — все массивы пустые.",
    "Минуты блока не должны превышать свободные в день (валидатор откатит нарушение).",
    "",
    "Черновик:",
    draftJson,
    "",
    "Контекст:",
    `- занятия сегодня: ${ctx.classesToday}`,
    `- занятия завтра: ${ctx.classesTomorrow}`,
    `- экзамены недели: ${ctx.examsThisWeek}`,
    `- выходные: ${ctx.weekends}`,
    `- энергия: ${ctx.energy}`,
  ].join("\n");
}

export function emptyPatch(): LlmPatch {
  return { ...EMPTY_PATCH, moves: [], skips: [], merges: [], explanations: [] };
}
