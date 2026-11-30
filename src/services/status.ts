/**
 * src/services/status.ts — StatusService (tech spec §3.2, F2-5).
 *
 * Контракт AgentStatus — ОДИН объект, используемый и web-экраном
 * «агент жив» (GET /v1/status), и Telegram-командой /status
 * (текстовое форматирование — formatStatusText, тот же контракт):
 *
 *   generated_at — ISO-момент агрегации (now, injectable).
 *   agent        — {id, user_id, timezone, features: key->enabled}
 *                  (agents + agent_features); null — агента нет.
 *   runs         — window_days=7; by_kind: последние 7 дней agent_runs
 *                  сгруппированы по run_kind:
 *                  {run_kind, total, ok, error, last_started_at,
 *                   last_status, last_log} (источник: agent_runs,
 *                  пишет WorkerRuntime.runAgentCycle, F2-1).
 *   sources      — sources[] {id, title, is_enabled, check_interval,
 *                  last_checked_at, last_status, silent}.
 *                  silent (флаг «молчит», §3.3.3): is_enabled И
 *                  last_checked_at + N*check_interval < now,
 *                  N = cfg.silentSourceIntervals (default 3);
 *                  last_checked_at IS NULL — не «молчит» (никогда не
 *                  проверялся — видно по last_checked_at=null).
 *   digests      — window_days=7: daily_digests за 7 календарных дней
 *                  (TZ-день пользователя): {total, sent, failed,
 *                  pending, last_digest_date, last_status}.
 *   llm          — расход LLM по agent_actions 'llm_call'
 *                  (LLMAdapter пишет каждую попытку, ADR-007):
 *                  last_24h и last_7d — {calls, ok, failed, tokens_in,
 *                  tokens_out, by_profile: profile->{calls, ok,
 *                  tokens_in, tokens_out}}.
 *   pending      — {scraped_new: scraped_items import_status='new'
 *                  (ожидают подтверждения), notifications:
 *                  notifications pending/sending (outbox в полёте)}.
 *
 * Данные только чтение; ошибок «пустой системы» нет — секции с
 * нулями/пустыми массивами (критерий F2-5 №3).
 */
import { getPool } from "../db/pool.js";
import { getActiveAgentByUserId } from "../db/agents.js";
import { getUserTimezone } from "../db/users.js";
import { listAgentFeatures } from "../db/features.js";
import { parseIntervalMs } from "./reminders.js";
import { addDays, dateStrOf } from "../core/timezones.js";

// ---------------- контракт ----------------

export interface StatusLlmWindow {
  calls: number;
  ok: number;
  failed: number;
  tokens_in: number;
  tokens_out: number;
  by_profile: Record<string, { calls: number; ok: number; tokens_in: number; tokens_out: number }>;
}

export interface AgentStatus {
  generated_at: string;
  agent: {
    id: string;
    user_id: string;
    timezone: string;
    features: Record<string, boolean>;
  } | null;
  runs: {
    window_days: number;
    by_kind: Array<{
      run_kind: string;
      total: number;
      ok: number;
      error: number;
      last_started_at: string | null;
      last_status: string | null;
      last_log: string | null;
    }>;
  };
  sources: Array<{
    id: string;
    title: string;
    is_enabled: boolean;
    check_interval: string;
    last_checked_at: string | null;
    last_status: string | null;
    silent: boolean;
  }>;
  digests: {
    window_days: number;
    total: number;
    sent: number;
    failed: number;
    pending: number;
    last_digest_date: string | null;
    last_status: string | null;
  };
  llm: { last_24h: StatusLlmWindow; last_7d: StatusLlmWindow };
  pending: { scraped_new: number; notifications: number };
}

export const RUNS_WINDOW_DAYS = 7;
export const DIGESTS_WINDOW_DAYS = 7;

// ---------------- чистые агрегации (unit-тесты) ----------------

