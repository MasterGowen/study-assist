/**
 * web/src/pages/materials.ts — F3-2 (5): материалы.
 * Список (фильтры kind/q), upload (multipart -> local:// том, ADR-013),
 * download, удаление.
 */
import { del, get, getFile, postForm } from "../api.js";
import { esc, relTime, toast } from "../util.js";
import type { Me } from "../main.js";

interface Material {
  id: string;
  title: string;
  kind: string;
  url: string | null;
  storage_path: string | null;
  text_content: string | null;
  tags: string[];
  created_at: string;
}

const KINDS = ["note", "pdf", "link", "video", "slide"];

export async function renderMaterials(view: HTMLElement, _me: Me): Promise<void> {
  view.innerHTML = `
    <h1>Материалы</h1>
    <div class="row" style="margin-bottom:12px">
      <select id="m-kind"><option value="">все типы</option>${KINDS.map((k) => `<option value="${k}">${k}</option>`).join("")}</select>
      <input id="m-q" placeholder="поиск по названию/тексту/тегам" style="flex:1; min-width:180px">
      <button id="m-apply">Найти</button>
    </div>
    <div class="card">
      <h2 style="margin-top:0">Загрузить</h2>
      <div class="row">
        <div><label>Название</label><input id="u-title" placeholder="Например: конспект лекции 7"></div>
        <div><label>Тип</label><select id="u-kind"><option value="pdf">pdf</option><option value="note">note</option><option value="slide">slide</option><option value="video">video</option><option value="link">link</option></select></div>
        <div><label>Файл</label><input id="u-file" type="file"></div>
        <div><label>URL (для link)</label><input id="u-url" placeholder="https://..."></div>
        <div><label>Теги (через запятую)</label><input id="u-tags" placeholder="матан, экзамен"></div>
      </div>
      <label>Текст (для note, без файла)</label>
      <textarea id="u-text" rows="2" style="width:100%"></textarea>
      <div class="row" style="margin-top:10px"><button class="primary" id="u-save">Загрузить</button></div>
      <p class="muted">link требует URL; note — текст или файл; pdf/slide/video — файл.</p>
    </div>
    <div id="m-list"></div>
  `;

  async function load(): Promise<void> {
    const qs = new URLSearchParams();
    const kind = (view.querySelector("#m-kind") as HTMLSelectElement).value;
    if (kind) qs.set("kind", kind);
    const q = (view.querySelector("#m-q") as HTMLInputElement).value.trim();
    if (q) qs.set("q", q);
    const items = await get<Material[]>(`/v1/materials?${qs.toString()}`);
    const box = view.querySelector("#m-list")!;
    if (items.length === 0) {
      box.innerHTML = '<p class="muted">Материалов нет</p>';
      return;
    }
    box.innerHTML = `<table>
      <tr><th>Название</th><th>Тип</th><th>Теги</th><th>Создан</th><th></th></tr>
      ${items
        .map((m) => `<tr data-id="${m.id}" data-hasfile="${m.storage_path ? "1" : "0"}">
        <td>${esc(m.title)}${m.url ? `<div class="muted"><a href="${esc(m.url)}" target="_blank" rel="noopener">ссылка</a></div>` : m.text_content ? `<div class="muted">${esc(String(m.text_content).slice(0, 80))}…</div>` : ""}</td>
        <td>${esc(m.kind)}</td>
        <td>${m.tags.map((t) => `<span class="tag muted">${esc(t)}</span>`).join(" ")}</td>
        <td class="muted">${esc(relTime(m.created_at))}</td>
        <td class="m-actions"></td>
      </tr>`)
        .join("")}
    </table>`;
    box.querySelectorAll<HTMLTableRowElement>("tr[data-id]").forEach((tr) => {
      const id = tr.dataset.id!;
      const actions = tr.querySelector(".m-actions")!;
      if (tr.dataset.hasfile === "1") {
        const dl = document.createElement("button");
        dl.textContent = "скачать";
        dl.style.marginRight = "4px";
        dl.addEventListener("click", async () => {
          try {
            const buf = await getFile(`/v1/materials/${id}/file`);
            const m = items.find((x) => x.id === id)!;
            const url = URL.createObjectURL(new Blob([buf]));
            const a = document.createElement("a");
            a.href = url;
            a.download = m.title || "material";
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        });
        actions.append(dl);
      }
      const rm = document.createElement("button");
      rm.textContent = "удалить";
      rm.className = "danger";
      rm.addEventListener("click", async () => {
        if (!confirm("Удалить материал?")) return;
        try {
          await del(`/v1/materials/${id}`);
          toast("Удалено");
          await load();
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
      actions.append(rm);
    });
  }

  view.querySelector("#m-apply")!.addEventListener("click", () => void load().catch((e) => toast(String(e), true)));

  view.querySelector("#u-save")!.addEventListener("click", async () => {
    const title = (view.querySelector("#u-title") as HTMLInputElement).value.trim();
    if (!title) {
      toast("Введите название", true);
      return;
    }
    const fileEl = view.querySelector("#u-file") as HTMLInputElement;
    const file = fileEl.files?.[0] ?? null;
    const fd = new FormData();
    fd.append("title", title);
    const kind = (view.querySelector("#u-kind") as HTMLSelectElement).value;
    fd.append("kind", kind);
    const tags = (view.querySelector("#u-tags") as HTMLInputElement).value.trim();
    if (tags) fd.append("tags", tags);
    const url = (view.querySelector("#u-url") as HTMLInputElement).value.trim();
    if (url) fd.append("url", url);
    const text = (view.querySelector("#u-text") as HTMLTextAreaElement).value.trim();
    if (text) fd.append("text_content", text);
    if (file) fd.append("file", file, file.name);
    try {
      await postForm("/v1/materials", fd);
      toast("Материал загружен");
      fileEl.value = "";
      (view.querySelector("#u-title") as HTMLInputElement).value = "";
      await load();
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  });

  await load();
}
