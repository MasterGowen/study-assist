/**
 * src/services/calendar.ts — CalendarService (tech spec §3.1, §5, F1-3).
 *
 * CRUD slots/exceptions: ЛЮБОЕ изменение вызывает Reconciler.reconcileSlot
 * в той же транзакции (§3.3.1 п.7) — материализация атомарна с мутацией.
 *
 * Повестка дня (dayAgenda/rangeAgenda) — сервисный срез, заменяющий
 * v_today_agenda как источник истины (§3.1): состав —
 *   - материализованные занятия (calendar_events kind='class');
 *   - события календаря (личные/exam/study_block — любые kind, origin manual);
 *   - дедлайны (assignments.due_at в окне, статусы todo/in_progress)
 *     с вычисленным флагом overdue;
 *   - запланированные блоки учёбы (study_plan_items дня, status='planned').
 * Границы дня — dayBoundaries(tz, date) в TZ ПОЛЬЗОВАТЕЛЯ (users.timezone),
 * а не сервера (ADR-001 п.8). Выход отсортирован по starts_at.
 *
 * Ручные события (POST /v1/calendar) — origin='manual'; kind='assignment'
 * не принимается (дедлайны рождаются из assignments, не из событий).
 */
import type { PoolClient } from "pg";
import { getPool, withTx } from "../db/pool.js";
import { ApiError } from "../api/http.js";
import { getUserTimezone } from "../db/users.js";
import {
  createException,
  createSlot,
  deleteException,
  deleteSlot,
  getExceptionById,
  getOwnedSlot,
  getOwnedException,
  updateException,
  updateSlot,
  type CreateExceptionInput,
  type CreateSlotInput,
  type ScheduleExceptionRow,
  type ScheduleSlotRow,
  type UpdateExceptionInput,
  type UpdateSlotInput,
} from "../db/schedule.js";
import { createManualEvent, deleteUnplannedSlotInstances, getEventsInRange } from "../db/calendarEvents.js";
import { Reconciler } from "./reconciler.js";
import { addDays, dayBoundaries } from "../core/timezones.js";

export const SLOT_KINDS = ["lecture", "seminar", "lab"] as const;
export const EXCEPTION_KINDS = ["cancelled", "moved", "extra"] as const;
/** kind ручных событий: всё кроме 'assignment' (дедлайн — только из assignments) */
export const MANUAL_EVENT_KINDS = ["class", "exam", "study_block", "personal", "other"] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** «HH:MM» или «HH:MM:SS» -> «HH:MM:SS». */
export function normalizeTime(v: unknown, field: string): string {
  if (typeof v !== "string") throw ApiError.validation(`${field}: "HH:MM" or "HH:MM:SS"`);
  const m = TIME_RE.exec(v);
  if (!m) throw ApiError.validation(`${field}: "HH:MM" or "HH:MM:SS"`);
  return `${m[1]}:${m[2]}:${m[3] ?? "00"}`;
}

export function requireDate(v: unknown, field: string): string {
  if (typeof v !== "string" || !DATE_RE.test(v)) throw ApiError.validation(`${field}: "YYYY-MM-DD"`);
  return v;
}

export function requireIso(v: unknown, field: string): Date {
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw ApiError.validation(`${field}: ISO-8601 timestamp`);
  }
  return new Date(v);
}

export interface AgendaItem {
  kind: string; // 'class' | 'personal' | 'exam' | 'study_block' | 'deadline' | ...
  title: string;
  starts_at: string; // ISO
  ends_at: string | null;
  location: string | null;
  overdue: boolean;
  all_day: boolean;
  source_id: string; // id события/задания/план-пункта
}

export class CalendarService {
  constructor(private readonly reconciler: Reconciler = new Reconciler(8)) {}

  // ---------------- slots ----------------

  /** Создание слота + reconcile в одной транзакции (§3.3.1 п.7). */
  async createSlot(userId: string, input: CreateSlotInput): Promise<ScheduleSlotRow> {
    this.validateSlotInput(input.course_id, input.weekday, input.start_time, input.end_time, input.valid_from, input.valid_to, input.kind);
    if (input.end_time <= input.start_time) {
      throw ApiError.validation("end_time must be after start_time");
    }
    if (input.valid_to !== undefined && input.valid_to !== null && input.valid_to < input.valid_from) {
      throw ApiError.validation("valid_to must be >= valid_from");
    }
    return withTx(async (client) => {
      await this.assertCourseOwned(client, input.course_id, userId);
      const slot = await createSlot(client, input);
      await this.reconciler.reconcileSlot(slot.id, client);
      return slot;
    });
  }

