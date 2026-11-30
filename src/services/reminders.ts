/**
 * src/services/reminders.ts — напоминания (tech spec §3.3.5, F2-4).
 *
 * Компоненты:
 *   - Чистые функции (unit-тестируемы без БД):
 *       parseIntervalMs        — интервал PG ('1 day', '30 minutes', ...) в ms;
 *       shiftForQuietHours     — тихие часы: сдвиг remind_at до конца окна
 *                                (п.3 §3.3.5: «не ошибка, не потеря»);
 *       nextRruleOccurrence    — повторяющиеся напоминания FREQ=DAILY|WEEKLY
 *                                (+INTERVAL, п.6 §3.3.5); ошибка -> null;
 *       decideReminderStep     — решение по просроченному reminder'у:
 *                                send / skip-inflight / wait-backoff / giveup.
 *   - ReminderService.tickForAgent — тик диспетчера (30 c, цикл 'reminders'):
 *     тихие часы -> сдвиг; иначе отправка ЧЕРЕЗ Outbox (принцип 13,
 *     ADR-011) + контроль результата: sent -> status='sent' (или rrule:
 *     remind_at = next occurrence, статус pending); failed -> попытка
 *     зафиксирована строкой notifications, повтор — по backoff
 *     5/15/45 мин (deps.backoffMs, в тестах сжимается), 3 неудачи ->
 *     status='failed' + алерт (agent_actions 'reminder_delivery_failed').
 *   - ensureReminderForAssignment — авто-создание при создании/импорте
 *     задания с due_at (п.1 §3.3.5; хук в AssignmentService, F2-4).
 *     Только при включённой фиче 'reminders' (ADR-006).
 *   - runReminderBackfill — однократный бэкалл для уже существующих
 *     заданий (бэкап-скрипт: scripts/reminderBackfill.ts; вызывается при
 *     первом старте диспетчера, server.ts).
 *
 * Аудит (принцип 4): каждая отправка — строка notifications (reminder_id);
 * финальные сбои — agent_actions 'reminder_delivery_failed'.
 */
import type { ActiveAgent } from "../db/agents.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { getNotification, countFailedByReminder, latestNotificationByReminder } from "../db/notifications.js";
import { getNotificationSettings } from "../db/notificationSettings.js";
import {
  createReminderRow,
  listDueReminders,
  markReminderFailed,
  markReminderSent,
  reminderExists,
  setRemindAt,
} from "../db/reminders.js";
import { logAgentAction } from "../db/audit.js";
import { getPool, withTx } from "../db/pool.js";
import { FeatureService } from "../core/featureService.js";
import { addDays, dateStrOf, timeStrOf, wallClockToUtc } from "../core/timezones.js";
import type { Outbox } from "./delivery/outbox.js";

// ---------------- чистые функции ----------------

/**
 * Интервал PG в ms: '1 day', '3 hours', '90 minutes', '30 seconds'
 * (компоненты можно комбинировать: '1 day 2 hours'). whitespace-независимо.
 * Не-интервал (пусто/мусор) -> бросает (вызовер решает: default).
 */
export function parseIntervalMs(literal: string): number {
  const units: Array<[RegExp, number]> = [
    [/(?:\d+(?:\.\d+)?)\s*(?:day|days|d)\b/g, 86_400_000],
    [/(?:\d+(?:\.\d+)?)\s*(?:hour|hours|hr|hrs|h)\b/g, 3_600_000],
    [/(?:\d+(?:\.\d+)?)\s*(?:minute|minutes|min|mins|m)\b/g, 60_000],
    [/(?:\d+(?:\.\d+)?)\s*(?:second|seconds|sec|secs|s)\b/g, 1_000],
  ];
  let total = 0;
  let matched = 0;
  let rest = literal.replace(/,/g, " ");
  for (const [re, ms] of units) {
    for (const m of rest.matchAll(re)) {
      total += Number(m[0].match(/^\s*(\d+(?:\.\d+)?)/)![1]) * ms;
      matched++;
      rest = rest.replace(m[0], " ");
    }
  }
  // остаток после вычитания компонент: только цифры/разделители — иначе мусор
  if (matched === 0 || rest.replace(/[\d\s.,:\-]/g, "").length > 0) {
    throw new Error(`reminders: bad interval literal '${literal}'`);
  }
  return total;
}

/**
 * Тихие часы (п.3 §3.3.5): если now внутри окна -> вернуть конец окна
 * (wall-clock в TZ), иначе null. Окно — API-представление [a,b):
 * b < a — переход через полночь (напр. [23,7)); a == b — окно пустое.
 */