interface LlmCallRow {
  created_at: Date;
  payload: Record<string, unknown> | null;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function emptyWindow(): StatusLlmWindow {
  return { calls: 0, ok: 0, failed: 0, tokens_in: 0, tokens_out: 0, by_profile: {} };
}

function addToWindow(w: StatusLlmWindow, row: LlmCallRow): void {
  const p = row.payload ?? {};
  const profile = typeof p.profile === "string" ? p.profile : "unknown";
  const ok = p.ok === true;
  w.calls++;
  if (ok) w.ok++;
  else w.failed++;
  w.tokens_in += num(p.tokens_in);
  w.tokens_out += num(p.tokens_out);
  const bp = w.by_profile[profile] ?? (w.by_profile[profile] = { calls: 0, ok: 0, tokens_in: 0, tokens_out: 0 });
  bp.calls++;
  if (ok) bp.ok++;
  bp.tokens_in += num(p.tokens_in);
  bp.tokens_out += num(p.tokens_out);
}

/**
 * Расход LLM за 24ч/7д из строк 'llm_call' (чистая функция).
 * `from` — границы окон относительно now: 24ч = now-24h, 7д = now-7d.
 * Строки вне 7-дневного окна игнорируются (оба окна).
 */
export function aggregateLlmSpend(rows: LlmCallRow[], now: Date): { last_24h: StatusLlmWindow; last_7d: StatusLlmWindow } {
  const last24 = emptyWindow();
  const last7d = emptyWindow();
  const cutoff24 = now.getTime() - 24 * 3600_000;
  const cutoff7d = now.getTime() - 7 * 86400_000;
  for (const row of rows) {
    const t = row.created_at.getTime();
    if (t < cutoff7d) continue;
    if (t >= cutoff7d) addToWindow(last7d, row);
    if (t >= cutoff24) addToWindow(last24, row);
  }
  return { last_24h: last24, last_7d: last7d };
}

/**
 * Текстовое форматирование AgentStatus для /status в Telegram
 * (детерминированное: unit-тесты; та же сводка, что и GET /v1/status).
 */
export function formatStatusText(s: AgentStatus): string {
  const lines: string[] = [];
  lines.push(s.agent ? `Агент: ${s.agent.id} (TZ ${s.agent.timezone})` : "Агент: нет");
  if (s.runs.by_kind.length === 0) {
    lines.push(`Циклы (${s.runs.window_days}д): нет прогонов`);
  } else {
    for (const k of s.runs.by_kind) {
      const last = k.last_started_at ? new Date(k.last_started_at).toISOString().slice(0, 16).replace("T", " ") : "—";
      lines.push(
        `Цикл ${k.run_kind}: ${k.total} прогонов (ok ${k.ok}/err ${k.error}), последн. ${last} [${k.last_status ?? "—"}]`,
      );
    }
  }
  const silentCount = s.sources.filter((x) => x.silent).length;
  lines.push(
    `Источники: ${s.sources.length}${silentCount > 0 ? `, молчит ${silentCount}` : ""}${
      s.sources.some((x) => !x.is_enabled) ? " (есть выключенные)" : ""
    }`,
  );
  const d = s.digests;
  lines.push(
    `Дайджесты (${d.window_days}д): всего ${d.total} (sent ${d.sent}/failed ${d.failed}/pending ${d.pending})` +
      (d.last_digest_date ? `, последн. ${d.last_digest_date} [${d.last_status ?? "—"}]` : ""),
  );
  const llmLine = (w: StatusLlmWindow): string =>
    `${w.calls} вызовов (ok ${w.ok}/fail ${w.failed}), токенов ${w.tokens_in}+${w.tokens_out}`;
  lines.push(`LLM 24ч: ${llmLine(s.llm.last_24h)}`);
  lines.push(`LLM 7д: ${llmLine(s.llm.last_7d)}`);
  lines.push(
    `Ожидают: подтверждения ${s.pending.scraped_new}, в очереди доставки ${s.pending.notifications}`,
  );
  return lines.join("\n");
}

// ---------------- сервис ----------------

export interface StatusServiceDeps {
  /** Часовая стрелка (тесты: управляемое время). Default real. */
  now?: () => Date;
  /** N интервалов до флага «молчит» (default cfg.silentSourceIntervals). */
  silentIntervals?: number;
}

export class StatusService {
  constructor(private readonly deps: StatusServiceDeps = {}) {}

