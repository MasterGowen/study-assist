/**
 * src/services/reconciler.ts — Reconciler: материализация расписания
 * (tech spec §3.3.1, ADR-002). Детерминированный алгоритм:
 *
 * 1. Окно:
 *    - reconcileAll: [min(valid_from) по слотам, today + RECONCILE_WINDOW_WEEKS];
 *    - точечный reconcileSlot: [valid_from, valid_to ?? today+горизонт] —
 *      весь окрестный горизонт слота.
 * 2. Для каждого активного слота — экземпляр на каждую дату d окна, где
 *    weekday(d) = slot.weekday: starts_at = d + slot.start_time **в TZ
 *    пользователя**, ends_at = d + slot.end_time. Контент детерминирован:
 *    kind='class', origin='agent', course_id=slot.course_id,
 *    title = "<course.name> (<slot.kind>)", location=slot.location.
 * 3. Исключения (применяются, только если on_date в окне ∩ validity слота):
 *    - cancelled → экземпляр дня status='canceled' (создаётся, если отсутствовал);
 *    - moved     → исходный экземпляр 'moved' + НОВЫЙ на new_start/new_end
 *                  ('planned'); new_start отсутствует → d + slot.start_time;
 *                  new_end отсутствует → new_start + длительность слота;
 *    - extra     → дополнительный экземпляр на new_start/new_end ('planned'),
 *                  оригинал не трогается.
 * 4. Запись — upsertSlotInstances: INSERT ... ON CONFLICT (slot_id, starts_at)
 *    DO UPDATE по полному контенту (детерминированность → повторный прогон
 *    ничего не меняет — критерий F1-3 сценарий 6).
 * 5. Удаление нематериализованных строк (deleteUnplannedSlotInstances) —
 *    сужение valid_to или удаление исключения; удаление слота — все его
 *    экземпляры.
 *
 * Контракт: «отменённая пара = строка со status='canceled', а не отсутствие
 * строки» (ADR-002).
 *
 * Запуск (§3.3.1 п.7): в транзакциях CRUD CalendarService (client передаётся
 * снаружи — одна транзакция) + фоновый полный прогон (agent_runs
 * run_kind='reconcile' — только для фонового; таймер — F4).
 */
import type { PoolClient } from "pg";
import { withTx } from "../db/pool.js";
import { getUserTimezone } from "../db/users.js";
import {
  getSlot,
  listAllSlots,
  listExceptionsForSlot,
  type ScheduleExceptionRow,
  type ScheduleSlotRow,
} from "../db/schedule.js";
import { deleteUnplannedSlotInstances, upsertSlotInstances } from "../db/calendarEvents.js";
import { addDays, timeToSeconds, wallClockToUtc, weekdayOf } from "../core/timezones.js";

export interface SlotForGeneration {
  id: string;
  weekday: number;
  start_time: string;
  end_time: string;
  kind: string;
  location: string | null;
  valid_from: string;
  valid_to: string | null;
  course_id: string;
  course_name: string;
  user_id: string;
}

export interface GeneratedInstance {
  starts_at: Date;
  ends_at: Date | null;
  status: "planned" | "canceled" | "moved";
}

const MAX_DAYS = 400; // защита от мусорных данных в valid_from/valid_to

/**
 * Чистая функция: генерация экземпляров одного слота + применение
 * исключений (unit-тестируется на фиксированных датах/TZ, без БД).
 * Возвращает список БЕЗ дублей по starts_at (Map).
 */