export function shiftForQuietHours(now: Date, tz: string, quiet: [number, number] | null): Date | null {
  if (quiet === null) return null;
  const [a, b] = quiet;
  if (a === b) return null;
  const p = localParts(now, tz);
  const hour = p.h + p.min / 60;
  let inWindow = false;
  let end: { dayOffset: number; hour: number };
  if (b > a) {
    inWindow = hour >= a && hour < b;
    end = { dayOffset: 0, hour: b };
  } else {
    // overnight: [a,24) ∪ [0,b)
    inWindow = hour >= a || hour < b;
    end = hour >= a ? { dayOffset: 1, hour: b } : { dayOffset: 0, hour: b };
  }
  if (!inWindow) return null;
  const day = addDays(dateStrOf(now, tz), end.dayOffset);
  return wallClockToUtc(day, `${String(end.hour).padStart(2, "0")}:00:00`, tz);
}

function localParts(date: Date, tz: string): { h: number; min: number } {
  const s = timeStrOf(date, tz);
  const [h, m] = s.split(":").map(Number);
  return { h: h ?? 0, min: m ?? 0 };
}

/**
 * Повторяющиеся напоминания (п.6 §3.3.5): FREQ=DAILY|WEEKLY, INTERVAL>=1.
 * anchor — предыдущее срабатывание; результат — следующее (wall-clock время
 * сохраняется, календарное сложение по TZ — DST-безопасно).
 * Неподдерживаемый/битый rrule -> null (вызовер: status='failed').
 */
export function nextRruleOccurrence(anchor: Date, rrule: string, tz: string): Date | null {
  const m = rrule
    .toUpperCase()
    .match(/FREQ=(DAILY|WEEKLY)/);
  if (!m) return null;
  const freq = m[1]!;
  const intM = rrule.toUpperCase().match(/INTERVAL=(\d+)/);
  const interval = intM ? Number(intM[1]) : 1;
  if (!Number.isInteger(interval) || interval < 1) return null;
  const dayStep = (freq === "DAILY" ? 1 : 7) * interval;
  const day = addDays(dateStrOf(anchor, tz), dayStep);
  const t = timeStrOf(anchor, tz);
  try {
    return wallClockToUtc(day, `${t}:00`, tz);
  } catch {
    return null;
  }
}

export type ReminderStep = "send" | "skip-inflight" | "wait-backoff" | "giveup-failed";

/**
 * Решение по просроченному pending-reminder'у (чистое — unit-тесты):
 *   latest=null                      -> send (первая попытка);
 *   latest.status='pending'          -> skip-inflight (dispatch-цикл
 *                                       доставляет; дублей не создаём);
 *   latest.status='sent'             -> send (защитное: rrule-сдвиг мог
 *                                       поставить remind_at в прошлое);
 *   latest.status='failed'           -> failedCount >= maxAttempts
 *                                       -> giveup-failed;
 *                                       now < sent_at + backoff[n-1]
 *                                       (n = failedCount: 5/15/45 мин)
 *                                       -> wait-backoff;
 *                                       иначе -> send (новая строка).
 * Номер попытки = число failed-строк notifications (DDL без attempts).
 */
export function decideReminderStep(args: {
  latest: { status: string; sent_at: Date } | null;
  failedCount: number;
  now: Date;
  backoffMs: number[];
  maxAttempts: number;
}): ReminderStep {
  const { latest, failedCount, now, backoffMs, maxAttempts } = args;
  if (latest === null) return "send";
  if (latest.status === "pending" || latest.status === "sending") return "skip-inflight";
  if (latest.status !== "failed") return "send";
  if (failedCount >= maxAttempts) return "giveup-failed";
  // n-я повторная попытка ждёт backoff[n-1] (5/15/45 мин)
  const backoff = backoffMs[Math.min(failedCount - 1, backoffMs.length - 1)] ?? 0;
  if (now.getTime() < latest.sent_at.getTime() + backoff) return "wait-backoff";
  return "send";
}

// ---------------- сервис ----------------

export interface ReminderServiceDeps {
  outbox: Outbox;
  /** Часовая стрелка (тесты: управляемое время). Default real. */
  now?: () => Date;
  /** Backoff повторов, ms (по умолчанию 5/15/45 мин, §3.3.5 п.5). */
  backoffMs?: number[];
  /** Лимит неудачных попыток до status='failed' (default 3). */
  maxAttempts?: number;
  log?: (msg: string) => void;
}

export interface TickStats {
  sent: number;
  shifted: number; // тихие часы
  failed: number; // финальный сбой (алерт отправлен)
  skipped: number; // in-flight / backoff
}

const DEFAULT_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000];

