/**
 * src/services/digest.ts — утренний дайджест (требование №7, tech spec §3.3.4, F2-4).
 *
 * Состав payload (критерий F2-4, документация по бэклогу):
 *   {
 *     date:             «YYYY-MM-DD» (TZ пользователя),
 *     agenda:           CalendarService.dayAgenda — занятия, дедлайны
 *                       (с флагом overdue), план дня (study_block из
 *                       study_plan_items),
 *     pending_confirms: число элементов мониторинга, ожидающих
 *                       подтверждения (scraped_items import_status='new'),
 *     alerts:           алерты молчащих источников (agent_actions
 *                       'source_silent_alert' за день),
 *     text:             LLM-текст (генерационный профиль; включается
 *                       agents.settings.digest.llm_text) ИЛИ шаблонный
 *                       текст при сбое LLM (деградация, п.3 §3.3.4).
 *   }
 *
 * Жизненный цикл (п.4 §3.3.4): INSERT daily_digests (status='pending')
 * ON CONFLICT (user_id, digest_date) DO NOTHING — повторный срабатывание
 * таймера в тот же день даёт 0 новых строк (критерий №1). Отправка —
 * ЧЕРЕЗ Outbox (принцип 13): первичный канал = default_channels[0]
 * (telegram) + webchat-строка (WS-сигнал + фид). daily_digests.status:
 *   'sent'   — первичная строка доставлена;
 *   'failed' — первичная строка провалилась; повтор 1 раз (после
 *              retryDelayMs), затем отдача (строка остаётся 'failed');
 *   'pending'— в полёте (429/5xx): dispatch-цикл повторит доставку,
 *              статус обновится контроlem следующего тика.
 * Алерт (п.5 §3.3.4): к DIGEST_ALERT_TIME нет 'sent' -> Telegram-алерт
 * + agent_actions 'digest_alert' (не чаще раза в день).
 *
 * Порядок «утро»: plan (07:30, agents.settings.planner.run_at) -> digest
 * (notification_settings.morning_digest_at): строго по времени, каждый
 * цикл — отдельный (scheduler.ts), вызовов между ними нет; дайджест
 * содержит план дня, т.к. день-план материализован раньше (критерий №6).
 */
import type { AppConfig } from "../config.js";
import type { ActiveAgent } from "../db/agents.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { digestNotificationStats, getNotification, hasDigestAlert, lastFailedNotificationForDigest } from "../db/notifications.js";
import { getDailyDigest, insertDailyDigest, markDigestFailed, markDigestSent } from "../db/digests.js";
import { getNotificationSettings } from "../db/notificationSettings.js";
import { logAgentAction } from "../db/audit.js";
import { getPool } from "../db/pool.js";
import { LLMAdapter } from "../llm/adapter.js";
import { CalendarService } from "./calendar.js";
import type { AgendaItem } from "./calendar.js";
import type { Outbox } from "./delivery/outbox.js";
import { dateStrOf, dayBoundaries, timeStrOf } from "../core/timezones.js";

// ---------------- чистые функции (unit-тесты) ----------------

export interface DigestAlertInfo {
  title: string;
  last_checked_at: string | null;
  last_status: string | null;
}

export interface DigestPayload {
  date: string;
  agenda: AgendaItem[];
  pending_confirms: number;
  alerts: DigestAlertInfo[];
  text: string;
}

/** Сборка payload (детерминированная: unit-тесты идемпотентности). */
export function assembleDigestPayload(input: {
  date: string;
  agenda: AgendaItem[];
  pending_confirms: number;
  alerts: DigestAlertInfo[];
  text: string;
}): DigestPayload {
  return {
    date: input.date,
    agenda: [...input.agenda],
    pending_confirms: input.pending_confirms,
    alerts: [...input.alerts],
    text: input.text,
  };
}

/** Шаблонный текст (деградация при сбое LLM, п.3 §3.3.4). */
export function templateDigestText(date: string, agenda: AgendaItem[], pendingConfirms: number, alerts: DigestAlertInfo[]): string {
  const classes = agenda.filter((a) => a.kind === "class").length;
  const deadlines = agenda.filter((a) => a.kind === "deadline");
  const overdue = deadlines.filter((a) => a.overdue).length;
  const planBlocks = agenda.filter((a) => a.kind === "study_block").length;
  return (
    `Доброе утро! Дайджест на ${date}: занятий ${classes}, дедлайнов ${deadlines.length}` +
    `${overdue > 0 ? ` (просрочено ${overdue})` : ""}, плановых блоков ${planBlocks}.` +
    ` Ожидают подтверждения: ${pendingConfirms}. Алертов: ${alerts.length}.`
  );
}

