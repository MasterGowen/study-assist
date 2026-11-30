/**
 * src/services/planner.ts — PlannerService: гибридный планировщик
 * (tech spec §3.1/§3.3.2, ADR-015).
 *
 * Двухэтапный конвейер:
 *   1) buildDeterministicDraft — ЧИСТАЯ детерминированная раскладка
 *      (правила зеркально §3.1 п.389-393, юнит-тестируема без БД):
 *        - сортировка заданий: due_at ASC, priority ASC (1=высший);
 *        - на каждый день: свободные минуты = available_minutes −
 *          busy_minutes − длительность занятий (занятия — из
 *          материализованного расписания, personal-события — busy
 *          при отсутствии строки day_capacity; default available —
 *          agents.settings.planner.default_available_minutes);
 *        - deadline-first: задание с ближайшим дедлайном заполняет слоты
 *          ближайших дней до дедлайна с ЗАПАСОМ 1 ДЕНЬ (последний
 *          план-день = день ДО due_date); блоки 30–120 мин (финальный
 *          фрагмент допускает 15–29); не более одного задания на блок;
 *          не планировать поверх занятий (вычитаются из free).
 *   2) llmRefine — генерационный профиль (LLMAdapter.generate), строгий
 *      JSON-патч {moves, skips, merges, explanations}
 *      (контракт — src/llm/prompts/planner.ts). ОБЯЗАТЕЛЬНО объяснение
 *      для каждого изменённого блока (сервер проверяет).
 *      validatePlan: на каждый день Σ planned ≤ free; assignment_id живые
 *      и активные; day в периоде; planned_minutes ∈ [15,480].
 *      ЛЮБОЙ сбой (таймаут, не-JSON, невалидный патч, отсутствие
 *      объяснений, нарушение валидации) -> финал = черновик БЕЗ
 *      изменений (деградация без потери функции, ADR-015).
 *
 * buildPlan — полный цикл (§3.3.2 п.2-5): период [сегодня(TZ), +horizon],
 * предплан периода: незавершённые items -> 'skipped' (done сохраняются,
 * план остаётся в истории), запись study_plans/study_plan_items, аудит
 * черновика/финала/объяснений в agent_actions (action='plan_build').
 * Аудит agent_runs(run_kind='plan') — фоновый утренний цикл F2-4.
 *
 * markItem: done/skipped/moved; done -> строка study_sessions
 * (plan-vs-fact, ADR-015, требование №5).
 */
import type { PoolClient } from "pg";
import { ApiError } from "../api/http.js";
import { getPool, withTx } from "../db/pool.js";
import { getUserTimezone } from "../db/users.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { listCapacity, type DayCapacityRow } from "../db/dayCapacity.js";
import {
  insertPlan,
  insertPlanItems,
  listPlanItems,
  lockPlanItem,
  skipStalePlanItems,
  updatePlanItemStatus,
  type StudyPlanItemRow,
  type StudyPlanRow,
} from "../db/studyPlans.js";
import { insertSession, type StudySessionRow } from "../db/studySessions.js";
import { logAgentAction } from "../db/audit.js";
import { DEFAULT_ESTIMATED_HOURS, type AssignmentType } from "./assignments.js";
import { addDays, dateStrOf, dayBoundaries, timeStrOf, wallClockToUtc, weekdayOf, type DayBoundary } from "../core/timezones.js";
import {
  buildRefinePrompt,
  parseLlmPatch,
  type LlmPatch,
  type RefineContextInfo,
} from "../llm/prompts/planner.js";

// ---------------- чистые типы ----------------

export interface DraftAssignment {
  id: string;
  title: string;
  course_id: string | null;
  /** Календарная дата дедлайна в TZ пользователя («YYYY-MM-DD»). */
  due_date: string | null;
  priority: number;
  /** estimated_hours*60; > 0. */
  estimated_minutes: number;
}

export interface OccupancyDay {
  /** Минуты материализованных занятий (kind='class', status='planned'). */
  class_minutes: number;
  /** Минуты personal-событий (kind='personal'). */
  personal_minutes: number;
}

