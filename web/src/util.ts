/**
 * web/src/util.ts — F3-2: DOM-утилиты (toasts, элементы) + фасад для
 * web/src/date.ts (даты/TZ — чистые, unit-тесты в tests/unit/web_date.test.ts).
 */
export * from "./date.js";

/** Мелкие DOM-помощи. */
export function el(tag: string, attrs: Record<string, string> = {}, ...children: Array<Node | string>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v as EventListener);
    else if (v !== "" && v != null) e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

export function toast(msg: string, isError = false): void {
  const t = el("div", { class: isError ? "toast err" : "toast" }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), isError ? 5000 : 2500);
}