/** Промпт для LLM-текста дайджеста (генерационный профиль). */
export function buildDigestLlmPrompt(date: string, payload: Omit<DigestPayload, "text">): string {
  const agendaLines = payload.agenda
    .map((a) => `- ${a.kind}: ${a.title}${a.overdue ? " (Просрочено)" : ""}`)
    .join("\n");
  const alertsLines = payload.alerts.map((a) => `- ${a.title}`).join("\n");
  return [
    "Ты — ассистент студента. Напиши короткий утренний дайджест (до 5 предложений, на русском, без списков).",
    `Дата: ${date}.`,
    `Повестка дня:\n${agendaLines || "(пусто)"}`,
    `Ожидают подтверждения: ${payload.pending_confirms}.`,
    `Алерты: ${alertsLines || "(нет)"}`,
  ].join("\n");
}

// ---------------- сервис ----------------

export interface DigestRunResult {
  /** id дайджеста, если строка существует (создана или была). */
  digestId?: string;
  /** Текущий статус daily_digests после тика. */
  status?: "pending" | "sent" | "failed";
  /** Почему тик ничего не сделал (идемпотентность/гварды). */
  skipped?: string;
  /** Отправлен ли алерт «не доставлен к DIGEST_ALERT_TIME» в этом тике. */
  alertSent?: boolean;
}

export interface DigestServiceDeps {
  outbox: Outbox;
  /**
   * LLM-фактория: (agentId, runId) -> обёртка generate (аудит ADR-016
   * привязывается к агенту и run'у). null — только шаблонный текст.
   */
  llm?: ((agentId: string, runId: number) => { generate(prompt: string): Promise<string> } | null) | null;
  calendar?: CalendarService;
  now?: () => Date;
  /** DIGEST_ALERT_TIME (default '09:00', config.ts). */
  digestAlertTime?: string;
  /** Задержка перед ЕДИНСТВЕННЫМ повтором failed-дайджеста (default 10 min). */
  retryDelayMs?: number;
  log?: (msg: string) => void;
}

const DEFAULT_RETRY_DELAY_MS = 10 * 60_000;

