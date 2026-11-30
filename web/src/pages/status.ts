/**
 * web/src/pages/status.ts — F3-2 (7): статус агента.
 * GET /v1/status (runs 7д, sources, digests, LLM-расход 24ч/7д, pending)
 * + live-обновления по /v1/ws (main.ts ре-рендерит страницу по событиям).
 */
import { get } from "../api.js";
import { esc, relTime } from "../util.js";
import type { Me } from "../main.js";

interface LlmWindow {
  calls: number;
  tokens: number;
  spend_usd: number | null;
}
interface Status {
  generated_at: string;
  agent: { id: string; user_id: string; timezone: string; features: Record<string, boolean> } | null;
  runs: {
    window_days: number;
    by_kind: Array<{ run_kind: string; total: number; ok: number; error: number; last_started_at: string | null; last_status: string | null; last_log: string | null }>;
  };
  sources: Array<{ id: string; title: string; is_enabled: boolean; check_interval: string; last_checked_at: string | null; last_status: string | null; silent: boolean }>;
  digests: { window_days: number; total: number; sent: number; failed: number; pending: number; last_digest_date: string | null; last_status: string | null };
  llm: { last_24h: LlmWindow; last_7d: LlmWindow };
  pending: { scraped_new: number; notifications: number };
}

export async function renderStatus(view: HTMLElement, _me: Me): Promise<void> {
  view.innerHTML = `
    <h1>Статус агента</h1>
    <p class="muted">Обновляется по событиям /v1/ws и автоматически (60 с). Последний запрос: <span id="st-time">—</span></p>
    <div id="st-body"><p class="muted">Загрузка…</p></div>
  `;

  async function load(): Promise<void> {
    const s = await get<Status>("/v1/status");
    const t = view.querySelector("#st-time")!;
    t.textContent = relTime(new Date().toISOString());
    const body = view.querySelector("#st-body")!;
    const feat = s.agent?.features ?? {};
    body.innerHTML = `
      <div class="card">
        <h2 style="margin-top:0">Агент</h2>
        ${
          s.agent
            ? `<p>Таймзона: <strong>${esc(s.agent.timezone)}</strong> · функции: ${
                Object.entries(feat)
                  .map(([k, v]) => `<span class="tag ${v ? "ok" : "muted"}">${esc(k)} ${v ? "вкл" : "выкл"}</span>`)
                  .join(" ")
              }</p>`
            : '<p class="muted">активного агента нет</p>'
        }
      </div>
      <div class="card">
        <h2 style="margin-top:0">Запуски циклов (за ${s.runs.window_days} дн)</h2>
        <table>
          <tr><th>Цикл</th><th>Всего</th><th>OK</th><th>Ошибки</th><th>Последний запуск</th><th>Статус</th></tr>
          ${s.runs.by_kind
            .map(
              (r) => `<tr>
              <td>${esc(r.run_kind)}</td>
              <td>${r.total}</td>
              <td>${r.ok}</td>
              <td>${r.error}</td>
              <td class="muted">${esc(relTime(r.last_started_at))}</td>
              <td>${
                r.last_status === "ok"
                  ? '<span class="tag ok">ok</span>'
                  : r.last_status === "error"
                    ? `<span class="tag err">error</span> ${r.last_log ? `<div class="muted">${esc(r.last_log.slice(0, 120))}</div>` : ""}`
                    : r.last_status
                      ? `<span class="tag muted">${esc(r.last_status)}</span>`
                      : "—"
              }</td>
            </tr>`,
            )
            .join("")}
        </table>
      </div>
      <div class="card">
        <h2 style="margin-top:0">Источники</h2>
        ${
          s.sources.length === 0
            ? '<p class="muted">нет источников</p>'
            : `<table>
            <tr><th>Название</th><th>Интервал</th><th>Проверен</th><th>Статус</th></tr>
            ${s.sources
              .map(
                (src) => `<tr>
                <td>${esc(src.title)}${src.silent ? ' <span class="tag warn">молчит</span>' : ""}</td>
                <td class="muted">${esc(src.check_interval)}</td>
                <td class="muted">${esc(relTime(src.last_checked_at))}</td>
                <td>${
                  src.is_enabled
                    ? src.last_status === "ok"
                      ? '<span class="tag ok">ok</span>'
                      : src.last_status === "error"
                        ? '<span class="tag err">error</span>'
                        : '<span class="tag muted">ждёт</span>'
                    : '<span class="tag muted">выкл</span>'
                }</td>
              </tr>`
              )
              .join("")}
          </table>`
        }
      </div>
      <div class="card">
        <h2 style="margin-top:0">Дайджесты (за ${s.digests.window_days} дн)</h2>
        <p>Всего: ${s.digests.total} · отправлено: ${s.digests.sent} · сбоев: ${s.digests.failed} · в очереди: ${s.digests.pending}</p>
        <p class="muted">Последний: ${s.digests.last_digest_date ?? "—"} ${s.digests.last_status ? `(${esc(s.digests.last_status)})` : ""}</p>
      </div>
      <div class="card">
        <h2 style="margin-top:0">Расход LLM</h2>
        <table>
          <tr><th>Окно</th><th>Вызовы</th><th>Токены</th></tr>
          <tr><td>24 ч</td><td>${s.llm.last_24h.calls}</td><td>${s.llm.last_24h.tokens}</td></tr>
          <tr><td>7 дн</td><td>${s.llm.last_7d.calls}</td><td>${s.llm.last_7d.tokens}</td></tr>
        </table>
      </div>
      <div class="card">
        <h2 style="margin-top:0">Ожидает</h2>
        <p>Подтверждения импорта: <strong>${s.pending.scraped_new}</strong> · уведомления: <strong>${s.pending.notifications}</strong></p>
      </div>
    `;
  }

  // авто-обновление (WS-события дополнительно триггерят ре-рендер в main.ts)
  const timer = setInterval(() => {
    void load().catch(() => {});
  }, 60_000);
  const onUnload = () => clearInterval(timer);
  window.addEventListener("hashchange", onUnload, { once: true });

  await load();
}
