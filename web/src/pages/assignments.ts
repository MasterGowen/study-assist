/**
 * web/src/pages/assignments.ts — F3-2 (2): задания.
 * Список с overdue-флагом и фильтрами; карточка: статус-переходы
 * (status-машина §3.1), подзадачи, история (progress); ручное создание.
 */
import { del, get, patch, post } from "../api.js";
import { esc, fmtDue, relTime, toast } from "../util.js";
import type { Me } from "../main.js";

interface Assignment {
  id: string;
  title: string;
  description: string | null;
  type: string;
  course_id: string | null;
  course_name?: string | null;
  due_at: string | null;
  priority: number;
  status: string;
  overdue: boolean;
  subtask_count: number;
  done_subtasks: number;
  created_at: string;
}
interface Subtask {
  id: string;
  title: string;
  due_at: string | null;
  is_done: boolean;
}
interface Progress {
  id: number;
  changed_at: string;
  from_status: string | null;
  to_status: string;
  note: string | null;
  actor: string;
}
interface Course {
  id: string;
  name: string;
}

const STATUSES = ["todo", "in_progress", "submitted", "done", "graded", "canceled"] as const;
const STATUS_LABEL: Record<string, string> = {
  todo: "к выполнению",
  in_progress: "в работе",
  submitted: "сдано",
  done: "готово",
  graded: "оценено",
  canceled: "отменено",
};
const STATUS_TAG: Record<string, string> = {
  todo: "muted",
  in_progress: "",
  submitted: "ok",
  done: "ok",
  graded: "ok",
  canceled: "muted",
};
// допустимые переходы (зеркало бэкенда; бэкенд — источник истины, 409 — conflict)
const TRANSITIONS: Record<string, string[]> = {
  todo: ["in_progress", "submitted", "done", "canceled"],
  in_progress: ["submitted", "done", "canceled"],
  submitted: ["done", "canceled"],
};

let filter: { status?: string; course_id?: string; q?: string } = {};
let lastList: Assignment[] = [];