export class DigestService {
  constructor(private readonly deps: DigestServiceDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private log(msg: string): void {
    this.deps.log?.(msg);
  }

  /**
   * Один прогон цикла digest-check (1 мин, scheduler.ts) для агента.
   * Возврат — см. DigestRunResult. Аудит: agent_runs (run_kind='digest')
   * ведёт WorkerRuntime (runAgentCycle); строка создаётся даже при skip
   * (guard-логика возвращает log — как monitor: 'no due sources').
   */
  async runForAgent(agent: ActiveAgent, runId?: number): Promise<DigestRunResult> {
    const now = this.now();
    const ns = await getNotificationSettings(agent.user_id);
    if (!ns || !ns.digest_enabled) return { skipped: "digest disabled (notification_settings)" };

    const today = dateStrOf(now, agent.tz);
    const nowHM = timeStrOf(now, agent.tz);
    if (nowHM < ns.morning_digest_at) {
      return { skipped: `before morning_digest_at ${ns.morning_digest_at} (now ${nowHM})` };
    }

    const existing = await getDailyDigest(agent.user_id, today);
    if (existing?.status === "sent") return { digestId: existing.id, status: "sent", skipped: "already sent today" };

    // Повтор failed-дайджеста: ровно 1 (п.4 §3.3.4), после retryDelayMs
    if (existing?.status === "failed") {
      const stats = await digestNotificationStats(existing.id);
      if (stats.failed >= 2) return { digestId: existing.id, status: "failed", skipped: "retry exhausted (1 повтор)" };
      const last = await lastFailedNotificationForDigest(existing.id);
      if (last && now.getTime() < last.sent_at.getTime() + (this.deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)) {
        return { digestId: existing.id, status: "failed", skipped: "retry backoff" };
      }
    }

    // payload (п.2 §3.3.4)
    const calendar = this.deps.calendar ?? new CalendarService();
    const agenda = await calendar.dayAgenda(agent.user_id, today);
    const pendingRes = await getPool().query(
      "SELECT count(*)::int AS n FROM scraped_items WHERE user_id = $1 AND import_status = 'new'",
      [agent.user_id],
    );
    const pendingConfirms = (pendingRes.rows[0] as { n: number }).n;
    const dayStart = dayBoundaries(today, agent.tz).start;
    const alertsRes = await getPool().query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM agent_actions
       WHERE agent_id = $1 AND action = 'source_silent_alert' AND created_at >= $2
       ORDER BY created_at ASC`,
      [agent.id, dayStart],
    );
    const alerts: DigestAlertInfo[] = alertsRes.rows.map((r) => ({
      title: (r.payload?.title as string) ?? "source",
      last_checked_at: (r.payload?.last_checked_at as string | null) ?? null,
      last_status: (r.payload?.last_status as string | null) ?? null,
    }));

    // LLM-текст с деградацией (п.3 §3.3.4)
    let text = templateDigestText(today, agenda, pendingConfirms, alerts);
    const agentRow = await getActiveAgentByUserId(agent.user_id);
    const llmEnabled = (agentRow?.settings?.digest as Record<string, unknown> | undefined)?.llm_text === true;
    if (llmEnabled) {
      const llm = this.deps.llm ? this.deps.llm(agent.id, runId ?? 0) : null;
      if (llm) {
        try {
          const generated = (await llm.generate(buildDigestLlmPrompt(today, { date: today, agenda, pending_confirms: pendingConfirms, alerts }))).trim();
          if (generated) text = generated;
        } catch (err) {
          this.log(`digest: LLM failed, fallback to template: ${err instanceof Error ? err.message : err}`);
        }
      }
    }
    const payload = assembleDigestPayload({ date: today, agenda, pending_confirms: pendingConfirms, alerts, text });

    // строка дайджеста (идемпотентная вставка; повтор failed — та же строка)
    let digest = existing;
    if (digest === null) {
      digest = await insertDailyDigest(agent.user_id, today, payload);
      if (!digest) return { skipped: "conflict: digest for today already exists" };
      this.log(`digest: created for ${today} (${digest.id})`);
    }

    // отправка ЧЕРЕЗ Outbox (принцип 13): первичный канал + webchat-фид
    const primary = (ns.default_channels[0] ?? "telegram") as "telegram" | "webchat";
    const channels: Array<"telegram" | "webchat"> =
      primary === "webchat" ? ["webchat"] : [primary, "webchat"];
    const wsOpts = { event: "notification", data: { type: "digest", digest_date: today } };
    let primaryNotifId: number | null = null;
    for (const ch of channels) {
      const notif = await this.deps.outbox.enqueue(
        undefined,
        agent.user_id,
        ch,
        { type: "digest", digest_id: digest.id, date: today, text: payload.text },
        null,
        wsOpts,
      );
      if (ch === primary) primaryNotifId = notif.id;
    }
    await this.deps.outbox.drainForUser(agent.user_id);

    const primaryRow = primaryNotifId ? await getNotification(primaryNotifId) : null;
    let status: "pending" | "sent" | "failed";
    if (primaryRow?.status === "sent") {
      await markDigestSent(digest.id);
      status = "sent";
    } else if (primaryRow?.status === "failed") {
      await markDigestFailed(digest.id);
      status = "failed";
    } else {
      // 'pending'/'sending': dispatch-цикл повторит; статус обновится позже
      status = "pending";
    }

    // алерт (п.5 §3.3.4): к DIGEST_ALERT_TIME нет sent
    const alertTime = this.deps.digestAlertTime ?? "09:00";
    let alertSent = false;
    if (status !== "sent" && nowHM >= alertTime && !(await hasDigestAlert(agent.id, today))) {
      await logAgentAction({
        agentId: agent.id,
        runId,
        action: "digest_alert",
        entity: null,
        payload: { digest_date: today, morning_digest_at: ns.morning_digest_at, status },
      });
      await this.deps.outbox.enqueue(
        undefined,
        agent.user_id,
        "telegram",
        { type: "digest_alert", digest_date: today, status },
        null,
        { event: "notification", data: { type: "digest_alert", digest_date: today } },
      );
      alertSent = true;
      this.log(`digest: ALERT (no 'sent' by ${alertTime}) for ${today}`);
    }
    return { digestId: digest.id, status, alertSent };
  }
}

/** Фабрика для server.ts/scheduler.ts: LLM с аудитом (agentId/runId). */
export function createDigestService(
  cfg: AppConfig,
  deps: { outbox: Outbox; log?: (msg: string) => void } & Partial<Pick<DigestServiceDeps, "now" | "digestAlertTime" | "retryDelayMs" | "calendar">>,
): DigestService {
  const adapter = new LLMAdapter({ cfg });
  return new DigestService({
    outbox: deps.outbox,
    log: deps.log,
    now: deps.now,
    digestAlertTime: deps.digestAlertTime ?? cfg.digestAlertTime,
    retryDelayMs: deps.retryDelayMs,
    calendar: deps.calendar,
    llm: (agentId, runId) => ({
      generate: (prompt: string) => adapter.generate("generation", prompt, { agentId, runId }),
    }),
  });
}
