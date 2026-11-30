/**
 * web/src/pages/sources.ts — F3-2 (4): источники.
 * Список/состояние, «проверить» (ручной обход), креденшелы (только запись),
 * добавление/удаление; очередь подтверждений (GET /v1/scraped + decision).
 */
import { ApiClientError, del, get, patch, post } from "../api.js";
import { esc, fmtDue, relTime, toast } from "../util.js";
import type { Me } from "../main.js";

interface Source {
  id: string;
  kind: string;
  title: string;
  url: string | null;
  is_enabled: boolean;
  check_interval: string;
  last_checked_at: string | null;
  last_status: string | null;
  course_id: string | null;
}
interface ScrapedItem {
  id: string;
  item_kind: string;
  title: string;
  deadline: string | null;
  extraction_confidence: string | null;
  first_seen_at: string;
  import_status: string;
}

const KINDS = ["lms", "email", "telegram", "site", "rss", "api", "manual"];
const ITEM_KIND_LABEL: Record<string, string> = {
  assignment: "задание",
  deadline: "дедлайн",
  schedule_event: "событие расписания",
  grade: "оценка",
  announcement: "объявление",
};

export async function renderSources(view: HTMLElement, _me: Me): Promise<void> {
  view.innerHTML = `
    <h1>Источники</h1>
    <div id="src-list"></div>
    <h2>Новый источник</h2>
    <div class="card">
      <div class="row">
        <div><label>Тип</label><select id="ns-kind">${KINDS.map((k) => `<option value="${k}">${k}</option>`).join("")}</select></div>
        <div style="flex:1; min-width:180px"><label>Название</label><input id="ns-title" placeholder="Например: ИЛС"></div>
        <div style="flex:1; min-width:180px"><label>URL</label><input id="ns-url" placeholder="https://..."></div>
      </div>
      <div class="row" style="margin-top:10px">
        <div><label>Интервал (часы)</label><input id="ns-interval" type="number" min="1" value="6" style="width:90px"></div>
        <button class="primary" id="ns-save" style="align-self:flex-end">Добавить</button>
      </div>
    </div>
    <h2>Очередь подтверждений</h2>
    <div id="scraped" class="card"></div>
  `;

  async function loadSources(): Promise<void> {
    const sources = await get<Source[]>("/v1/sources");
    const box = view.querySelector("#src-list")!;
    if (sources.length === 0) {
      box.innerHTML = '<p class="muted">Источников нет — добавьте ниже</p>';
      return;
    }
    box.innerHTML = `<table>
      <tr><th>Название</th><th>Тип</th><th>Статус</th><th>Проверен</th><th>Интервал</th><th></th></tr>
      ${sources
        .map((s) => {
          const status = s.last_status === "ok" ? '<span class="tag ok">ok</span>' : s.last_status === "error" ? '<span class="tag err">error</span>' : s.is_enabled ? '<span class="tag muted">—</span>' : '<span class="tag muted">выкл</span>';
          return `<tr data-id="${s.id}">
        <td>${esc(s.title)}${s.url ? `<div class="muted">${esc(s.url)}</div>` : ""}</td>
        <td>${esc(s.kind)}</td>
        <td>${status}</td>
        <td class="muted">${esc(relTime(s.last_checked_at))}</td>
        <td class="muted">${esc(s.check_interval)}</td>
        <td class="src-actions"></td>
      </tr>`;
        })
        .join("")}
    </table>`;
    box.querySelectorAll<HTMLTableRowElement>("tr[data-id]").forEach((tr) => {
      const id = tr.dataset.id!;
      const actions = tr.querySelector(".src-actions")!;
      const mk = (label: string, fn: () => void, cls = "") => {
        const b = document.createElement("button");
        b.textContent = label;
        b.className = cls;
        b.style.marginRight = "4px";
        b.addEventListener("click", fn);
        actions.append(b);
      };
      mk("проверить", async () => {
        try {
          await post(`/v1/sources/${id}/check`);
          toast("Обход запущен");
        } catch (err) {
          // 502 = обход выполнен, но источник недоступен (контракт F2-2);
          // 4xx — запрос отклонён (нет агента/функции) — это уже ошибка.
          if (err instanceof ApiClientError && err.status === 502) {
            toast("Обход запущен: источник недоступен");
          } else {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        }
        await loadAll();
      });
      mk("кр.", async () => {
        const login = prompt("Логин (пусто — оставить):");
        if (login === null) return;
        const secret = prompt("Пароль/API-ключ (пусто — оставить):");
        if (secret === null) return;
        try {
          await post(`/v1/sources/${id}/credentials`, {
            ...(login ? { login } : {}),
            ...(secret ? { secret } : {}),
          });
          toast("Креденшелы сохранены");
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
      mk(
        "удалить",
        async () => {
          if (!confirm("Удалить источник?")) return;
          try {
            await del(`/v1/sources/${id}`);
            toast("Источники обновлены");
            await loadAll();
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        },
        "danger",
      );
    });
  }

  async function loadScraped(): Promise<void> {
    const box = view.querySelector("#scraped")!;
    const items = await get<ScrapedItem[]>("/v1/scraped?status=new");
    if (items.length === 0) {
      box.innerHTML = '<p class="muted">Нет элементов, ожидающих подтверждения</p>';
      return;
    }
    box.innerHTML = items
      .map(
        (i) => `
      <div class="row" style="padding:8px 0; border-bottom:1px solid var(--border)">
        <div style="flex:1">
          <span class="tag">${ITEM_KIND_LABEL[i.item_kind] ?? i.item_kind}</span>
          <strong>${esc(i.title)}</strong>
          ${i.deadline ? `<span class="muted"> · до ${esc(fmtDue(i.deadline))}</span>` : ""}
          ${i.extraction_confidence ? `<span class="muted"> · conf ${esc(i.extraction_confidence)}</span>` : ""}
        </div>
        <button class="sc-import primary" data-id="${i.id}">добавить</button>
        <button class="sc-ignore" data-id="${i.id}">пропустить</button>
      </div>`,
      )
      .join("");
    box.querySelectorAll<HTMLElement>(".sc-import").forEach((btn) =>
      void btn.addEventListener("click", () => decide(btn.dataset.id!, "import", "Импортировано")),
    );
    box.querySelectorAll<HTMLElement>(".sc-ignore").forEach((btn) =>
      void btn.addEventListener("click", () => decide(btn.dataset.id!, "ignore", "Пропущено")),
    );
  }

  async function decide(id: string, decision: "import" | "ignore", okMsg: string): Promise<void> {
    try {
      await post(`/v1/scraped/${id}`, { decision });
      toast(okMsg);
      await loadScraped();
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  }

  async function loadAll(): Promise<void> {
    await Promise.allSettled([loadSources(), loadScraped()]);
  }

  view.querySelector("#ns-save")!.addEventListener("click", async () => {
    const title = (view.querySelector("#ns-title") as HTMLInputElement).value.trim();
    if (!title) {
      toast("Введите название", true);
      return;
    }
    const url = (view.querySelector("#ns-url") as HTMLInputElement).value.trim();
    try {
      await post("/v1/sources", {
        kind: (view.querySelector("#ns-kind") as HTMLSelectElement).value,
        title,
        ...(url ? { url } : {}),
        check_interval: Number((view.querySelector("#ns-interval") as HTMLInputElement).value) || 6,
      });
      toast("Источник добавлен");
      await loadSources();
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  });

  await loadAll();
}