export async function renderAssignments(view: HTMLElement, _me: Me): Promise<void> {
  view.innerHTML = `
    <h1>Задания</h1>
    <div class="row" style="margin-bottom:12px">
      <select id="f-status">
        <option value="">все статусы</option>
        ${STATUSES.map((s) => `<option value="${s}">${STATUS_LABEL[s]}</option>`).join("")}
      </select>
      <select id="f-course"><option value="">все курсы</option></select>
      <input id="f-q" placeholder="поиск" style="flex:1; min-width:140px">
      <button id="f-apply">Применить</button>
      <button class="primary" id="a-new">+ Задание</button>
    </div>
    <div id="a-list"></div>
    <div id="a-detail"></div>
  `;
  const courses = await get<Course[]>("/v1/courses");
  const fCourse = view.querySelector("#f-course") as HTMLSelectElement;
  for (const c of courses) fCourse.insertAdjacentHTML("beforeend", `<option value="${c.id}">${esc(c.name)}</option>`);

  async function apply(): Promise<void> {
    filter = {
      status: (view.querySelector("#f-status") as HTMLSelectElement).value || undefined,
      course_id: fCourse.value || undefined,
      q: ((view.querySelector("#f-q") as HTMLInputElement).value.trim() || undefined),
    };
    const qs = new URLSearchParams();
    if (filter.status) qs.set("status", filter.status);
    if (filter.course_id) qs.set("course_id", filter.course_id);
    const list = await get<Assignment[]>(`/v1/assignments?${qs.toString()}`);
    lastList = filter.q ? list.filter((a) => a.title.toLowerCase().includes(filter.q!.toLowerCase())) : list;
    const box = view.querySelector("#a-list")!;
    if (lastList.length === 0) {
      box.innerHTML = '<p class="muted">Заданий нет</p>';
      return;
    }
    box.innerHTML = lastList
      .map((a) => {
        const cn = a.course_id ? courses.find((c) => c.id === a.course_id)?.name : undefined;
        return `
      <div class="card assign" data-id="${a.id}">
        <div class="body">
          <div class="row" style="gap:8px">
            <strong>${a.overdue ? '<span class="tag err">просрочено</span> ' : ""}${esc(a.title)}</strong>
            <span class="tag ${STATUS_TAG[a.status] ?? ""}">${STATUS_LABEL[a.status] ?? a.status}</span>
            ${a.subtask_count > 0 ? `<span class="tag muted">${a.done_subtasks}/${a.subtask_count} подзад.</span>` : ""}
          </div>
          <div class="muted">${cn ? esc(cn) + " · " : ""}до: ${esc(fmtDue(a.due_at))} · приоритет ${a.priority}</div>
        </div>
        <button class="a-card">открыть</button>
      </div>`;
      })
      .join("");
    box.querySelectorAll<HTMLElement>(".a-card").forEach((btn) => {
      btn.addEventListener("click", () => void openCard((btn.closest(".card") as HTMLElement).dataset.id!));
    });
  }

  view.querySelector("#f-apply")!.addEventListener("click", () => void apply().catch((e) => toast(String(e), true)));
  (view.querySelector("#f-q") as HTMLInputElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter") void apply().catch((er) => toast(String(er), true));
  });

  view.querySelector("#a-new")!.addEventListener("click", () => void showCreateForm());

  async function showCreateForm(): Promise<void> {
    const detail = view.querySelector("#a-detail")!;
    detail.innerHTML = `
      <div class="card" style="border-color:var(--accent)">
        <h2 style="margin-top:0">Новое задание</h2>
        <label>Название</label>
        <input id="na-title" style="width:100%" placeholder="Например: лаба по физике">
        <div class="row">
          <div><label>Тип</label><select id="na-type"><option value="homework">домашка</option><option value="report">отчёт</option><option value="exam">экзамен</option><option value="other">другое</option></select></div>
          <div><label>Курс</label><select id="na-course"><option value="">—</option>${courses.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}</select></div>
          <div><label>Дедлайн (дата)</label><input id="na-due" type="date"></div>
          <div><label>Приоритет 1–5</label><input id="na-prio" type="number" min="1" max="5" value="3" style="width:70px"></div>
        </div>
        <label>Описание</label>
        <textarea id="na-desc" style="width:100%" rows="2"></textarea>
        <div class="row" style="margin-top:12px">
          <button class="primary" id="na-save">Создать</button>
          <button id="na-cancel">Отмена</button>
        </div>
      </div>`;
    detail.querySelector("#na-cancel")!.addEventListener("click", () => (detail.innerHTML = ""));
    detail.querySelector("#na-save")!.addEventListener("click", async () => {
      const title = (detail.querySelector("#na-title") as HTMLInputElement).value.trim();
      if (!title) {
        toast("Введите название", true);
        return;
      }
      const due = (detail.querySelector("#na-due") as HTMLInputElement).value;
      try {
        await post("/v1/assignments", {
          title,
          type: (detail.querySelector("#na-type") as HTMLSelectElement).value,
          course_id: (detail.querySelector("#na-course") as HTMLSelectElement).value || null,
          due_at: due ? `${due}T23:59:00Z` : null,
          priority: Number((detail.querySelector("#na-prio") as HTMLInputElement).value) || 3,
          description: (detail.querySelector("#na-desc") as HTMLTextAreaElement).value.trim() || null,
        });
        toast("Задание создано");
        detail.innerHTML = "";
        await apply();
      } catch (err) {
        toast(String(err instanceof Error ? err.message : err), true);
      }
    });
  }

  async function openCard(id: string): Promise<void> {
    const detail = view.querySelector("#a-detail")!;
    detail.innerHTML = '<p class="muted">Загрузка…</p>';
    const a = await get<Assignment & { subtasks: Subtask[]; progress: Progress[] }>(`/v1/assignments/${id}`);
    const next = TRANSITIONS[a.status] ?? [];
    const course = a.course_id ? courses.find((c) => c.id === a.course_id) : undefined;
    detail.innerHTML = `
      <div class="card" style="border-color:var(--accent)">
        <h2 style="margin-top:0">
          ${a.overdue ? '<span class="tag err">просрочено</span> ' : ""}${esc(a.title)}
          <span class="tag ${STATUS_TAG[a.status] ?? ""}">${STATUS_LABEL[a.status] ?? a.status}</span>
        </h2>
        <div class="muted" style="margin-bottom:10px">
          ${course ? esc(course.name) + " · " : ""}${a.type} · до: ${esc(fmtDue(a.due_at))} · приоритет ${a.priority}
        </div>
        ${a.description ? `<p>${esc(a.description)}</p>` : ""}
        <div class="row" style="margin:10px 0">
          ${next.map((s) => `<button class="st-btn primary" data-to="${s}">→ ${STATUS_LABEL[s]}</button>`).join("")}
          ${next.length === 0 ? '<span class="muted">Статус терминальный</span>' : ""}
        </div>
        <h3 style="margin:14px 0 6px">Подзадачи (${a.subtasks?.filter((s) => s.is_done).length ?? 0}/${a.subtasks?.length ?? 0})</h3>
        <div id="st-list">
          ${(a.subtasks ?? [])
            .map(
              (s) => `<div class="subtask">
              <input type="checkbox" data-sid="${s.id}" ${s.is_done ? "checked" : ""}>
              <span style="${s.is_done ? "text-decoration:line-through;color:var(--muted)" : ""}">${esc(s.title)}${s.due_at ? ` · до ${esc(fmtDue(s.due_at))}` : ""}</span>
              <button class="danger st-del" data-sid="${s.id}">×</button>
            </div>`,
            )
            .join("")}
        </div>
        <div class="row" style="margin-top:8px">
          <input id="st-new" placeholder="новая подзадача" style="flex:1">
          <button id="st-add">добавить</button>
        </div>
        <h3 style="margin:14px 0 6px">История</h3>
        ${(a.progress ?? [])
          .slice()
          .reverse()
          .map((p) => `<div class="progress-row">${esc(relTime(p.changed_at))} · ${p.from_status ? `${STATUS_LABEL[p.from_status] ?? p.from_status} → ` : ""}${STATUS_LABEL[p.to_status] ?? p.to_status} (${p.actor})${p.note ? ` — ${esc(p.note)}` : ""}</div>`)
          .join("") || '<div class="progress-row">нет записей</div>'}
        <div class="row" style="margin-top:14px"><button id="a-close">закрыть</button></div>
      </div>`;
    detail.querySelector("#a-close")!.addEventListener("click", () => (detail.innerHTML = ""));
    detail.querySelectorAll<HTMLElement>(".st-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await patch(`/v1/assignments/${id}`, { to_status: btn.dataset.to });
          toast("Статус изменён");
          await Promise.all([apply(), openCard(id)]);
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
    });
    detail.querySelectorAll<HTMLElement>(".subtask input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        try {
          await patch(`/v1/assignments/${id}/subtasks/${cb.dataset.sid}`, { is_done: (cb as HTMLInputElement).checked });
          await openCard(id);
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
    });
    detail.querySelectorAll<HTMLElement>(".st-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await del(`/v1/assignments/${id}/subtasks/${btn.dataset.sid}`);
          await openCard(id);
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
    });
    detail.querySelector("#st-add")!.addEventListener("click", async () => {
      const input = detail.querySelector("#st-new") as HTMLInputElement;
      const title = input.value.trim();
      if (!title) return;
      try {
        await post(`/v1/assignments/${id}/subtasks`, { title });
        input.value = "";
        await openCard(id);
      } catch (err) {
        toast(String(err instanceof Error ? err.message : err), true);
      }
    });
  }

  await apply();
}