export interface PlannerContext {
  /** Период плана («YYYY-MM-DD», включительно). */
  start: string;
  end: string;
  /** Активные задания (todo/in_progress) с due в пределах горизонта. */
  assignments: DraftAssignment[];
  /** day_capacity по дням (нет строки — undefined -> defaults). */
  capacity: Record<string, DayCapacityRow | undefined>;
  /** Занятость по дням (нет — undefined -> 0). */
  occupancy: Record<string, OccupancyDay | undefined>;
  /** Default available_minutes при отсутствии day_capacity (settings.planner). */
  defaultAvailableMinutes: number;
}

/** Блок плана (студия study_plan_items; day — календарная дата в TZ). */
export interface PlanItemDraft {
  day: string;
  assignment_id: string;
  course_id: string | null;
  title: string;
  planned_minutes: number;
  priority: number;
  position: number;
}

export interface ValidationResult {
  valid: boolean;
  violations: string[];
}

// ---------------- чистые правила (юнит-тесты без БД) ----------------

const MAX_BLOCK = 120; // правило: блоки 30–120 мин
const MIN_BLOCK = 30;
const VALIDATOR_MIN = 15; // §3.1 validatePlan: planned_minutes ∈ [15, 480]
const VALIDATOR_MAX = 480;
const MAX_DAYS = 400; // защита от мусорных period-границ

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dateRange(start: string, end: string): string[] {
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || end < start) return [];
  const out: string[] = [];
  let d = start;
  for (let i = 0; i < MAX_DAYS && d <= end; i++) {
    out.push(d);
    d = addDays(d, 1);
  }
  return out;
}

/**
 * Свободные минуты дня (правило 2 §3.1): available − busy − занятия.
 * available/busy — из day_capacity, если строка есть; иначе default
 * (settings) и busy из personal-событий. Всегда >= 0.
 */
export function freeMinutesForDay(ctx: PlannerContext, day: string): number {
  if (day < ctx.start || day > ctx.end) return 0;
  const cap = ctx.capacity[day];
  const occ = ctx.occupancy[day];
  const available = cap?.available_minutes ?? ctx.defaultAvailableMinutes;
  const busy = cap?.busy_minutes ?? occ?.personal_minutes ?? 0;
  const classes = occ?.class_minutes ?? 0;
  return Math.max(0, available - busy - classes);
}

/**
 * Детерминированный черновик (правила §3.1 п.1-4). Чистая функция:
 * два вызова с тем же ctx -> идентичный вывод (критерий F1-4 №1).
 */
export function buildDeterministicDraft(ctx: PlannerContext): PlanItemDraft[] {
  const items: PlanItemDraft[] = [];
  const days = dateRange(ctx.start, ctx.end);
  const free = new Map<string, number>(days.map((d) => [d, freeMinutesForDay(ctx, d)]));
  const position = new Map<string, number>();

  const sorted = [...ctx.assignments].sort((a, b) => {
    const da = a.due_date ?? "9999-12-31";
    const db = b.due_date ?? "9999-12-31";
    if (da !== db) return da < db ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id < b.id ? -1 : 1;
  });

  for (const a of sorted) {
    if (!a.due_date || !DATE_RE.test(a.due_date)) continue; // без дедлайна — вне deadline-first
    const lastDay = addDays(a.due_date, -1); // запас 1 день: последний план-день — до дедлайна
    if (lastDay < ctx.start) continue; // дедлайн раньше периода — планировать некуда
    let remaining = a.estimated_minutes > 0 ? a.estimated_minutes : 120;
    for (const d of days) {
      if (remaining <= 0) break;
      if (d > lastDay) break;
      // блоки по 30–120 мин; день может получить несколько блоков задания
      for (;;) {
        const dayFree = free.get(d) ?? 0;
        if (dayFree <= 0) break;
        let slot = Math.min(dayFree, MAX_BLOCK);
        if (remaining < slot) slot = remaining;
        if (slot < MIN_BLOCK) {
          // slot < 30: либо день почти занят (free < 30 — блок не влезает,
          // день пропускаем), либо это финальный фрагмент (< 30, >= 15)
          if (dayFree < MIN_BLOCK) break;
          if (slot < VALIDATOR_MIN) break;
        }
        items.push({
          day: d,
          assignment_id: a.id,
          course_id: a.course_id,
          title: a.title,
          planned_minutes: slot,
          priority: a.priority,
          position: position.get(d) ?? 0,
        });
        position.set(d, (position.get(d) ?? 0) + 1);
        free.set(d, dayFree - slot);
        remaining -= slot;
        if (remaining <= 0) break;
      }
    }
  }
  return items;
}

