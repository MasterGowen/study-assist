/**
 * web/src/main.ts — F3-2: PWA-оболочка (auth, hash-роутер, WS-live).
 * Страницы (бэклок F3-2): календарь, задания, план, источники, материалы,
 * настройки, статус. Только контракты API §5; TZ — users.timezone.
 */
import { get, post, setToken, getToken, ApiClientError } from "./api.js";
import { setTz, tz, esc, el, toast } from "./util.js";
import { renderCalendar } from "./pages/calendar.js";
import { renderAssignments } from "./pages/assignments.js";
import { renderPlan } from "./pages/plan.js";
import { renderSources } from "./pages/sources.js";
import { renderMaterials } from "./pages/materials.js";
import { renderSettings } from "./pages/settings.js";
import { renderStatus } from "./pages/status.js";

export interface Me {
  user: { id: string; display_name: string; timezone: string; locale: string };
  agent: { id: string; name: string; settings: Record<string, unknown> } | null;
  features: Array<{ key: string; enabled: boolean; settings: Record<string, unknown> }>;
  notificationSettings: {
    morning_digest_at: string;
    quiet_hours: number[] | null;
    default_channels: string[];
    digest_enabled: boolean;
    telegram_user_id: number | null;
  };
}

type RenderFn = (view: HTMLElement, me: Me) => Promise<void>;

const ROUTES: Record<string, RenderFn> = {
  "": renderCalendar,
  "/calendar": renderCalendar,
  "/assignments": renderAssignments,
  "/plan": renderPlan,
  "/sources": renderSources,
  "/materials": renderMaterials,
  "/settings": renderSettings,
  "/status": renderStatus,
};

let me: Me | null = null;
let ws: WebSocket | null = null;
let wsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let reRenderPending = false;
// Сериализация рендеров: два route() одновременно не пишут в один DOM
// (WS-событие + hashchange + user-операция) — иначе перерисовки сбивают друг друга.
let routeChain: Promise<void> = Promise.resolve();

function scheduleRoute(): void {
  routeChain = routeChain.then(() => route()).catch(() => {});
}

function setWsState(on: boolean, label: string): void {
  document.getElementById("ws-dot")?.classList.toggle("on", on);
  const l = document.getElementById("ws-label");
  if (l) l.textContent = label;
}

function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/v1/ws?token=${encodeURIComponent(getToken())}`;
}

function connectWs(): void {
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    setWsState(false, "off");
    return;
  }
  ws.onopen = () => setWsState(true, "live");
  ws.onclose = () => {
    setWsState(false, "off");
    ws = null;
    // авто-reconnect (оффлайн не критичен, ADR-011)
    setTimeout(() => {
      if (!ws) connectWs();
    }, 5000);
  };
  ws.onerror = () => ws?.close();
  ws.onmessage = (ev) => {
    let msg: { event?: string; data?: Record<string, unknown> };
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.event === "hello") return;
    if (msg.event === "scraped") refreshBadge();
    if (msg.event === "notification") toast("Новое уведомление (webchat)");
    // signal «перечитай» (протокол webChannel): отложенный ре-рендер текущей
    // страницы. Если до срабатывания таймера пользователь кликнул в view —
    // pending-ре-рендер отменяется (не срываем незавершённое действие;
    // следующее событие или навигация обновят данные).
    reRenderPending = true;
    if (wsRefreshTimer) clearTimeout(wsRefreshTimer);
    wsRefreshTimer = setTimeout(() => {
      reRenderPending = false;
      scheduleRoute();
    }, 500);
  };
}

/** Отмена pending WS-ре-рендера при взаимодействии (capture: любые клики в view). */
function cancelPendingRerender(): void {
  if (!reRenderPending) return;
  reRenderPending = false;
  if (wsRefreshTimer) {
    clearTimeout(wsRefreshTimer);
    wsRefreshTimer = null;
  }
}

async function refreshBadge(): Promise<void> {
  try {
    const items = await get<Array<{ id: string }>>("/v1/scraped?status=new");
    const badge = document.getElementById("badge-sources");
    if (!badge) return;
    badge.hidden = items.length === 0;
    badge.textContent = String(items.length);
  } catch {
    /* best-effort */
  }
}

function navActive(): void {
  const path = (location.hash || "#/").slice(1) || "/calendar";
  document.querySelectorAll<HTMLAnchorElement>("#nav a").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    const hpath = href.slice(1);
    a.classList.toggle("active", hpath === path || (path === "/calendar" && hpath === "/calendar"));
  });
}

async function route(): Promise<void> {
  const view = document.getElementById("view");
  if (!view || !me) return;
  const path = (location.hash || "#/").slice(1) || "/calendar";
  const render = ROUTES[path] ?? ROUTES["/calendar"]!;
  navActive();
  view.innerHTML = '<p class="muted">Загрузка…</p>';
  try {
    await render(view, me);
  } catch (err) {
    const msg = err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err);
    view.innerHTML = `<div class="card"><h1>Ошибка</h1><p class="muted">${esc(msg)}</p></div>`;
  }
}

async function init(token: string): Promise<void> {
  setToken(token);
  const m = await get<Me>("/v1/me");
  me = m;
  setTz(m.user.timezone);
  document.getElementById("auth-screen")?.setAttribute("hidden", "");
  document.getElementById("layout")?.removeAttribute("hidden");
  document.getElementById("view")?.addEventListener("pointerdown", cancelPendingRerender, true);
  connectWs();
  void refreshBadge();
  window.addEventListener("hashchange", () => scheduleRoute());
  routeChain = routeChain.then(() => route()).catch(() => {});
  await routeChain;
}

let authBound = false;

function showAuth(): void {
  document.getElementById("layout")?.setAttribute("hidden", "");
  const screen = document.getElementById("auth-screen")!;
  screen.removeAttribute("hidden");
  const errEl = document.getElementById("auth-error");
  const submit = () => {
    const input = document.getElementById("token-input") as HTMLInputElement;
    const t = input.value.trim();
    if (!t) {
      if (errEl) errEl.textContent = "Введите токен";
      return;
    }
    if (errEl) errEl.textContent = "";
    post("/v1/auth/token", { token: t })
      .then(() => init(t))
      .catch((err) => {
        if (errEl) errEl.textContent = err instanceof ApiClientError ? err.message : String(err);
      });
  };
  if (!authBound) {
    authBound = true;
    document.getElementById("token-submit")?.addEventListener("click", submit);
    (document.getElementById("token-input") as HTMLInputElement | null)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
  }
}

export function currentMe(): Me {
  return me!;
}
export { refreshBadge };

async function main(): Promise<void> {
  // PWA: service worker (app shell; офлайн не критичен, ADR-011)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  if (getToken()) {
    try {
      await init(getToken());
      return;
    } catch {
      setToken("");
    }
  }
  showAuth();
}

void main();
