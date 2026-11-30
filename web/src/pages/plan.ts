/**
 * web/src/pages/plan.ts — F3-2 (3): план на день.
 * GET /v1/plans?period=YYYY-MM-DD (items); отметки done/skipped/moved
 * (PATCH /v1/plans/:id/items/:iid, plan-vs-fact).
 */
import { get, patch } from "../api.js";
import { addDays, esc, fmtMinutes, isToday, toast, todayStr } from "../util.js";
import type { Me } from "../main.js";

interface PlanItem {
  id: string;
  plan_id: string;
  day: string;
  title: string;
  planned_minutes: number;
  priority: number;
  position: number;
  status: string;
}
interface Plan {
  id: string;
  period_start: string;
  period_end: string;
  strategy: string;
  items: PlanItem[];
}

let day = todayStr();

export async function renderPlan(view: HTMLElement, _me: Me): Promise<void> {
  view.innerHTML = `
    <h1>План</h1>
    <div class="row" style="margin-bottom:12px">
      <button id="p-prev">←</button>
      <button id="p-today">Сегодня</button>
      <button id="p-next">→</button>
      <strong id="p-day" style="min-width:200px"></strong>
    </div>
    <div id="p-list"></div>
  `;

  async function load(): Promise<void> {
    const d = new Date(`${day}T12:00:00Z`);
    const label = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(d);
    const el = view.querySelector("#p-day")!;
    el.textContent = label + (isToday(day) ? " · сегодня" : "");
    const box = view.querySelector("#p-list")!;
    box.innerHTML = '<p class="muted">Загрузка…</p>';
    const plans = await get<Plan[]>(`/v1/plans?period=${day}`);
    const items = plans.flatMap((p) => p.items).sort((a, b) => a.position - b.position);
    if (items.length === 0) {
      box.innerHTML =
        '<p class="muted">План на этот день не построен. План строит утренний цикл агента (planner); ' +
        "ручное создание плана в v1 — через агента/импорт.</p>";
      return;
    }
    const total = items.filter((i) => i.status !== "skipped").reduce((s, i) => s + i.planned_minutes, 0);
    box.innerHTML = `
      <p class="muted">Всего: ${esc(fmtMinutes(total))} · план на ${esc(plans[0]?.period_start ?? "")}…${esc(plans[0]?.period_end ?? "")} (стратегия: ${esc(plans[0]?.strategy ?? "")})</p>
      <table>
        <tr><th></th><th>Блок</th><th>Длительность</th><th>Приоритет</th><th>Статус</th></tr>
        ${items
          .map(
            (i) => `
          <tr data-id="${i.id}" data-plan="${i.plan_id}" data-status="${i.status}">
            <td>${
              i.status === "done"
                ? '<span class="tag ok">✓ done</span>'
                : i.status === "skipped"
                  ? '<span class="tag muted">skipped</span>'
                  : i.status === "moved"
                    ? '<span class="tag warn">moved</span>'
                    : '<span class="tag">planned</span>'
            }</td>
            <td style="${i.status === "done" ? "text-decoration:line-through" : ""}">${esc(i.title)}</td>
            <td>${esc(fmtMinutes(i.planned_minutes))}</td>
            <td>${i.priority}</td>
            <td class="p-actions"></td>
          </tr>`,
          )
          .join("")}
      </table>`;
    box.querySelectorAll<HTMLTableRowElement>("tr[data-id]").forEach((tr) => {
      const actions = tr.querySelector(".p-actions")!;
      const itemStatus = tr.dataset.status ?? "planned";
      const btns: Array<[string, string]> =
        itemStatus === "planned"
          ? [
              ["done", "✓"],
              ["skipped", "⤫"],
              ["moved", "→"],
            ]
          : [["planned", "↺"]];
      for (const [st, icon] of btns) {
        const b = document.createElement("button");
        b.textContent = icon;
        b.title = st;
        b.style.marginRight = "4px";
        b.addEventListener("click", async () => {
          try {
            await patch(`/v1/plans/${tr.dataset.plan}/items/${tr.dataset.id}`, { status: st });
            toast("План обновлён");
            await load();
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        });
        actions.append(b);
      }
    });
  }

  view.querySelector("#p-prev")!.addEventListener("click", async () => {
    day = addDays(day, -1);
    await load();
  });
  view.querySelector("#p-next")!.addEventListener("click", async () => {
    day = addDays(day, 1);
    await load();
  });
  view.querySelector("#p-today")!.addEventListener("click", async () => {
    day = todayStr();
    await load();
  });

  await load();
}