export function generateSlotInstances(
  slot: SlotForGeneration,
  exceptions: ScheduleExceptionRow[],
  window: { from: string; to: string },
  tz: string,
): GeneratedInstance[] {
  const byStart = new Map<number, GeneratedInstance>();
  // окно ∩ validity слота
  const from = slot.valid_from > window.from ? slot.valid_from : window.from;
  const to = slot.valid_to !== null && slot.valid_to < window.to ? slot.valid_to : window.to;
  if (from <= to) {
    let days = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (++days > MAX_DAYS) break;
      if (weekdayOf(d) !== slot.weekday) continue;
      byStart.set(
        wallClockToUtc(d, slot.start_time, tz).getTime(),
        {
          starts_at: wallClockToUtc(d, slot.start_time, tz),
          ends_at: wallClockToUtc(d, slot.end_time, tz),
          status: "planned",
        },
      );
    }
  }

  const durationMs = (timeToSeconds(slot.end_time) - timeToSeconds(slot.start_time)) * 1000;
  for (const ex of exceptions) {
    // только в пределах validity слота (сужение valid_to → исключения
    // за его пределами не применяются, строки удаляются шагом 5)
    if (ex.on_date < from || ex.on_date > to) continue;
    if (ex.exception_kind === "cancelled") {
      const starts = wallClockToUtc(ex.on_date, slot.start_time, tz);
      const inst = byStart.get(starts.getTime()) ?? {
        starts_at: starts,
        ends_at: wallClockToUtc(ex.on_date, slot.end_time, tz),
        status: "planned" as const,
      };
      inst.status = "canceled";
      byStart.set(starts.getTime(), inst);
    } else {
      // moved / extra: новый экземпляр
      const starts = ex.new_start ?? wallClockToUtc(ex.on_date, slot.start_time, tz);
      const ends = ex.new_end ?? new Date(starts.getTime() + durationMs);
      if (ex.exception_kind === "moved") {
        const originalKey = wallClockToUtc(ex.on_date, slot.start_time, tz).getTime();
        const original = byStart.get(originalKey);
        if (original) {
          original.status = "moved";
        } else {
          byStart.set(originalKey, {
            starts_at: new Date(originalKey),
            ends_at: wallClockToUtc(ex.on_date, slot.end_time, tz),
            status: "moved",
          });
        }
        if (starts.getTime() === originalKey) {
          // дегенеративный moved без new_start: время совпадает с исходным —
          // строка остаётся 'moved', дубля нет (UNIQUE slot_id+starts_at)
          continue;
        }
      }
      byStart.set(starts.getTime(), { starts_at: starts, ends_at: ends, status: "planned" });
    }
  }
  return [...byStart.values()];
}

export class Reconciler {
  private readonly horizonDays: number;

  constructor(windowWeeks: number = 8) {
    this.horizonDays = Math.max(1, Math.trunc(windowWeeks)) * 7;
  }

  /**
   * Точечный reconcile одного слота. С существующей транзакцией (client —
   * вызов из CRUD) или в своей (client не задан).
   */
  async reconcileSlot(slotId: string, client?: PoolClient): Promise<void> {
    const run = async (c: PoolClient): Promise<void> => {
      const slot = await getSlot(c, slotId);
      if (!slot) return; // слот уже удалён — делать нечего
      const exceptions = await listExceptionsForSlot(c, slotId);
      const tz = await getUserTimezone(c, slot.user_id);
      const today = new Date().toISOString().slice(0, 10);
      const window = { from: slot.valid_from, to: slot.valid_to ?? addDays(today, this.horizonDays) };
      await this.applySlot(c, slot, exceptions, window, tz);
    };
    if (client) return run(client);
    return withTx(run);
  }

  /**
   * Полный прогон: окно [min(valid_from) по слотам, today + горизонт]
   * (§3.3.1 п.1, п.6 — валидационный ежесуточный прогон; таймер — F4).
   */
  async reconcileAll(client?: PoolClient): Promise<void> {
    const run = async (c: PoolClient): Promise<void> => {
      const slots = await listAllSlots(c);
      if (slots.length === 0) return;
      const today = new Date().toISOString().slice(0, 10);
      const window = {
        from: slots.reduce((min, s) => (s.valid_from < min ? s.valid_from : min), slots[0]!.valid_from),
        to: addDays(today, this.horizonDays),
      };
      for (const slot of slots) {
        const exceptions = await listExceptionsForSlot(c, slot.id);
        const tz = await getUserTimezone(c, slot.user_id);
        await this.applySlot(c, slot, exceptions, window, tz);
      }
    };
    if (client) return run(client);
    return withTx(run);
  }

  private async applySlot(
    c: PoolClient,
    slot: ScheduleSlotRow,
    exceptions: ScheduleExceptionRow[],
    window: { from: string; to: string },
    tz: string,
  ): Promise<void> {
    const instances = generateSlotInstances(slot, exceptions, window, tz);
    await upsertSlotInstances(c, {
      slotId: slot.id,
      userId: slot.user_id,
      courseId: slot.course_id,
      courseName: slot.course_name,
      slotKind: slot.kind,
      location: slot.location,
      instances,
    });
    await deleteUnplannedSlotInstances(c, slot.id, instances.map((i) => i.starts_at));
  }
}