/** Нормализация позиций после LLM-патча (порядок внутри дня — insertion order). */
export function renumberItems(items: PlanItemDraft[]): PlanItemDraft[] {
  const position = new Map<string, number>();
  return [...items].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.position - b.position)).map((it) => {
    const pos = position.get(it.day) ?? 0;
    position.set(it.day, pos + 1);
    return { ...it, position: pos };
  });
}

/**
 * Применение LLM-патча к черновику. null — невалидный патч (индекс вне
 * диапазона, минуты вне [15,480], merge разных заданий) -> черновик как есть.
 */
export function applyLlmPatch(draft: PlanItemDraft[], patch: LlmPatch): PlanItemDraft[] | null {
  const items = draft.map((d) => ({ ...d }));
  const n = items.length;
  const inRange = (i: number): boolean => Number.isInteger(i) && i >= 0 && i < n;

  for (const m of patch.moves) {
    if (!inRange(m.index) || !DATE_RE.test(m.new_day)) return null;
    const it = items[m.index]!;
    if (m.new_minutes !== undefined && (m.new_minutes < VALIDATOR_MIN || m.new_minutes > VALIDATOR_MAX)) return null;
    it.day = m.new_day;
    if (m.new_minutes !== undefined) it.planned_minutes = m.new_minutes;
  }
  const removed = new Set<number>();
  for (const s of patch.skips) {
    if (!inRange(s.index)) return null;
    removed.add(s.index);
  }
  for (const g of patch.merges) {
    if (!inRange(g.a) || !inRange(g.b) || g.a === g.b) return null;
    const A = items[g.a]!;
    const B = items[g.b]!;
    if (A.assignment_id !== B.assignment_id) return null; // merge только одного задания
    const total = A.planned_minutes + B.planned_minutes;
    if (total < VALIDATOR_MIN || total > VALIDATOR_MAX) return null;
    removed.add(g.b);
    A.planned_minutes = total;
  }
  return items.filter((_, i) => !removed.has(i));
}

/** Индексы черновика, затронутые патчем (для проверки объяснений). */
export function changedIndices(patch: LlmPatch): number[] {
  const s = new Set<number>();
  for (const m of patch.moves) s.add(m.index);
  for (const k of patch.skips) s.add(k.index);
  for (const g of patch.merges) {
    s.add(g.a);
    s.add(g.b);
  }
  return [...s];
}

/** Контракт ADR-015: объяснение (непустое reason) на каждый изменённый блок. */
export function explanationsCoverAll(patch: LlmPatch): boolean {
  const reasons = new Map<number, string>();
  for (const e of patch.explanations) reasons.set(e.index, e.reason);
  return changedIndices(patch).every((i) => {
    const r = reasons.get(i);
    return typeof r === "string" && r.trim().length > 0;
  });
}

/**
 * Серверная валидация финального плана (§3.1 validatePlan): бюджет дня,
 * живые ссылки на задания, day в периоде, минуты ∈ [15,480].
 * Нарушение -> вызывающий откатывается к черновику.
 */
export function validatePlan(
  items: PlanItemDraft[],
  ctx: PlannerContext,
  validAssignmentIds: ReadonlySet<string>,
): ValidationResult {
  const violations: string[] = [];
  const perDay = new Map<string, number>();
  for (const it of items) {
    if (!DATE_RE.test(it.day) || it.day < ctx.start || it.day > ctx.end) {
      violations.push(`day out of period: ${it.day} (${it.title})`);
    }
    if (!Number.isInteger(it.planned_minutes) || it.planned_minutes < VALIDATOR_MIN || it.planned_minutes > VALIDATOR_MAX) {
      violations.push(`planned_minutes out of range [${VALIDATOR_MIN},${VALIDATOR_MAX}]: ${it.planned_minutes} (${it.title})`);
    }
    if (!validAssignmentIds.has(it.assignment_id)) {
      violations.push(`unknown or inactive assignment: ${it.assignment_id} (${it.title})`);
    }
    perDay.set(it.day, (perDay.get(it.day) ?? 0) + it.planned_minutes);
  }
  for (const [day, sum] of perDay) {
    const free = freeMinutesForDay(ctx, day);
    if (sum > free) violations.push(`day ${day}: planned ${sum} min > free ${free} min`);
  }
  return { valid: violations.length === 0, violations };
}

// ---------------- сервис ----------------

