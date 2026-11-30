/**
 * src/services/delivery/outbox.ts — Outbox на таблице notifications (F2-3,
 * принцип 13: отправка в обход Outbox запрещена).
 *
 * enqueue: строка status='pending' (та же очередь, что пишет MonitorWorker
 * F2-2; 'pending' — состояние очереди, DDL-комментарий sent/failed
 * дополнен — README). Для webchat-канала сразу WS-событие (F2-3 №3).
 *
 * drain (цикл dispatch, F2-1): атомарный claim 'pending' -> 'sending'
 * (UPDATE ... WHERE status='pending' — два drain'а строку не возьмут),
 * доставка:
 *   telegram — TelegramAdapter.sendMessage(chatId из users.telegram_user_id,
 *     текст/inline из payload); нет линковки/токена -> failed (ошибка
 *     видна в строке, повтор бессмыслен); 429/5xx/сеть -> возврат в
 *     'pending' (backoff = интервал цикла dispatch, retry_after 429
 *     учитывается в adapter'е); 4xx -> failed;
 *   webchat  — строка И есть feed (GET /v1/notifications), доставка =
 *     отметка sent (WS-событие уже ушло в enqueue).
 * Каждая попытка оставляет след: status/sent_at/error строки +
 * agent_actions 'outbox_deliver' (аудит, принцип 4).
 *
 * Crash-устойчивость: 'sending' после падения процесса сбрасывается в
 * 'pending' при старте (resetStuckSending, вызов из startServer).
 */
import type { PoolClient } from "pg";
import { getPool } from "../../db/pool.js";
import type { AppConfig } from "../../config.js";
import { getUserById } from "../../db/users.js";
import { getActiveAgentByUserId } from "../../db/agents.js";
import { logAgentAction } from "../../db/audit.js";
import { WebChannel } from "./webChannel.js";
import { TelegramAdapter, TelegramError } from "../../telegram/bot.js";
import { createTelegramHandlers } from "../../telegram/handlers.js";
import { LLMAdapter } from "../../llm/adapter.js";
import { inlineForPayload, textForPayload } from "../../telegram/inline.js";
import { ImportService } from "../monitoring/import.js";
import { AssignmentService } from "../assignments.js";

export interface NotificationRow {
  id: number;
  user_id: string;
  reminder_id: string | null;
  channel: string;
  status: string;
  payload: Record<string, unknown>;
  error: string | null;
  sent_at: Date;
}

export interface EnqueueOpts {
  /** WS-событие, push-нутое клиентам сразу после вставки (undefined — без push). */
  event?: string;
  data?: Record<string, unknown>;
}

export interface DrainStats {
  sent: number;
  failed: number;
  retried: number;
}

/** 429/5xx/сеть (status 0) — повтори; прочий 4xx — перманентный сбой. */
export function isTransientDeliveryError(err: unknown): boolean {
  if (!(err instanceof TelegramError)) return true; // сетевые/иные — повтор
  if (err.status === 0) return true;
  return err.status === 408 || err.status === 429 || err.status >= 500;
}

export interface OutboxDeps {
  webChannel: WebChannel;
  telegram?: TelegramAdapter;
  log?: (msg: string) => void;
}

export class Outbox {
  constructor(private readonly deps: OutboxDeps) {}

  /**
   * Строка в очередь (status='pending'). client — транзакция вызывающего
   * (MonitorWorker: элементы + очередь подтверждения в одной транзакции).
   * reminderId — связь с reminders (F2-4, ON DELETE SET NULL).
   */
  async enqueue(
    client: PoolClient | undefined,
    userId: string,
    channel: "telegram" | "webchat",
    payload: Record<string, unknown>,
    reminderId?: string | null,
    opts: EnqueueOpts = {},
  ): Promise<NotificationRow> {
    const res = await (client ?? getPool()).query<NotificationRow>(
      `INSERT INTO notifications (user_id, reminder_id, channel, status, payload)
       VALUES ($1, $2, $3::reminder_channel, 'pending', $4::jsonb)
       RETURNING *`,
      [userId, reminderId ?? null, channel, JSON.stringify(payload)],
    );
    const row = res.rows[0]!;
    if (opts.event) {
      this.deps.webChannel.push(userId, opts.event, opts.data ?? {});
    } else if (channel === "webchat") {
      // webchat-доставка: WS-событие сразу (строка в таблице — фид,
      // событие — сигнал «перечитай»)
      this.deps.webChannel.push(userId, "notification", { notification_id: row.id, payload });
    }
    return row;
  }

