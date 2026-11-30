/**
 * src/services/monitoring/import.ts — ImportService (F2-2, §3.1, ADR-004).
 *
 * `confirm(item, decision)`: decision ∈ {import, ignore}.
 *   - ignore  -> import_status='ignored';
 *   - import по item_kind:
 *       assignment/deadline -> AssignmentService.createFromImport
 *         (F1-2: задание + progress(actor=agent) + scraped->imported);
 *       schedule_event -> слоты schedule_slots из week_pattern (повторно
 *         существующие не дублируются) + reconcile (Reconciler, F1-3).
 *         ПОДТВЕРЖДЕНИЕ ОБЯЗАТЕЛЬНО, автоимпорт не применяется (§3.1);
 *       grade -> assignments.score + assignment_progress (actor='agent');
 *       announcement -> остаётся в scraped_items (лента источника),
 *         решение фиксируется (import_status='imported').
 *
 * `autoImportPolicy(agent, item)`: true ТОЛЬКО если фича monitoring
 * включена И settings.monitoring.auto_import === true И
 * item.extraction_confidence >= settings.monitoring.auto_import_threshold
 * (default 0.9; калибровка — F2-6, ADR-004). Иначе — только интерактивное
 * подтверждение (очередь: notifications/Outbox + web /v1/scraped).
 * Автоимпортируемые kinds: assignment/deadline/grade (schedule_event —
 * всегда подтверждение; announcement — не создаёт сущностей).
 *
 * Аудит: каждое решение — agent_actions ('import_confirmed'/'import_ignored'
 * /'auto_import'/'auto_import_fallback') с run_id, если решение в цикле.
 */
import type { PoolClient } from "pg";
import { ApiError } from "../../api/http.js";
import { withTx } from "../../db/pool.js";
import {
  getItemForUpdate,
  markProcessed,
  type ScrapedItemRow,
} from "../../db/scrapedItems.js";
import { createSlot, listSlotsForUser } from "../../db/schedule.js";
import { ensureCourse, findCourseByName } from "../../db/courses.js";
import { Reconciler } from "../reconciler.js";
import type { AssignmentService } from "../assignments.js";
import { FeatureService } from "../../core/featureService.js";
import { logAgentAction } from "../../db/audit.js";
import type { WeekPattern } from "../../llm/prompts/extractor.js";

export type ScrapeDecision = "import" | "ignore";

export interface ConfirmResult {
  item: ScrapedItemRow;
  action: "imported" | "ignored" | "kept";
  assignmentId?: string | null;
  slotIds?: string[];
}

export interface ImportServiceDeps {
  assignments: AssignmentService;
  featureService?: FeatureService;
  reconciler?: Reconciler;
}

/** Кinds, которым разрешён автоимпорт (см. docstring). */
export const AUTO_IMPORT_KINDS = new Set(["assignment", "deadline", "grade"]);

export class ImportService {
  private readonly assignments: AssignmentService;
  private readonly injectedFs: FeatureService | null;
  private readonly reconciler: Reconciler;

  constructor(deps: ImportServiceDeps) {
    this.assignments = deps.assignments;
    // FeatureService — короткий инстанс (кэш на запрос, F0-3): вне инъекции
    // создаётся СВЕЖИЙ на каждый вызов policy (настройки могли измениться).
    this.injectedFs = deps.featureService ?? null;
    this.reconciler = deps.reconciler ?? new Reconciler();
  }

  private fs(): FeatureService {
    return this.injectedFs ?? new FeatureService();
  }

  /**
   * Политический вопрос автоимпорта (§3.1). Чистый по БД: два чтения
   * feature-состояния агента.
   */
  async autoImportPolicy(agentId: string, confidence: number): Promise<boolean> {
    const fs = this.fs();
    const enabled = await fs.isEnabled(agentId, "monitoring");
    if (!enabled) return false;
    const settings = await fs.settings(agentId, "monitoring");
    if (settings["auto_import"] !== true) return false;
    const threshold =
      typeof settings["auto_import_threshold"] === "number" && Number.isFinite(settings["auto_import_threshold"])
        ? settings["auto_import_threshold"]
        : 0.9;
    return confidence >= threshold;
  }

