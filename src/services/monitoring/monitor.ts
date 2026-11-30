/**
 * src/services/monitoring/monitor.ts — MonitorWorker (F2-2, §3.3.3, ADR-004).
 *
 * Цикл обходов (tech spec §3.3.3):
 *   1. dueSources — is_enabled AND last_checked_at + check_interval <= now
 *      (sources_due_idx);
 *   2. для каждого: fetchSource (креденшелы AES-GCM, таймаут 30 c, 1 ретрай)
 *      -> Extractor (LLM) -> persistItems (UPSERT scraped_items, §2.3);
 *      сбой fetch/extract -> last_status='error*', agent_actions, источник
 *      остаётся due (повтор на следующем цикле), элементы НЕ создаются;
 *   3. новые (inserted): autoImportPolicy -> импорт в той же транзакции
 *      ИЛИ очередь подтверждения (notifications status='pending', Outbox —
 *      доставка F2-3; web-очередь — GET /v1/scraped);
 *   4. last_checked_at = now() ТОЛЬКО при успехе (last_status='ok');
 *   5. alertSilentSources: last_checked_at + N*check_interval < now
 *      (N = SILENT_SOURCE_INTERVALS, default 3) -> agent_actions
 *      'source_silent_alert' + notifications (выдача — F2-3/F2-5).
 *
 * Аудит (принцип 4): цикл идёт через WorkerRuntime.runAgentCycle
 * (agent_runs 'monitor'); ручная проверка POST /v1/sources/:id/check —
 * checkSourceOnce со своей строкой agent_runs (source_id задан).
 */
import type { PoolClient } from "pg";
import type { ActiveAgent } from "../../db/agents.js";
import { finishRun, startRun } from "../../db/agentRuns.js";
import { getPool, withTx } from "../../db/pool.js";
import {
  dueSources,
  getDecryptedCredentials,
  markChecked,
  markFailed,
  silentSources,
  type SourceRow,
} from "../../db/sources.js";
import { upsertItems } from "../../db/scrapedItems.js";
import { getNotificationSettings } from "../../db/notificationSettings.js";
import { logAgentAction } from "../../db/audit.js";
import type { CryptoService } from "../../core/crypto.js";
import { hashContent } from "./hash.js";
import { fetchSource, FetchSourceError } from "./fetcher.js";
import type { Extractor } from "./extractor.js";
import type { ExtractedItem } from "../../llm/prompts/extractor.js";
import { AUTO_IMPORT_KINDS, type ImportService } from "./import.js";
import type { CycleResult } from "../../workers/runtime.js";

export interface MonitorWorkerDeps {
  crypto: CryptoService;
  extractor: Extractor;
  importer: ImportService;
  /** Инжект в тестах (мок-HTTP-источник). */
  fetchImpl?: typeof fetch;
  /** N интервалов молчания (default 3, SILENT_SOURCE_INTERVALS). */
  silentSourceIntervals?: number;
  log?: (msg: string) => void;
}

/** Агент-контекст: достаточно id + user_id (ActiveAgent и AgentRow подходят). */
export type AgentRef = Pick<ActiveAgent, "id" | "user_id">;

/** Полное извлечённое значение в raw_payload (недели, оценки, подсказки). */
function itemToRawPayload(it: ExtractedItem): Record<string, unknown> {
  return {
    title: it.title,
    external_id: it.external_id ?? null,
    url: it.url,
    deadline: it.deadline,
    course_hint: it.course_hint,
    week_pattern: it.week_pattern,
    estimated_hours: it.estimated_hours,
    score: it.score,
    body: it.body,
  };
}

export class MonitorWorker {
  constructor(private readonly deps: MonitorWorkerDeps) {}