  /**
   * Доставка всех pending-уведомлений пользователя (пакет <= 50).
   * Возврат в 'pending' (transient) — повтор на следующем цикле dispatch.
   */
  async drainForUser(userId: string): Promise<DrainStats> {
    const stats: DrainStats = { sent: 0, failed: 0, retried: 0 };
    const idsRes = await getPool().query<{ id: number }>(
      `SELECT id FROM notifications
       WHERE user_id = $1 AND status = 'pending'
       ORDER BY id LIMIT 50`,
      [userId],
    );
    if (idsRes.rows.length === 0) return stats;
    const ids = idsRes.rows.map((r) => r.id);
    // атомарный claim: второй drain строку не заберёт
    const claim = await getPool().query<NotificationRow>(
      `UPDATE notifications SET status = 'sending'
       WHERE user_id = $1 AND id = ANY($2::bigint[]) AND status = 'pending'
       RETURNING *`,
      [userId, ids],
    );
    let chatId: number | null | undefined; // lazy: только если есть telegram-строки
    for (const row of claim.rows) {
      let out: "sent" | "failed" | "retried";
      let errText: string | null = null;
      try {
        if (row.channel === "telegram") {
          chatId ??= (await getUserById(userId))?.telegram_user_id ?? null;
          // детерминированные сбои (нет токена/линковки) — permanent (400),
          // не retry-петля: доставка возможна только после линковки
          if (!this.deps.telegram) throw new TelegramError(400, "telegram adapter not configured (TELEGRAM_BOT_TOKEN missing)");
          if (chatId === null) throw new TelegramError(400, "telegram not linked (run scripts/link-telegram.ts or /start in the bot)");
          await this.deps.telegram.sendMessage(chatId, textForPayload(row.payload), inlineForPayload(row.payload));
        }
        out = "sent";
      } catch (err) {
        errText = err instanceof Error ? err.message : String(err);
        out = isTransientDeliveryError(err) ? "retried" : "failed";
      }
      await this.finish(userId, row, out, errText);
      stats[out]++;
    }
    return stats;
  }

  private async finish(userId: string, row: NotificationRow, out: "sent" | "failed" | "retried", errText: string | null): Promise<void> {
    // 'retried' — возврат в очередь (ошибка = последняя попытка, лог в audit)
    await getPool().query(
      `UPDATE notifications
       SET status = $3, error = $2,
           sent_at = CASE WHEN $3 IN ('sent','failed') THEN now() ELSE sent_at END
       WHERE id = $1`,
      [row.id, errText, out === "retried" ? "pending" : out],
    );
    try {
      const agent = await getActiveAgentByUserId(userId);
      if (agent) {
        await logAgentAction({
          agentId: agent.id,
          action: "outbox_deliver",
          // entity_id — uuid: у notification id bigserial -> только в payload
          entity: null,
          payload: {
            notification_id: row.id,
            channel: row.channel,
            result: out,
            error: errText,
          },
        });
      }
    } catch {
      /* audit не роняет доставку */
    }
    if (out !== "sent") this.deps.log?.(`[outbox] ${row.id} (${row.channel}): ${out}: ${errText}`);
  }

  /** Crash-восстановление: 'sending' (не завершённые попытки) -> 'pending'. */
  async resetStuckSending(): Promise<number> {
    const res = await getPool().query(
      "UPDATE notifications SET status = 'pending' WHERE status = 'sending'",
    );
    return res.rowCount ?? 0;
  }
}

/**
 * Сборка delivery-стека (единый инстанс на процесс: server.ts передаёт его
 * и в MonitorWorker, и в scheduler — F2-2/F2-3 используют одну очередь).
 */
export function createDeliveryStack(
  cfg: AppConfig,
  deps?: { log?: (msg: string) => void },
): { webChannel: WebChannel; outbox: Outbox; telegram: TelegramAdapter | null } {
  const webChannel = new WebChannel();
  const importService = new ImportService({ assignments: new AssignmentService() });
  // F3-1: LLM для парсинга /add (деградация на локальный парсер при сбое)
  const llm = new LLMAdapter({ cfg });
  const telegram: TelegramAdapter | null = cfg.telegramBotToken
    ? new TelegramAdapter({
        token: cfg.telegramBotToken,
        baseUrl: cfg.telegramBaseUrl,
        handlers: createTelegramHandlers({ importService, llm, log: deps?.log }),
        log: deps?.log,
      })
    : null;
  const outbox = new Outbox({ webChannel, telegram: telegram ?? undefined, log: deps?.log });
  return { webChannel, outbox, telegram };
}