export class ReminderService {
  constructor(private readonly deps: ReminderServiceDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /**
   * Один тик диспетчера по агенту (цикл 'reminders', 30 c):
   * просроченные pending -> тихие часы (сдвиг) либо отправка через Outbox
   * со контролем результата (см. модульный docstring).
   */
  async tickForAgent(agent: ActiveAgent, runId?: number): Promise<TickStats> {
    const now = this.now();
    const stats: TickStats = { sent: 0, shifted: 0, failed: 0, skipped: 0 };
    const due = await listDueReminders(agent.user_id, now);
    if (due.length === 0) return stats;

    const ns = await getNotificationSettings(agent.user_id);
    const quiet = ns?.quiet_hours ?? null;
    const shift = shiftForQuietHours(now, agent.tz, quiet);

    for (const rem of due) {
      // п.3 §3.3.5: тихие часы — сдвиг до конца окна (не ошибка, не потеря)
      if (shift) {
        await setRemindAt(rem.id, shift);
        stats.shifted++;
        continue;
      }
      const latest = await latestNotificationByReminder(rem.id);
      const failedCount = await countFailedByReminder(rem.id);
      const step = decideReminderStep({
        latest: latest ? { status: latest.status, sent_at: latest.sent_at } : null,
        failedCount,
        now,
        backoffMs: this.deps.backoffMs ?? DEFAULT_BACKOFF_MS,
        maxAttempts: this.deps.maxAttempts ?? 3,
      });
      if (step === "skip-inflight" || step === "wait-backoff") {
        stats.skipped++;
        continue;
      }
      if (step === "giveup-failed") {
        await markReminderFailed(rem.id);
        stats.failed++;
        await this.alertDeliveryFailed(agent, runId, rem, failedCount, "max attempts reached");
        continue;
      }
      // send: новая строка outbox (принцип 13) + немедленный drain для
      // контроля результата (dispatch-цикл остаётся страховкой)
      const payload = {
        type: "reminder",
        reminder_id: rem.id,
        entity_type: rem.entity_type,
        message: rem.message ?? `Напоминание: ${rem.entity_type}`,
      };
      const notif = await this.deps.outbox.enqueue(undefined, rem.user_id, rem.channel, payload, rem.id);
      await this.deps.outbox.drainForUser(rem.user_id);
      const row = await getNotification(notif.id);
      if (row?.status === "sent") {
        if (rem.rrule) {
          // п.6 §3.3.5: следующее срабатывание; ошибка расчёта -> failed
          const next = nextRruleOccurrence(rem.remind_at, rem.rrule, agent.tz);
          if (next === null) {
            await markReminderFailed(rem.id);
            stats.failed++;
            await this.alertDeliveryFailed(agent, runId, rem, failedCount, `bad rrule: ${rem.rrule}`);
          } else {
            await setRemindAt(rem.id, next);
            stats.sent++;
            this.log(`reminders: ${rem.id} sent, rrule next=${next.toISOString()}`);
          }
        } else {
          await markReminderSent(rem.id);
          stats.sent++;
        }
      } else if (row?.status === "failed") {
        const failedNow = await countFailedByReminder(rem.id);
        if (failedNow >= (this.deps.maxAttempts ?? 3)) {
          await markReminderFailed(rem.id);
          stats.failed++;
          await this.alertDeliveryFailed(agent, runId, rem, failedNow, row.error ?? "delivery failed");
        }
        // иначе: ждём backoff (решение на следующем тике, decideReminderStep)
      }
      // row 'pending' (429/5xx/сеть): dispatch-цикл повторит; тик не делает
    }
    return stats;
  }

  private async alertDeliveryFailed(
    agent: ActiveAgent,
    runId: number | undefined,
    rem: { id: string; user_id: string; entity_type: string },
    attempts: number,
    reason: string,
  ): Promise<void> {
    this.log(`reminders: ${rem.id} FAILED after ${attempts} attempt(s): ${reason}`);
    await logAgentAction({
      agentId: agent.id,
      runId,
      action: "reminder_delivery_failed",
      entity: { type: "reminder", id: rem.id },
      payload: { attempts, reason, entity_type: rem.entity_type },
    });
    const ns = await getNotificationSettings(rem.user_id);
    const channel: "telegram" | "webchat" = (ns?.default_channels[0] ?? "telegram") as "telegram" | "webchat";
    const alertPayload = { type: "reminder_failed", reminder_id: rem.id, attempts, reason };
    await this.deps.outbox.enqueue(undefined, rem.user_id, channel, alertPayload, null, {
      event: "notification",
      data: alertPayload,
    });
  }

  private log(msg: string): void {
    this.deps.log?.(msg);
  }
}

// ---------------- авто-создание (п.1 §3.3.5) ----------------

/**
 * Авто-напоминание для задания с дедлайном (п.1 §3.3.5):
 * remind_at = due_at - offset (offset из agents.settings.reminders.
 * offset_before, default '1 day'), channel = default_channels[0].
 * Только при включённой фиче 'reminders' (ADR-006); дедуп по сущности.
 * Вызывается ИЗНАЧАЛЬНО ПОСЛЕ коммита создания/импорта задания
 * (хук в AssignmentService) — строка reminders сама по себе.
 * Возвращает id напоминания или null (не создано: нет due_at/агента/фичи/дубль).
 */
export async function ensureReminderForAssignment(
  userId: string,
  assignmentId: string,
  dueAt: Date | null,
  title?: string | null,
): Promise<string | null> {
  if (dueAt === null) return null;
  if (await reminderExists("assignment", assignmentId)) return null;
  const agent = await getActiveAgentByUserId(userId);
  if (!agent) return null;
  const feature = await new FeatureService().isEnabled(agent.id, "reminders");
  if (!feature) return null;

  const settings = (agent.settings?.reminders ?? {}) as Record<string, unknown>;
  let offset = "1 day";
  if (typeof settings.offset_before === "string") {
    try {
      parseIntervalMs(settings.offset_before);
      offset = settings.offset_before;
    } catch {
      // битый offset в settings — default
    }
  }
  const ns = await getNotificationSettings(userId);
  const channel: "telegram" | "webchat" = (ns?.default_channels[0] ?? "telegram") as "telegram" | "webchat";
  const remindAt = new Date(dueAt.getTime() - parseIntervalMs(offset));
  const row = await createReminderRow({
    user_id: userId,
    entity_type: "assignment",
    entity_id: assignmentId,
    remind_at: remindAt,
    offset_before: offset,
    channel,
    message: title ? `Скоро дедлайн: «${title}»` : `Скоро дедлайн по заданию`,
  });
  return row.id;
}

// ---------------- бэкалл (однократный) ----------------

/**
 * Бэкалл-создание напоминаний для уже существующих заданий с due_at
 * в будущем (F2-4: «однократная миграция-скрипт при первом старте
 * диспетчера»). Гвард: строка agent_actions 'reminders_backfill'
 * (записывается при создании >=1 напоминания; force — ручной прогон
 * через scripts/reminderBackfill.ts --force). Возвращает число
 * созданных напоминаний.
 */
export async function runReminderBackfill(force = false): Promise<number> {
  const pool = getPool();
  if (!force) {
    const done = await pool.query("SELECT 1 FROM agent_actions WHERE action = 'reminders_backfill' LIMIT 1");
    if (done.rows.length > 0) return 0;
  }
  return withTx(async (c) => {
    const users = await c.query<{ user_id: string; agent_id: string; settings: Record<string, unknown> | null }>(
      `SELECT DISTINCT u.id AS user_id, a.id AS agent_id, a.settings
       FROM assignments asg
       JOIN users u ON u.id = asg.user_id
       JOIN agents a ON a.user_id = u.id
       WHERE asg.due_at > now()
         AND asg.status IN ('todo','in_progress')
         AND NOT EXISTS (
           SELECT 1 FROM reminders r WHERE r.entity_type = 'assignment' AND r.entity_id = asg.id
         )`,
    );
    let created = 0;
    for (const u of users.rows) {
      const enabled = await new FeatureService().isEnabled(u.agent_id, "reminders");
      if (!enabled) continue;
      const settings = (u.settings?.reminders ?? {}) as Record<string, unknown>;
      let offset = "1 day";
      if (typeof settings.offset_before === "string") {
        try {
          parseIntervalMs(settings.offset_before);
          offset = settings.offset_before;
        } catch {
          // default
        }
      }
      const ns = await getNotificationSettings(u.user_id);
      const channel: "telegram" | "webchat" = (ns?.default_channels[0] ?? "telegram") as "telegram" | "webchat";
      const rows = await c.query<{ id: string; due_at: Date; title: string }>(
        `SELECT id, due_at, title FROM assignments
         WHERE user_id = $1 AND due_at > now() AND status IN ('todo','in_progress')
           AND NOT EXISTS (
             SELECT 1 FROM reminders r WHERE r.entity_type = 'assignment' AND r.entity_id = assignments.id
           )`,
        [u.user_id],
      );
      for (const r of rows.rows) {
        await c.query(
          `INSERT INTO reminders (user_id, entity_type, entity_id, remind_at, offset_before, channel, message)
           VALUES ($1, 'assignment', $2, $3, $4::interval, $5, $6)`,
          [u.user_id, r.id, new Date(r.due_at.getTime() - parseIntervalMs(offset)), offset, channel, `Скоро дедлайн: «${r.title}»`],
        );
        created++;
      }
    }
    if (created > 0) {
      // гвард «однократности» (agent_id — любого затронутого агента)
      const first = users.rows[0];
      if (first) {
        await c.query(
          `INSERT INTO agent_actions (agent_id, action, payload)
           VALUES ($1, 'reminders_backfill', $2::jsonb)`,
          [first.agent_id, JSON.stringify({ created, force })],
        );
      }
    }
    return created;
  });
}