  /** Обновление слота + regenerate в одной транзакции. */
  async updateSlot(userId: string, id: string, patch: UpdateSlotInput): Promise<ScheduleSlotRow> {
    return withTx(async (client) => {
      const existing = await getOwnedSlot(client, id, userId);
      if (!existing) throw ApiError.notFound("slot not found");
      // валидация по итоговому состоянию (patch поверх existing)
      const next = {
        weekday: patch.weekday ?? existing.weekday,
        start_time: patch.start_time ?? existing.start_time,
        end_time: patch.end_time ?? existing.end_time,
        valid_from: patch.valid_from ?? existing.valid_from,
        valid_to: patch.valid_to !== undefined ? patch.valid_to : existing.valid_to,
        kind: patch.kind ?? existing.kind,
      };
      if (typeof next.weekday === "number" && (!Number.isInteger(next.weekday) || next.weekday < 1 || next.weekday > 7)) {
        throw ApiError.validation("weekday: integer 1..7 (1=Mon)");
      }
      if (next.end_time <= next.start_time) {
        throw ApiError.validation("end_time must be after start_time");
      }
      if (next.valid_to !== null && next.valid_to < next.valid_from) {
        throw ApiError.validation("valid_to must be >= valid_from");
      }
      if (patch.kind !== undefined && !(SLOT_KINDS as readonly string[]).includes(patch.kind)) {
        throw ApiError.validation(`kind: one of ${SLOT_KINDS.join(", ")}`);
      }
      const updated = await updateSlot(client, id, patch);
      if (!updated) throw ApiError.notFound("slot not found");
      await this.reconciler.reconcileSlot(id, client);
      return updated;
    });
  }

  /** Удаление слота: все его экземпляры + (FK-каскадом) исключения, одна tx. */
  async deleteSlot(userId: string, id: string): Promise<void> {
    await withTx(async (client) => {
      const existing = await getOwnedSlot(client, id, userId);
      if (!existing) throw ApiError.notFound("slot not found");
      await deleteUnplannedSlotInstances(client, id, []); // все kind='class' экземпляры
      await deleteSlot(client, id);
    });
  }

  // ---------------- exceptions ----------------

  /** Исключение + reconcile слота в одной транзакции. */
  async createException(userId: string, input: CreateExceptionInput): Promise<ScheduleExceptionRow> {
    if (!(EXCEPTION_KINDS as readonly string[]).includes(input.exception_kind)) {
      throw ApiError.validation(`exception_kind: one of ${EXCEPTION_KINDS.join(", ")}`);
    }
    if (input.exception_kind === "extra" && (input.new_start === undefined || input.new_start === null)) {
      throw ApiError.validation("new_start is required for exception_kind='extra'");
    }
    return withTx(async (client) => {
      const slot = await getOwnedSlot(client, input.schedule_slot_id, userId);
      if (!slot) throw ApiError.notFound("slot not found");
      const ex = await createException(client, input);
      await this.reconciler.reconcileSlot(slot.id, client);
      return ex;
    });
  }

  async updateException(userId: string, id: string, patch: UpdateExceptionInput): Promise<ScheduleExceptionRow> {
    if (patch.exception_kind !== undefined && !(EXCEPTION_KINDS as readonly string[]).includes(patch.exception_kind)) {
      throw ApiError.validation(`exception_kind: one of ${EXCEPTION_KINDS.join(", ")}`);
    }
    return withTx(async (client) => {
      const existing = await getOwnedException(client, id, userId);
      if (!existing) throw ApiError.notFound("exception not found");
      if (
        (patch.exception_kind ?? existing.exception_kind) === "extra" &&
        (patch.new_start === undefined ? existing.new_start : patch.new_start) === null
      ) {
        throw ApiError.validation("new_start is required for exception_kind='extra'");
      }
      const slotId = patch.schedule_slot_id ?? existing.schedule_slot_id;
      const slot = await getOwnedSlot(client, slotId, userId);
      if (!slot) throw ApiError.notFound("slot not found");
      const updated = await updateException(client, id, patch);
      if (!updated) throw ApiError.notFound("exception not found");
      await this.reconciler.reconcileSlot(slot.id, client);
      return updated;
    });
  }