  /**
   * Сводка «агент жив» (контракт в модульном docstring). Пустая система —
   * 200-содержимое с нулями (критерий F2-5 №3).
   */
  async agentStatus(userId: string): Promise<AgentStatus> {
    const now = this.deps.now ? this.deps.now() : new Date();
    const pool = getPool();
    const agent = await getActiveAgentByUserId(userId);
    const tz = await getUserTimezone(undefined, userId);

    let features: Record<string, boolean> = {};
    if (agent) {
      const rows = await listAgentFeatures(agent.id);
      features = Object.fromEntries(rows.map((r) => [r.feature_key, r.enabled]));
    }

    // runs: последние 7 дней по агенту (агрегация в JS — объём мал)
    const runsRes = await pool.query<{ run_kind: string; status: string; started_at: Date; log: string | null }>(
      `SELECT ar.run_kind, ar.status, ar.started_at, ar.log
       FROM agent_runs ar JOIN agents a ON a.id = ar.agent_id
       WHERE a.user_id = $1 AND ar.started_at >= now() - ($2 || ' days')::interval
       ORDER BY ar.started_at ASC, ar.id ASC`,
      [userId, String(RUNS_WINDOW_DAYS)],
    );
    const byKind = new Map<string, { total: number; ok: number; error: number; last_started_at: string | null; last_status: string | null; last_log: string | null }>();
    for (const r of runsRes.rows) {
      const e = byKind.get(r.run_kind) ?? { total: 0, ok: 0, error: 0, last_started_at: null, last_status: null, last_log: null };
      e.total++;
      if (r.status === "ok") e.ok++;
      else if (r.status === "error") e.error++;
      // строки в порядке ASC — последняя = самая свежая
      e.last_started_at = r.started_at.toISOString();
      e.last_status = r.status;
      e.last_log = r.log;
      byKind.set(r.run_kind, e);
    }

    // sources + флаг «молчит» (§3.3.3, N интервалов)
    const sourcesRes = await pool.query<{
      id: string;
      title: string;
      is_enabled: boolean;
      check_interval: string;
      last_checked_at: Date | null;
      last_status: string | null;
    }>("SELECT id, title, is_enabled, check_interval, last_checked_at, last_status FROM sources WHERE user_id = $1 ORDER BY title ASC", [userId]);
    const silentN = this.deps.silentIntervals ?? 3;
    const sources = sourcesRes.rows.map((r) => {
      let silent = false;
      if (r.is_enabled && r.last_checked_at) {
        let intervalMs = 6 * 3600_000;
        try {
          intervalMs = parseIntervalMs(r.check_interval);
        } catch {
          // битый интервал — default 6 часов (DDL default)
        }
        silent = r.last_checked_at.getTime() + silentN * intervalMs < now.getTime();
      }
      return {
        id: r.id,
        title: r.title,
        is_enabled: r.is_enabled,
        check_interval: r.check_interval,
        last_checked_at: r.last_checked_at ? r.last_checked_at.toISOString() : null,
        last_status: r.last_status,
        silent,
      };
    });

    // digests: 7 календарных дней (TZ-день пользователя)
    const today = dateStrOf(now, tz);
    const from = addDays(today, -(DIGESTS_WINDOW_DAYS - 1));
    const digRes = await pool.query<{ digest_date: string; status: string }>(
      "SELECT digest_date, status FROM daily_digests WHERE user_id = $1 AND digest_date >= $2::date ORDER BY digest_date ASC",
      [userId, from],
    );
    let digests = { total: 0, sent: 0, failed: 0, pending: 0, last_digest_date: null as string | null, last_status: null as string | null };
    for (const r of digRes.rows) {
      digests.total++;
      if (r.status === "sent") digests.sent++;
      else if (r.status === "failed") digests.failed++;
      else if (r.status === "pending") digests.pending++;
      digests.last_digest_date = r.digest_date;
      digests.last_status = r.status;
    }

    // LLM: строки 'llm_call' за 7 дней (24ч-окно внутри агрегатора)
    const llmRes = await pool.query<{ created_at: Date; payload: Record<string, unknown> | null }>(
      `SELECT created_at, payload FROM agent_actions
       WHERE agent_id = $1 AND action = 'llm_call'
         AND created_at >= now() - ($2 || ' days')::interval
       ORDER BY created_at ASC`,
      [agent?.id ?? "00000000-0000-0000-0000-000000000000", String(RUNS_WINDOW_DAYS)],
    );
    const llm = aggregateLlmSpend(llmRes.rows, now);

    // pending
    const scrapedRes = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM scraped_items WHERE user_id = $1 AND import_status = 'new'",
      [userId],
    );
    const notifRes = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND status IN ('pending','sending')",
      [userId],
    );

    return {
      generated_at: now.toISOString(),
      agent: agent ? { id: agent.id, user_id: agent.user_id, timezone: tz, features } : null,
      runs: { window_days: RUNS_WINDOW_DAYS, by_kind: [...byKind.entries()].map(([run_kind, e]) => ({ run_kind, ...e })) },
      sources,
      digests: { window_days: DIGESTS_WINDOW_DAYS, ...digests },
      llm,
      pending: {
        scraped_new: (scrapedRes.rows[0] as { n: number }).n,
        notifications: (notifRes.rows[0] as { n: number }).n,
      },
    };
  }
}
