/**
 * src/core/featureService.ts — чтение включённости и настроек функций агента (F0-3).
 *
 * ADR-006: перед каждым циклом воркера — проверка enabled (принцип 5 tech spec);
 * выключенная функция не расходует LLM-бюджет и не шумит.
 *
 * Кэш — на время запроса (критерий F0-3): инстанс создаётся на HTTP-запрос
 * (или на цикл), внутри повторяющиеся вызовы обслуживаются из памяти —
 * один запрос к БД на agent на весь срок жизни инстанса. Инстансы короткие,
 * инвалидация не нужна.
 */
import { featureDefaultsMap, listAgentFeatures } from "../db/features.js";

export interface FeatureView {
  key: string;
  enabled: boolean;
  settings: Record<string, unknown>;
}

export class FeatureService {
  private cache: Map<string, FeatureView[]> | null = null;

  /** Все функции агента (catalog + включённость + settings). Фолбэк enabled = is_default каталога. */
  async all(agentId: string): Promise<FeatureView[]> {
    if (!this.cache || !this.cache.has(agentId)) {
      this.cache = this.cache ?? new Map();
      const [rows, defaults] = await Promise.all([listAgentFeatures(agentId), featureDefaultsMap()]);
      const byKey = new Map(rows.map((r) => [r.feature_key, r]));
      const views: FeatureView[] = [...defaults.keys()].map((key) => {
        const row = byKey.get(key);
        return {
          key,
          enabled: row ? row.enabled : (defaults.get(key) ?? true),
          settings: row ? row.settings : {},
        };
      });
      // Строки agent_features вне каталога — не ожидается (FK), но не теряем их в отчёте
      for (const row of rows) {
        if (!defaults.has(row.feature_key)) views.push({ key: row.feature_key, enabled: row.enabled, settings: row.settings });
      }
      this.cache.set(agentId, views);
    }
    return this.cache.get(agentId) ?? [];
  }

  async isEnabled(agentId: string, key: string): Promise<boolean> {
    const views = await this.all(agentId);
    return views.find((v) => v.key === key)?.enabled ?? false;
  }

  async settings(agentId: string, key: string): Promise<Record<string, unknown>> {
    const views = await this.all(agentId);
    return views.find((v) => v.key === key)?.settings ?? {};
  }
}