  /**
   * Решение пользователя (web /v1/scraped/:id или Telegram inline, F2-3).
   * Идемпотентность: элемент уже обработан -> 409 (двойное решение не
   * создаёт дублей). client — чужая транзакция (автоимпорт в цикле).
   */
  async confirm(
    userId: string,
    itemId: string,
    decision: ScrapeDecision,
    agentId?: string,
    runId?: number | null,
    client?: PoolClient,
  ): Promise<ConfirmResult> {
    const run = async (c: PoolClient): Promise<ConfirmResult> => {
      const item = await getItemForUpdate(c, userId, itemId);
      if (!item) throw ApiError.notFound("scraped item not found");
      if (item.import_status !== "new") {
        throw ApiError.conflict(`scraped item already processed (status=${item.import_status})`);
      }
      if (decision === "ignore") {
        await markProcessed(c, itemId, "ignored");
        await this.audit(agentId, runId, "import_ignored", item);
        return { item, action: "ignored" };
      }
      switch (item.item_kind) {
        case "assignment":
        case "deadline": {
          const { assignment } = await this.assignments.createFromImport(itemId, c);
          await this.audit(agentId, runId, "import_confirmed", item, { assignment_id: assignment.id });
          return { item, action: "imported", assignmentId: assignment.id };
        }
        case "schedule_event": {
          const slotIds = await this.applyScheduleItem(c, userId, item);
          await markProcessed(c, itemId, "imported");
          await this.audit(agentId, runId, "import_confirmed", item, { slot_ids: slotIds });
          return { item, action: "imported", slotIds };
        }
        case "grade": {
          const assignmentId = await this.applyGrade(c, userId, item);
          await this.audit(agentId, runId, "import_confirmed", item, { assignment_id: assignmentId });
          return { item, action: "imported", assignmentId };
        }
        case "announcement": {
          // Остаётся в scraped_items как лента источника; решение фиксируем.
          await markProcessed(c, itemId, "imported");
          await this.audit(agentId, runId, "import_confirmed", item);
          return { item, action: "kept" };
        }
        default:
          throw ApiError.conflict(`scraped item kind '${item.item_kind}' is not importable`);
      }
    };
    if (client) return run(client);
    return withTx(run);
  }

  /**
   * schedule_event -> слоты по week_pattern + reconcile.
   * Дедуп: слот с тем же (weekday, start, end, kind) у пользователя уже
   * есть — не дублируется (повторное подтверждение безопасно).
   */
  private async applyScheduleItem(c: PoolClient, userId: string, item: ScrapedItemRow): Promise<string[]> {
    const payload = item.raw_payload ?? {};
    const wp = payload["week_pattern"] as WeekPattern | undefined;
    if (!wp || !Array.isArray(wp.weekdays) || wp.weekdays.length === 0 || typeof wp.start_time !== "string" || typeof wp.end_time !== "string") {
      throw ApiError.conflict("schedule_event: week_pattern missing in raw_payload");
    }
    const courseName = typeof payload["course_hint"] === "string" ? payload["course_hint"] : item.title;
    const course = await ensureCourse(c, userId, courseName);
    const existing = await listSlotsForUser(c, userId);
    const created: string[] = [];
    const validFrom = new Date().toISOString().slice(0, 10);
    for (const weekday of wp.weekdays) {
      if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
        throw ApiError.conflict(`schedule_event: invalid weekday ${String(weekday)}`);
      }
      const dup = existing.find(
        (s) =>
          s.weekday === weekday &&
          s.start_time.slice(0, 5) === wp.start_time &&
          s.end_time.slice(0, 5) === wp.end_time &&
          s.kind === (wp.kind ?? "lecture"),
      );
      if (dup) continue;
      const slot = await createSlot(c, {
        course_id: course.id,
        weekday,
        start_time: wp.start_time,
        end_time: wp.end_time,
        location: wp.location ?? null,
        kind: wp.kind ?? "lecture",
        valid_from: validFrom,
      });
      await this.reconciler.reconcileSlot(slot.id, c);
      created.push(slot.id);
    }
    return created;
  }

  /**
   * grade -> assignments.score + progress (actor='agent').
   * Цель — самое свежее активное задание курса (course_hint); без курса/
   * задания — 409 (пользователь видит причину в web-очереди).
   */
  private async applyGrade(c: PoolClient, userId: string, item: ScrapedItemRow): Promise<string> {
    const payload = item.raw_payload ?? {};
    const score = payload["score"] as unknown;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0) {
      throw ApiError.conflict("grade: numeric score missing in raw_payload");
    }
    const courseName = payload["course_hint"] as unknown;
    if (typeof courseName !== "string" || courseName.length === 0) {
      throw ApiError.conflict("grade: course_hint missing in raw_payload");
    }
    const course = await findCourseByName(c, userId, courseName);
    if (!course) throw ApiError.conflict(`grade: course '${courseName}' not found`);
    const a = await c.query<{ id: string }>(
      "SELECT id FROM assignments WHERE user_id = $1 AND course_id = $2 AND status IN ('todo', 'in_progress') ORDER BY created_at DESC LIMIT 1",
      [userId, course.id],
    );
    if (!a.rows[0]) throw ApiError.conflict(`grade: no active assignment for course '${courseName}'`);
    const assignmentId = a.rows[0]!.id;
    await c.query("UPDATE assignments SET score = $1, updated_at = now() WHERE id = $2", [score, assignmentId]);
    await c.query(
      "INSERT INTO assignment_progress (assignment_id, score, note, actor) VALUES ($1, $2, $3, 'agent')",
      [assignmentId, score, `grade: ${item.title}`],
    );
    await markProcessed(c, item.id, "imported", { assignmentId });
    return assignmentId;
  }

  private async audit(
    agentId: string | undefined,
    runId: number | null | undefined,
    action: string,
    item: ScrapedItemRow,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    if (!agentId) return; // API-решение вне цикла: run_id не обязателен, но агент известен
    await logAgentAction({
      agentId,
      runId: runId ?? null,
      action,
      entity: { type: "scraped_item", id: item.id },
      payload,
    });
  }
}
