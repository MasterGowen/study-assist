/**
 * web/src/pages/settings.ts — F3-2 (6): настройки.
 * Функции агента (catalog, PATCH /v1/agents/self/features), имя агента,
 * digest-время/тихие часы/каналы (PATCH /v1/notification-settings),
 * ёмкость дня (PUT /v1/day-capacity/:date).
 */
import { get, patch, put } from "../api.js";
import { esc, toast, todayStr } from "../util.js";
import type { Me } from "../main.js";

interface NotifSettings {
  morning_digest_at: string;
  quiet_hours: number[] | null;
  default_channels: string[];
  digest_enabled: boolean;
  telegram_user_id: number | null;
}

export async function renderSettings(view: HTMLElement, me: Me): Promise<void> {
  const ns: NotifSettings = me.notificationSettings;
  view.innerHTML = `
    <h1>Настройки</h1>
    <div class="card">
      <h2 style="margin-top:0">Агент</h2>
      <div class="row">
        <div><label>Имя</label><input id="ag-name" value="${esc(me.agent?.name ?? "")}" style="width:200px"></div>
        <button class="primary" id="ag-save">Сохранить</button>
      </div>
      <h3 style="margin:16px 0 8px">Функции</h3>
      <div id="feat-list"></div>
    </div>
    <div class="card">
      <h2 style="margin-top:0">Уведомления</h2>
      <div class="row">
        <div><label>Утренний дайджест (HH:MM)</label><input id="ns-digest-time" type="time" value="${esc(ns.morning_digest_at)}"></div>
        <div><label>Тихие часы: с</label><input id="ns-quiet-from" type="number" min="0" max="24" value="${(ns.quiet_hours?.[0] ?? "")}"></div>
        <div><label>до</label><input id="ns-quiet-to" type="number" min="0" max="24" value="${(ns.quiet_hours?.[1] ?? "")}"></div>
        <div style="align-self:flex-end"><label><input type="checkbox" id="ns-digest-on" ${ns.digest_enabled ? "checked" : ""}> дайджест включён</label></div>
      </div>
      <div class="row" style="margin-top:10px">
        <div><label>Каналы</label>
          <select id="ns-channels" multiple size="2">
            <option value="telegram" ${ns.default_channels.includes("telegram") ? "selected" : ""}>Telegram</option>
            <option value="webchat" ${ns.default_channels.includes("webchat") ? "selected" : ""}>Web (PWA)</option>
          </select>
        </div>
        <div style="align-self:flex-end"><button class="primary" id="ns-save">Сохранить</button></div>
      </div>
    </div>
    <div class="card">
      <h2 style="margin-top:0">Ёмкость дня</h2>
      <div class="row">
        <div><label>Дата</label><input id="cap-date" type="date" value="${esc(todayStr())}"></div>
        <div><label>Доступно (мин)</label><input id="cap-avail" type="number" min="0" value="480"></div>
        <div><label>Занято (мин)</label><input id="cap-busy" type="number" min="0" value="0"></div>
        <div><label>Энергия 1–5</label><input id="cap-energy" type="number" min="1" max="5" value="3"></div>
      </div>
      <div class="row" style="margin-top:10px"><button class="primary" id="cap-save">Сохранить</button></div>
    </div>
  `;

  // функции
  const featBox = view.querySelector("#feat-list")!;
  for (const f of me.features) {
    featBox.insertAdjacentHTML(
      "beforeend",
      `<div class="subtask"><input type="checkbox" data-key="${f.key}" ${f.enabled ? "checked" : ""}>
        <span><strong>${esc(f.key)}</strong> — ${f.enabled ? "вкл" : "выкл"}</span></div>`,
    );
  }
  featBox.querySelectorAll<HTMLInputElement>("input[data-key]").forEach((cb) => {
    cb.addEventListener("change", async () => {
      try {
        const updated = await patch<Array<{ key: string; enabled: boolean }>>("/v1/agents/self/features", [
          { feature_key: cb.dataset.key, enabled: cb.checked },
        ]);
        const f = updated.find((x) => x.key === cb.dataset.key);
        cb.nextElementSibling!.innerHTML = `<strong>${esc(cb.dataset.key ?? "")}</strong> — ${f?.enabled ? "вкл" : "выкл"}`;
        toast("Функции сохранены");
      } catch (err) {
        cb.checked = !cb.checked;
        toast(String(err instanceof Error ? err.message : err), true);
      }
    });
  });

  view.querySelector("#ag-save")!.addEventListener("click", async () => {
    try {
      await patch("/v1/agents/self", { name: (view.querySelector("#ag-name") as HTMLInputElement).value });
      toast("Сохранено");
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  });

  view.querySelector("#ns-save")!.addEventListener("click", async () => {
    const from = (view.querySelector("#ns-quiet-from") as HTMLInputElement).value;
    const to = (view.querySelector("#ns-quiet-to") as HTMLInputElement).value;
    const channels: string[] = Array.from((view.querySelector("#ns-channels") as HTMLSelectElement).selectedOptions).map((o) => o.value);
    try {
      await patch("/v1/notification-settings", {
        morning_digest_at: (view.querySelector("#ns-digest-time") as HTMLInputElement).value,
        digest_enabled: (view.querySelector("#ns-digest-on") as HTMLInputElement).checked,
        ...(from !== "" && to !== "" ? { quiet_hours: [Number(from), Number(to)] } : { quiet_hours: null }),
        ...(channels.length > 0 ? { default_channels: channels } : {}),
      });
      toast("Настройки уведомлений сохранены");
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  });

  view.querySelector("#cap-save")!.addEventListener("click", async () => {
    const date = (view.querySelector("#cap-date") as HTMLInputElement).value;
    try {
      await put(`/v1/day-capacity/${date}`, {
        available_minutes: Number((view.querySelector("#cap-avail") as HTMLInputElement).value) || 0,
        busy_minutes: Number((view.querySelector("#cap-busy") as HTMLInputElement).value) || 0,
        energy_level: Number((view.querySelector("#cap-energy") as HTMLInputElement).value) || 3,
      });
      toast("Ёмкость дня сохранена");
    } catch (err) {
      toast(String(err instanceof Error ? err.message : err), true);
    }
  });
}