  /** Удаление исключения + regenerate (строки-«хвосты» удаляются) — одна tx. */
  async deleteException(userId: string, id: string): Promise<void> {
    await withTx(async (client) => {
      const existing = await getOwnedException(client, id, userId);
      if (!existing) throw ApiError.notFound("exception not found");
      await deleteException(client, id);
      await this.reconciler.reconcileSlot(existing.schedule_slot_id, client);
    });
  }

  // ---------------- agenda / events ----------------

  /**
   * Повестка дня (dayAgenda). date — календарная дата; TZ — из users.
   */
  async dayAgenda(userId: string, date: string): Promise<AgendaItem[]> {
    return this.rangeAgenda(userId, date, date);
  }

  /**
   * Повестка диапазона календарных дат [from, to] в TZ пользователя.
   */
  async rangeAgenda(userId: string, fromDate: string, toDate: string): Promise<AgendaItem[]> {
    if (toDate < fromDate) throw ApiError.validation("to must be >= from");
    const tz = await getUserTimezone(undefined, userId);
    const rangeStart = dayBoundaries(fromDate, tz).start;
    const rangeEnd = dayBoundaries(addDays(toDate, 1), tz).start;
    const now = new Date();
    const items: AgendaItem[] = [];

    const events = await getEventsInRange(undefined, userId, rangeStart, rangeEnd);
    for (const e of events) {
      items.push({
        kind: e.kind,
        title: e.title,
        starts_at: e.starts_at.toISOString(),
        ends_at: e.ends_at?.toISOString() ?? null,
        location: e.location,
        overdue: false,
        all_day: e.all_day,
        source_id: e.id,
      });
    }

    const deadlines = await getPool().query<{ id: string; title: string; due_at: Date; status: string }>(
      "SELECT id, title, due_at, status FROM assignments WHERE user_id = $1 AND due_at >= $2 AND due_at < $3 AND status IN ('todo','in_progress')",
      [userId, rangeStart, rangeEnd],
    );
    for (const d of deadlines.rows) {
      items.push({
        kind: "deadline",
        title: d.title,
        starts_at: d.due_at.toISOString(),
        ends_at: null,
        location: null,
        overdue: d.due_at < now,
        all_day: false,
        source_id: d.id,
      });
    }

    const blocks = await getPool().query<{ id: string; title: string; day: string }>(
      `SELECT spi.id, spi.title, spi.day
       FROM study_plan_items spi JOIN study_plans sp ON sp.id = spi.plan_id
       WHERE sp.user_id = $1 AND spi.day >= $2::date AND spi.day <= $3::date AND spi.status = 'planned'
       ORDER BY spi.day ASC, spi.position ASC`,
      [userId, fromDate, toDate],
    );
    for (const b of blocks.rows) {
      items.push({
        kind: "study_block",
        title: b.title,
        starts_at: dayBoundaries(b.day, tz).start.toISOString(),
        ends_at: null,
        location: null,
        overdue: false,
        all_day: true,
        source_id: b.id,
      });
    }

    items.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    return items;
  }

  /** Ручное событие (POST /v1/calendar). */
  async createEvent(
    userId: string,
    input: { kind: string; title: string; starts_at: Date; ends_at?: Date | null; location?: string | null; notes?: string | null },
  ) {
    if (!(MANUAL_EVENT_KINDS as readonly string[]).includes(input.kind)) {
      throw ApiError.validation(`kind: one of ${MANUAL_EVENT_KINDS.join(", ")}`);
    }
    if (typeof input.title !== "string" || input.title.trim().length === 0) {
      throw ApiError.validation("title: non-empty string");
    }
    if (input.ends_at && input.ends_at <= input.starts_at) {
      throw ApiError.validation("ends_at must be after starts_at");
    }
    return createManualEvent(userId, input);
  }

  // ---------------- валидация ----------------

  private validateSlotInput(
    _courseId: string,
    weekday: unknown,
    _start_time: string,
    _end_time: string,
    _valid_from: string,
    _valid_to: string | null | undefined,
    kind: unknown,
  ): void {
    if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      throw ApiError.validation("weekday: integer 1..7 (1=Mon)");
    }
    if (kind !== undefined && !(SLOT_KINDS as readonly string[]).includes(kind as string)) {
      throw ApiError.validation(`kind: one of ${SLOT_KINDS.join(", ")}`);
    }
  }

  private async assertCourseOwned(client: PoolClient, courseId: string, userId: string): Promise<void> {
    const res = await client.query<{ n: number }>("SELECT 1 AS n FROM courses WHERE id = $1 AND user_id = $2", [
      courseId,
      userId,
    ]);
    if (!res.rows[0]) throw ApiError.notFound("course not found");
  }
}