export interface PlannerLlm {
  generate(prompt: string): Promise<string>;
}

export interface BuildPlanResult {
  plan: StudyPlanRow;
  items: StudyPlanItemRow[];
  draft: PlanItemDraft[];
  refined: boolean;
  explanations: string[];
  llmError: string | null;
}

const ITEM_STATUSES = ["done", "skipped", "moved"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

interface OccupiedEvent {
  kind: string;
  starts_at: Date;
  ends_at: Date | null;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export class PlannerService {
  /** LLM для подстройки (генерационный профиль). null — только дет-черновик. */
  constructor(private readonly llm: PlannerLlm | null = null) {}

  /**
   * Полный цикл плана (§3.3.2 п.2-5). client — существующая транзакция
   * (F2-4 утренний цикл), иначе своя.
   */
  async buildPlan(userId: string, horizonDays = 7, client?: PoolClient): Promise<BuildPlanResult> {
    const run = async (c: PoolClient): Promise<BuildPlanResult> => {
      const ctx = await this.collectContext(c, userId, horizonDays);
      const draft = buildDeterministicDraft(ctx);
      const validIds = new Set(ctx.assignments.map((a) => a.id));

      let final = draft;
      let refined = false;
      let explanations: string[] = [];
      let llmError: string | null = null;

      if (this.llm && draft.length > 0) {
        const info = await this.refineContextInfo(c, ctx);
        let patch: LlmPatch | null = null;
        try {
          const content = await this.llm.generate(buildRefinePrompt(draft, info, { start: ctx.start, end: ctx.end }));
          patch = parseLlmPatch(content);
        } catch (err) {
          llmError = `llm call failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (patch === null) {
          llmError = llmError ?? "llm returned invalid patch format (non-JSON)";
        } else if (patch.moves.length === 0 && patch.skips.length === 0 && patch.merges.length === 0) {
          // LLM ничего не меняет — черновик как есть (без ошибки)
        } else {
          const applied = applyLlmPatch(draft, patch);
          if (applied === null) {
            llmError = "invalid llm patch (index/day/minutes out of bounds)";
          } else if (!explanationsCoverAll(patch)) {
            llmError = "llm changed blocks without explanations";
          } else {
            const res = validatePlan(applied, ctx, validIds);
            if (!res.valid) {
              llmError = `llm plan failed validation: ${res.violations.join("; ")}`;
            } else {
              final = applied;
              refined = true;
              explanations = patch.explanations.map((e) => `#${e.index}: ${e.reason}`);
            }
          }
        }
      }

      final = renumberItems(final);

      // §3.3.2 п.5: предплан периода -> незавершённые items 'skipped'
      await skipStalePlanItems(c, userId, ctx.start, ctx.end);

      const plan = await insertPlan(c, {
        user_id: userId,
        agent_id: ctx.agentId,
        period_start: ctx.start,
        period_end: ctx.end,
        strategy: ctx.strategy,
        params: ctx.params,
      });
      await insertPlanItems(
        c,
        plan.id,
        final.map((i) => ({
          day: i.day,
          course_id: i.course_id,
          assignment_id: i.assignment_id,
          title: i.title,
          planned_minutes: i.planned_minutes,
          priority: i.priority,
          position: i.position,
        })),
      );
      const items = await listPlanItems(c, plan.id);

      // Аудит: черновик И финал + объяснения (ADR-015). run_kind='plan';
      // agent_runs-пара — фоновый цикл F2-4.
      await logAgentAction({
        agentId: ctx.agentId,
        action: "plan_build",
        entity: { type: "study_plan", id: plan.id },
        payload: {
          period: { start: ctx.start, end: ctx.end },
          strategy: ctx.strategy,
          refined,
          explanations,
          llm_error: llmError,
          draft: draft.map(serializeItem),
          final: items.map(serializeItem),
        },
      });

      return { plan, items, draft, refined, explanations, llmError };
    };
    if (client) return run(client);
    return withTx(run);
  }

  /**
   * plan-vs-fact (ADR-015, требование №5): done -> строка study_sessions
   * (minutes = planned_minutes блока; started/ended = now).
   */
  async markItem(userId: string, planId: string, itemId: string, status: ItemStatus): Promise<StudyPlanItemRow> {
    if (!(ITEM_STATUSES as readonly string[]).includes(status)) {
      throw ApiError.validation(`status: one of ${ITEM_STATUSES.join(", ")}`);
    }
    return withTx(async (c) => {
      const item = await lockPlanItem(c, planId, itemId, userId);
      if (!item) throw ApiError.notFound("plan item not found");
      if (item.status === status) throw ApiError.conflict(`item already ${status}`);
      const updated = await updatePlanItemStatus(c, itemId, status);
      if (!updated) throw ApiError.notFound("plan item not found");
      if (status === "done") {
        const now = new Date();
        await c.query(
          `INSERT INTO study_sessions (user_id, course_id, assignment_id, started_at, ended_at, minutes, notes)
           VALUES ($1, $2, $3, $4, $5, $6, 'plan item done')`,
          [userId, item.course_id, item.assignment_id, now, now, item.planned_minutes],
        );
      }
      return updated;
    });
  }

  /** Ручная фактическая сессия (POST /v1/study-sessions). */
  async recordSession(
    userId: string,
    input: {
      assignment_id?: string | null;
      course_id?: string | null;
      started_at: Date;
      ended_at?: Date | null;
      minutes?: number | null;
      notes?: string | null;
    },
  ): Promise<StudySessionRow> {
    const pool = getPool();
    if (input.assignment_id) {
      const res = await pool.query("SELECT 1 AS ok FROM assignments WHERE id = $1 AND user_id = $2", [
        input.assignment_id,
        userId,
      ]);
      if (!res.rows[0]) throw ApiError.notFound("assignment not found");
    }
    if (input.course_id) {
      const res = await pool.query("SELECT 1 AS ok FROM courses WHERE id = $1 AND user_id = $2", [input.course_id, userId]);
      if (!res.rows[0]) throw ApiError.notFound("course not found");
    }
    if (input.ended_at && input.ended_at <= input.started_at) {
      throw ApiError.validation("ended_at must be after started_at");
    }
    return insertSession({
      user_id: userId,
      assignment_id: input.assignment_id ?? null,
      course_id: input.course_id ?? null,
      started_at: input.started_at,
      ended_at: input.ended_at ?? null,
      minutes: input.minutes ?? null,
      notes: input.notes ?? null,
    });
  }

  // ---------------- контекст ----------------

  private async collectContext(
    c: PoolClient,
    userId: string,
    horizonDays: number,
  ): Promise<PlannerContext & { userId: string; tz: string; agentId: string; strategy: string; params: Record<string, unknown> }> {
    const tz = await getUserTimezone(c, userId);
    const start = dateStrOf(new Date(), tz);
    const end = addDays(start, Math.max(1, Math.trunc(horizonDays)));

    const agent = await getActiveAgentByUserId(userId);
    const plannerSettings = (agent?.settings?.planner ?? {}) as Record<string, unknown>;
    const strategy = typeof plannerSettings.strategy === "string" ? plannerSettings.strategy : "balanced";
    const params =
      typeof plannerSettings.params === "object" && plannerSettings.params !== null
        ? (plannerSettings.params as Record<string, unknown>)
        : {};
    const defaultAvailableMinutes =
      numOrNull(plannerSettings.default_available_minutes) ?? numOrNull(plannerSettings.default_available) ?? 240;

    // активные задания с дедлайном в пределах горизонта (п.2 §3.3.2)
    const rangeEnd = wallClockToUtc(end, "23:59:59", tz);
    const asgRes = await c.query<{
      id: string;
      title: string;
      course_id: string | null;
      due_at: Date;
      priority: number;
      estimated_hours: string | number | null;
      type: string;
    }>(
      `SELECT id, title, course_id, due_at, priority, estimated_hours, type
       FROM assignments
       WHERE user_id = $1 AND status IN ('todo','in_progress')
         AND due_at IS NOT NULL AND due_at <= $2
       ORDER BY due_at ASC, priority ASC, id ASC`,
      [userId, rangeEnd],
    );
    const assignments: DraftAssignment[] = asgRes.rows.map((r) => ({
      id: r.id,
      title: r.title,
      course_id: r.course_id,
      due_date: dateStrOf(r.due_at, tz),
      priority: r.priority,
      estimated_minutes: Math.max(
        15,
        Math.round((numOrNull(r.estimated_hours) ?? DEFAULT_ESTIMATED_HOURS[r.type as AssignmentType] ?? 2) * 60),
      ),
    }));

    // занятость: занятия (материализованные) + personal-события, по дням в TZ
    const days = dateRange(start, end);
    const bounds = new Map<string, DayBoundary>(days.map((d) => [d, dayBoundaries(d, tz)]));
    const rangeStart = bounds.get(start)!.start;
    const rangeEndTs = bounds.get(end)!.end;
    const evRes = await c.query<OccupiedEvent>(
      `SELECT kind, starts_at, ends_at FROM calendar_events
       WHERE user_id = $1 AND kind IN ('class','personal') AND status = 'planned'
         AND starts_at >= $2 AND starts_at < $3`,
      [userId, rangeStart, rangeEndTs],
    );
    const occupancy: Record<string, OccupancyDay | undefined> = {};
    for (const d of days) occupancy[d] = { class_minutes: 0, personal_minutes: 0 };
    for (const ev of evRes.rows) {
      const t = ev.starts_at.getTime();
      const day = days.find((d) => {
        const b = bounds.get(d)!;
        return t >= b.start.getTime() && t < b.end.getTime();
      });
      if (!day) continue;
      const dur = ev.ends_at
        ? Math.max(0, Math.round((ev.ends_at.getTime() - ev.starts_at.getTime()) / 60000))
        : 0;
      const o = occupancy[day]!;
      if (ev.kind === "class") o.class_minutes += dur;
      else o.personal_minutes += dur;
    }

    // ёмкость дня
    const capRows = await listCapacity(c, userId, start, end);
    const capacity: Record<string, DayCapacityRow | undefined> = {};
    for (const r of capRows) capacity[r.day] = r;

    return {
      start,
      end,
      assignments,
      capacity,
      occupancy,
      defaultAvailableMinutes,
      userId,
      tz,
      agentId: agent?.id ?? "",
      strategy,
      params,
    };
  }

  /** Контекст для LLM-подстройки: занятия сегодня/завтра, экзамены, выходные, энергия. */
  private async refineContextInfo(
    c: PoolClient,
    ctx: PlannerContext & { userId: string; tz: string },
  ): Promise<RefineContextInfo> {
    const tz = ctx.tz;
    const userId = ctx.userId;
    const days = dateRange(ctx.start, ctx.end);

    const dayEvents = async (d: string): Promise<string> => {
      const b = dayBoundaries(d, tz);
      const res = await c.query<{ kind: string; title: string; starts_at: Date }>(
        "SELECT kind, title, starts_at FROM calendar_events WHERE user_id = $1 AND kind IN ('class','exam') AND status = 'planned' AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at ASC",
        [userId, b.start, b.end],
      );
      if (res.rows.length === 0) return "нет";
      return res.rows
        .map((e) => `${timeStrOf(e.starts_at, tz)} ${e.kind === "exam" ? "экзамен: " : ""}${e.title}`)
        .join("; ");
    };

    const classesToday = await dayEvents(ctx.start);
    const classesTomorrow = await dayEvents(addDays(ctx.start, 1));

    const res = await c.query<{ title: string; starts_at: Date }>(
      `SELECT title, starts_at FROM calendar_events
       WHERE user_id = $1 AND kind = 'exam' AND status = 'planned' AND starts_at >= $2 AND starts_at < $3
       ORDER BY starts_at ASC`,
      [userId, dayBoundaries(ctx.start, tz).start, dayBoundaries(addDays(ctx.end, 1), tz).start],
    );
    const examsThisWeek =
      res.rows.length === 0 ? "нет" : res.rows.map((e) => `${dateStrOf(e.starts_at, tz)} ${e.title}`).join("; ");

    const weekdays = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
    const weekends = days
      .filter((d) => weekdayOf(d) >= 6)
      .map((d) => `${weekdays[weekdayOf(d) - 1]!} ${d.slice(8, 10)}.${d.slice(5, 7)}`)
      .join(", ");

    const capRows = await listCapacity(c, userId, ctx.start, ctx.end);
    const energy =
      capRows.length === 0 ? "нет данных" : capRows.map((r) => `${r.day}: ${r.energy_level ?? "?"}/5`).join(", ");

    return { classesToday, classesTomorrow, examsThisWeek, weekends: weekends || "нет", energy };
  }
}

function serializeItem(
  it: { day: string; assignment_id: string | null; title: string; planned_minutes: number; position: number },
): Record<string, unknown> {
  return { day: it.day, assignment_id: it.assignment_id, title: it.title, minutes: it.planned_minutes, position: it.position };
}