  /**
   * Тело monitor-цикла ОДНОГО агента (вызывается WorkerRuntime.runAgentCycle,
   * который открывает/закрывает agent_runs; строка 'running' уже открыта).
   * Все due-источники не удалось -> бросает (run status='error').
   */
  async runForAgent(agent: ActiveAgent, runId: number): Promise<CycleResult> {
    const sources = await dueSources(agent.user_id);
    if (sources.length === 0) {
      const silent = await this.alertSilentSources(agent, runId);
      return { itemsFound: 0, log: silent > 0 ? `silent sources: ${silent}` : "no due sources" };
    }
    let insertedTotal = 0;
    const parts: string[] = [];
    let okCount = 0;
    let failedCount = 0;
    for (const source of sources) {
      try {
        const res = await this.checkSource(agent, source, runId);
        okCount++;
        insertedTotal += res.inserted;
        parts.push(`${source.title}: ok (${res.inserted} new)`);
      } catch (err) {
        failedCount++;
        parts.push(`${source.title}: error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const silent = await this.alertSilentSources(agent, runId);
    if (silent > 0) parts.push(`silent sources: ${silent}`);
    if (failedCount > 0) {
      this.deps.log?.(`[monitor] agent ${agent.id}: ${failedCount}/${sources.length} source(s) failed: ${parts.join("; ")}`);
    }
    if (okCount === 0) {
      throw new Error(`all ${sources.length} due source(s) failed: ${parts.join("; ")}`);
    }
    return { itemsFound: insertedTotal, log: parts.join("; ") };
  }

  /**
   * Ручной обход одного источника (POST /v1/sources/:id/check): полный
   * аудит (строка agent_runs с source_id). run status='error' — сбой
   * fetch/extract (элементы не создаются).
   */
  async checkSourceOnce(
    agent: AgentRef,
    source: SourceRow,
  ): Promise<{ runId: number; status: "ok" | "error"; itemsFound: number; log: string | null }> {
    const client = await getPool().connect();
    try {
      const runId = await startRun(client, agent.id, "monitor", source.id);
      try {
        const res = await this.checkSource(agent, source, runId);
        const log = `${source.title}: ok (${res.inserted} new)`;
        await finishRun(client, runId, "ok", res.inserted, log);
        return { runId, status: "ok", itemsFound: res.inserted, log };
      } catch (err) {
        const msg = (err instanceof Error ? err.stack ?? err.message : String(err)).slice(0, 4000);
        await finishRun(client, runId, "error", 0, msg);
        return { runId, status: "error", itemsFound: 0, log: msg };
      }
    } finally {
      client.release();
    }
  }

  /**
   * Обход одного источника: fetch -> extract -> persist (+ автоимпорт/
   * очередь) -> markChecked. Сбой: last_status помечен, ошибка пробрасывается.
   */
  private async checkSource(agent: AgentRef, source: SourceRow, runId: number): Promise<{ inserted: number }> {
    if (!source.url) {
      await markFailed(getPool(), source.id, "error: source has no url");
      throw new FetchSourceError(`source '${source.title}' has no url`);
    }
    // 1. fetch (креденшелы — только в заголовки, принцип 7)
    let rawText: string;
    try {
      const creds = await getDecryptedCredentials(source.id, this.deps.crypto);
      const fetched = await fetchSource(source.url, source.parser_config, creds, { fetchImpl: this.deps.fetchImpl });
      rawText = fetched.text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await markFailed(getPool(), source.id, `error: ${msg.slice(0, 500)}`);
      await logAgentAction({
        agentId: agent.id,
        runId,
        action: "source_fetch_failed",
        entity: { type: "source", id: source.id },
        payload: { error: msg.slice(0, 500) },
      });
      throw new FetchSourceError(msg);
    }
    // 2. extract (сбой: 'extract_error', элементы не создаются — принцип 6)
    let items: ExtractedItem[];
    try {
      items = await this.deps.extractor.extract(agent.id, runId, source, rawText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await markFailed(getPool(), source.id, `extract_error: ${msg.slice(0, 500)}`);
      throw err;
    }
    // 3. persist + автоимпорт/очередь + markChecked (одна транзакция)
    const externalIds = items.map((it) => it.external_id ?? hashContent((it.body ?? it.title).trim()));
    const insertedCount = await withTx(async (client) => {
      const persisted = await upsertItems(
        client,
        agent.user_id,
        source.id,
        items.map((it, i) => ({
          external_id: externalIds[i]!,
          item_kind: it.item_kind,
          title: it.title,
          url: it.url,
          deadline: it.deadline ? new Date(it.deadline) : null,
          raw_payload: itemToRawPayload(it),
          extraction_confidence: it.confidence,
        })),
      );
      const byExternal = new Map(persisted.map((p) => [p.external_id, p]));
      let inserted = 0;
      for (let i = 0; i < items.length; i++) {
        const p = byExternal.get(externalIds[i]!);
        if (!p || !p.inserted) continue;
        inserted++;
        await this.enqueueOrAutoImport(client, agent, source, items[i]!, externalIds[i]!, p.id);
      }
      await markChecked(client, source.id, "ok");
      return inserted;
    });
    return { inserted: insertedCount };
  }

  /**
   * Новый элемент: автоимпорт (policy) либо очередь подтверждения
   * (notifications 'pending' — Outbox F2-3 + web /v1/scraped).
   * schedule_event — ВСЕГДА очередь (подтверждение обязательно, §3.1);
   * announcement — очередь (в лента источника, решение фиксируется).
   * Сбой автоимпорта (нет курса/задания и т.п.) -> очередь + аудит
   * 'auto_import_fallback' (элемент не теряется).
   */
  private async enqueueOrAutoImport(
    client: PoolClient,
    agent: AgentRef,
    source: SourceRow,
    item: ExtractedItem,
    externalId: string,
    itemId: string,
  ): Promise<void> {
    if (AUTO_IMPORT_KINDS.has(item.item_kind)) {
      const allowed = await this.deps.importer.autoImportPolicy(agent.id, item.confidence);
      if (allowed) {
        try {
          await this.deps.importer.confirm(agent.user_id, itemId, "import", agent.id, null, client);
          await logAgentAction({
            agentId: agent.id,
            runId: null,
            action: "auto_import",
            entity: { type: "scraped_item", id: itemId },
            payload: { external_id: externalId, item_kind: item.item_kind, confidence: item.confidence },
          });
          return;
        } catch (err) {
          this.deps.log?.(`[monitor] auto-import failed for item ${itemId}: ${err instanceof Error ? err.message : String(err)}`);
          await logAgentAction({
            agentId: agent.id,
            runId: null,
            action: "auto_import_fallback",
            entity: { type: "scraped_item", id: itemId },
            payload: { external_id: externalId, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    }
    await this.enqueueConfirmation(client, agent, source, item, itemId, externalId);
  }

  /** Очередь подтверждения: строка notifications (Outbox, F2-3 доставит). */
  private async enqueueConfirmation(
    client: PoolClient,
    agent: AgentRef,
    source: SourceRow,
    item: ExtractedItem,
    itemId: string,
    externalId: string,
  ): Promise<void> {
    const channel = (await getNotificationSettings(agent.user_id))?.default_channels[0] ?? "telegram";
    await client.query(
      `INSERT INTO notifications (user_id, channel, status, payload)
       VALUES ($1, $2::reminder_channel, 'pending', $3::jsonb)`,
      [
        agent.user_id,
        channel,
        JSON.stringify({
          type: "scraped_item",
          item_id: itemId,
          external_id: externalId,
          title: item.title,
          item_kind: item.item_kind,
          confidence: item.confidence,
          source_id: source.id,
          source_title: source.title,
        }),
      ],
    );
  }

  /**
   * Молчащие источники (§3.3.3 alertSilentSources): последний УСПЕШНЫЙ
   * обход старше N*check_interval (last_checked_at обновляем только на
   * успех — условие тождественно «нет ok-обхода за период»). Алерт:
   * agent_actions + notifications (выдача — F2-3/F2-5).
   */
  private async alertSilentSources(agent: ActiveAgent, runId: number): Promise<number> {
    const n = this.deps.silentSourceIntervals ?? 3;
    const silent = await silentSources(agent.user_id, n);
    for (const s of silent) {
      await logAgentAction({
        agentId: agent.id,
        runId,
        action: "source_silent_alert",
        entity: { type: "source", id: s.id },
        payload: {
          title: s.title,
          silent_intervals: n,
          last_checked_at: s.last_checked_at ? s.last_checked_at.toISOString() : null,
          last_status: s.last_status,
        },
      });
      const channel = (await getNotificationSettings(agent.user_id))?.default_channels[0] ?? "telegram";
      await getPool().query(
        `INSERT INTO notifications (user_id, channel, status, payload)
         VALUES ($1, $2::reminder_channel, 'pending', $3::jsonb)`,
        [
          agent.user_id,
          channel,
          JSON.stringify({
            type: "source_silent",
            source_id: s.id,
            title: s.title,
            last_checked_at: s.last_checked_at ? s.last_checked_at.toISOString() : null,
          }),
        ],
      );
    }
    return silent.length;
  }
}
