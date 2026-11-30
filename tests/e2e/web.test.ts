/**
 * tests/e2e/web.test.ts — F3-2: PWA против поднятого бэкенда (playwright-core).
 *
 * Критерии приёмки F3-2:
 *  (1) все 7 страниц работают против поднятого бэкенда;
 *  (2) календарь показывает материализованные занятия и отражает правку
 *      слота БЕЗ ручного обновления (WS-событие 'agenda' -> re-render);
 *  (3) интеракции: создание задания, отметка plan-item, импорт scraped,
 *      upload материала, переключение feature.
 *
 * Инфраструктура: реальный сервер (startServer, ephemeral port, workers: false),
 * чистая БД (TRUNCATE users CASCADE) + bootstrap, seed через API + SQL;
 * chromium из ~/.cache/ms-playwright (executablePath; офлайн-окружение).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { expect } from "./pw.js";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool } from "../../src/db/pool.js";
import { query, testPool } from "../integration/helpers.js";
import { testConfig } from "../integration/config.js";

const CHROME_PATH = "/home/gowen/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome";
const cfg = testConfig();
const TOKEN = cfg.personalToken;
const MATERIAL_PATH = "/tmp/opencode/e2e-material.txt";
const MATERIAL_CONTENT = "e2e-material-content-f32-" + Date.now();

let app: AppHandle;
let base = "";
let browser: Browser;
let page: Page;
let dialogs: string[] = [];

// Пользователь в Europe/Moscow (UTC+3, без DST) — «сегодня» считаем из UTC+3.
function moscowDate(offsetDays = 0): string {
  return new Date(Date.now() + 3 * 3600e3 + offsetDays * 864e5).toISOString().slice(0, 10);
}
function weekdayOf(dateStr: string): number {
  const dow0 = new Date(`${dateStr}T12:00:00Z`).getUTCDay(); // 0=Вс
  return ((dow0 + 6) % 7) + 1; // 1=Пн..7=Вс
}

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as unknown) : null };
}

beforeAll(async () => {
  // web/dist должен быть собран (npm run build:web)
  await query("TRUNCATE users CASCADE");
  const boot = await bootstrap(cfg);
  app = await startServer(cfg, 0, () => {}, { workers: false });
  base = `http://127.0.0.1:${app.port}`;

  // ---- seed через API ----
  const course = (await api("POST", "/v1/courses", { name: "E2E Матанализ" })).json as { id: string };
  const slot = (await api("POST", "/v1/schedule/slots", {
    course_id: course.id,
    weekday: weekdayOf(moscowDate()),
    start_time: "10:00",
    end_time: "11:30",
    location: "ауд. 301",
    kind: "lecture",
    valid_from: moscowDate(-7),
  })).json as { id: string };
  expect(slot.id).toBeTruthy();
  await api("POST", "/v1/assignments", {
    title: "E2E Просроченное задание",
    type: "homework",
    course_id: course.id,
    due_at: new Date(Date.now() - 2 * 864e5).toISOString(),
    priority: 4,
  });
  await api("POST", "/v1/assignments", {
    title: "E2E Будущее задание",
    type: "test",
    course_id: course.id,
    due_at: new Date(Date.now() + 5 * 864e5).toISOString(),
    priority: 2,
  });
  const source = (await api("POST", "/v1/sources", {
    kind: "site",
    title: "E2E Сайт",
    url: "http://127.0.0.1:9", // немедленный ECONNREFUSED (офлайн-окружение)
    check_interval: 6,
  })).json as { id: string };
  expect(source.id).toBeTruthy();

  // ---- seed через SQL (план, scraped) ----
  await query(
    `INSERT INTO study_plans (user_id, agent_id, period_start, period_end, strategy)
     VALUES ($1, $2, $3, $3, 'balanced')`,
    [boot.userId, boot.agentId, moscowDate()],
  );
  await query(
    `INSERT INTO study_plan_items (plan_id, day, title, planned_minutes, priority, position, status)
     SELECT id, $1, 'E2E Подготовка к экзамену', 60, 4, 1, 'planned'::plan_item_status FROM study_plans WHERE user_id = $2 AND period_start = $1
     UNION ALL
     SELECT id, $1, 'E2E Повторение темы', 30, 2, 2, 'planned'::plan_item_status FROM study_plans WHERE user_id = $2 AND period_start = $1`,
    [moscowDate(), boot.userId],
  );
  await query(
    `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload, import_status)
     VALUES ($1, $2, 'e2e-ext-1', 'assignment', 'E2E Импортное задание', '{}'::jsonb, 'new')`,
    [boot.userId, source.id],
  );

  // файл для upload
  mkdirSync("/tmp/opencode", { recursive: true });
  writeFileSync(MATERIAL_PATH, MATERIAL_CONTENT, "utf8");

  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const ctx = await browser.newContext();
  page = await ctx.newPage();
  page.on("dialog", (d) => void d.accept(dialogs.shift() ?? ""));
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
}, 60_000);

describe("F3-2: Web PWA (playwright)", () => {
  it("auth-экран -> вход по PERSONAL_TOKEN", async () => {
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await expect(page.locator("#auth-screen")).toBeVisible();
    await page.fill("#token-input", TOKEN);
    await page.click("#token-submit");
    await expect(page.locator("#layout")).not.toHaveAttribute("hidden");
    // первая страница — календарь
    await expect(page.getByText("Календарь")).toBeVisible({ timeout: 30_000 });
    // WS-подключение (live-индикатор)
    await expect(page.locator("#ws-label")).toHaveText("live", { timeout: 30_000 });
  }, 90_000);

  it("календарь: сетка, повестка дня, материализованное занятие", async () => {
    // сетка месяца: 42 клетки
    await expect(page.locator("#cal-grid .day").first()).toBeVisible({ timeout: 30_000 });
    expect(await page.locator("#cal-grid .day").count()).toBeGreaterThanOrEqual(42);
    // материализованное занятие seed-слота видно в сетке
    await expect(page.locator("#cal-grid")).toContainText("E2E Матанализ", { timeout: 30_000 });
    // клик по сегодняшнему дню -> повестка
    await page.click(`#cal-grid .day[data-date="${moscowDate()}"]`);
    await expect(page.locator("#day-agenda")).toContainText("E2E Матанализ", { timeout: 30_000 });
    // ручное событие через UI
    await page.fill("#ev-title", "E2E Ручное событие");
    await page.click("#ev-save");
    await expect(page.locator("#day-agenda")).toContainText("E2E Ручное событие", { timeout: 30_000 });
  }, 120_000);

  it("календарь: создание/удаление слота и исключения", async () => {
    // слоты: seed-слот в таблице
    await expect(page.locator("#slots-table")).toContainText("E2E Матанализ");
    // новый слот через UI (курс уже есть в select)
    await page.fill("#slot-start", "14:00");
    await page.fill("#slot-end", "15:30");
    await page.fill("#slot-loc", "ауд. 100");
    await page.click("#slot-save");
    await expect(page.locator("#slots-table tr")).toHaveCountAtLeast(2, { timeout: 30_000 });
    // исключение (отмена) на завтрашний день
    const tomorrow = moscowDate(1);
    await page.selectOption("#ex-slot", { index: 0 });
    await page.fill("#ex-date", tomorrow);
    await page.click("#ex-save");
    const exRow = page.locator(`#exceptions tr[data-id]`);
    await expect(exRow.first()).toBeVisible({ timeout: 30_000 });
    await expect(exRow.first()).toContainText(tomorrow);
    // удаление исключения
    await exRow.first().locator(".ex-del").click();
    await expect(page.locator("#exceptions tr[data-id]")).toHaveCount(0, { timeout: 30_000 });
  }, 120_000);

  it("задания: список с overdue, фильтры, карточка, статус, подзадачи", async () => {
    await page.goto(base + "/#/assignments");
    await expect(page.getByText("E2E Просроченное задание")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("E2E Будущее задание")).toBeVisible();
    // overdue-флаг
    const overdueCard = page.locator(".card", { hasText: "E2E Просроченное задание" });
    await expect(overdueCard).toContainText("просрочено");
    // фильтр по статусу (оба — todo)
    await page.selectOption("#f-status", "todo");
    await page.click("#f-apply");
    await expect(page.getByText("E2E Просроченное задание")).toBeVisible({ timeout: 30_000 });
    // карточка + переход статуса
    await overdueCard.locator(".a-card").click();
    await expect(page.locator("#a-detail")).toContainText("E2E Просроченное задание", { timeout: 30_000 });
    await page.click("#a-detail .st-btn[data-to='in_progress']");
    await expect(page.locator("#a-detail h2")).toContainText("в работе", { timeout: 30_000 });
    // подзадача: создание + отметка
    await page.fill("#st-new", "E2E Подзадача");
    await page.click("#st-add");
    await expect(page.locator("#st-list")).toContainText("E2E Подзадача", { timeout: 30_000 });
    await page.locator("#st-list input[data-sid]").last().check();
    await expect(page.locator("#st-list .subtask").last()).toContainText("E2E Подзадача");
  }, 120_000);

  it("план: items, отметка done", async () => {
    await page.goto(base + "/#/plan");
    await expect(page.getByText("E2E Подготовка к экзамену")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("E2E Повторение темы")).toBeVisible();
    // отметка done (первая кнопка в actions первой строки)
    const firstRow = page.locator("tr[data-id]").first();
    await expect(firstRow).toContainText("E2E Подготовка к экзамену");
    await firstRow.locator(".p-actions button").first().click();
    await expect(firstRow).toContainText("done", { timeout: 30_000 });
  }, 120_000);

  it("источники: список, «проверить», креденшелы, очередь подтверждений", async () => {
    await page.goto(base + "/#/sources");
    await expect(page.locator("#src-list")).toContainText("E2E Сайт", { timeout: 30_000 });
    // «проверить» (ручной обход; URL недостижим -> error, но обход запускается)
    const checkBtn = page.locator("#src-list button", { hasText: "проверить" }).first();
    await checkBtn.click();
    await expect(page.locator(".toast", { hasText: "Обход запущен" }).first()).toBeVisible({ timeout: 30_000 });
    // креденшелы (два prompt'а подряд)
    dialogs = ["e2e-login", "e2e-secret"];
    await page.locator("#src-list button", { hasText: "кр." }).first().click();
    await expect(page.locator(".toast", { hasText: "Креденшелы сохранены" }).first()).toBeVisible({ timeout: 30_000 });
    // очередь: импорт scraped-элемента
    await expect(page.locator("#scraped")).toContainText("E2E Импортное задание", { timeout: 30_000 });
    await page.locator(".sc-import", { hasText: "добавить" }).first().click();
    await expect(page.locator(".toast", { hasText: "Импортировано" }).first()).toBeVisible({ timeout: 30_000 });
    // элемент исчез из очереди, задание создано
    await expect(page.locator("#scraped")).not.toContainText("E2E Импортное задание", { timeout: 30_000 });
    const list = (await api("GET", "/v1/assignments")).json as Array<{ title: string }>;
    expect(list.some((a) => a.title === "E2E Импортное задание")).toBe(true);
    // новый источник через UI
    await page.fill("#ns-title", "E2E Новый источник");
    await page.click("#ns-save");
    await expect(page.locator("#src-list")).toContainText("E2E Новый источник", { timeout: 30_000 });
  }, 150_000);

  it("материалы: upload, список, download, удаление", async () => {
    await page.goto(base + "/#/materials");
    await page.fill("#u-title", "E2E Материал");
    await page.selectOption("#u-kind", "pdf");
    await page.setInputFiles("#u-file", MATERIAL_PATH);
    await page.fill("#u-tags", "e2e, ф32");
    await page.click("#u-save");
    const row = page.locator("tr[data-id]", { hasText: "E2E Материал" });
    await expect(row).toBeVisible({ timeout: 30_000 });
    // download: содержимое совпадает
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      row.locator("button", { hasText: "скачать" }).click(),
    ]);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    const { readFileSync: rf } = await import("node:fs");
    expect(rf(dlPath!, "utf8")).toBe(MATERIAL_CONTENT);
    // удаление (confirm-диалог авто-accept)
    await row.locator("button", { hasText: "удалить" }).click();
    await expect(page.locator("tr[data-id]", { hasText: "E2E Материал" })).toHaveCount(0, { timeout: 30_000 });
  }, 150_000);

  it("настройки: функции агента, имя, уведомления, ёмкость дня", async () => {
    await page.goto(base + "/#/settings");
    // функции каталога отрендерены (7 по seed bootstrap)
    const cbs = page.locator("#feat-list input[data-key]");
    expect(await cbs.count()).toBeGreaterThanOrEqual(7);
    // переключить первую функцию
    const firstCb = cbs.first();
    const key = (await firstCb.getAttribute("data-key")) ?? "";
    const before = await firstCb.isChecked();
    await firstCb.click();
    await expect(page.locator(".toast", { hasText: "Функции сохранены" }).first()).toBeVisible({ timeout: 30_000 });
    const me1 = (await api("GET", "/v1/me")).json as { features: Array<{ key: string; enabled: boolean }> };
    expect(me1.features.find((f) => f.key === key)?.enabled).toBe(!before);
    // имя агента
    await page.fill("#ag-name", "E2E Агент");
    await page.click("#ag-save");
    await expect(page.locator(".toast", { hasText: "Сохранено" }).first()).toBeVisible({ timeout: 30_000 });
    const me2 = (await api("GET", "/v1/me")).json as { agent: { name: string } };
    expect(me2.agent.name).toBe("E2E Агент");
    // digest-время
    await page.fill("#ns-digest-time", "07:30");
    await page.click("#ns-save");
    await expect(page.locator(".toast", { hasText: "Настройки уведомлений сохранены" }).first()).toBeVisible({ timeout: 30_000 });
    const me3 = (await api("GET", "/v1/me")).json as { notificationSettings: { morning_digest_at: string } };
    expect(me3.notificationSettings.morning_digest_at).toBe("07:30");
    // ёмкость дня
    await page.fill("#cap-avail", "500");
    await page.click("#cap-save");
    await expect(page.locator(".toast", { hasText: "Ёмкость дня сохранена" }).first()).toBeVisible({ timeout: 30_000 });
  }, 120_000);

  it("статус агента + live-обновление календаря по WS (без ручного refresh)", async () => {
    await page.goto(base + "/#/status");
    await expect(page.getByText("Статус агента")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("#st-body")).toContainText("Europe/Moscow", { timeout: 30_000 });

    // live: правка расписания через API -> WS 'agenda' -> календарь перечитывается сам
    await page.goto(base + "/#/calendar");
    await expect(page.locator("#cal-grid .day").first()).toBeVisible({ timeout: 30_000 });
    const course = (await api("POST", "/v1/courses", { name: "E2E WS Курс" })).json as { id: string };
    const ws = (await api("POST", "/v1/schedule/slots", {
      course_id: course.id,
      weekday: 3, // ср (в пределах видимого месяца)
      start_time: "09:00",
      end_time: "10:00",
      kind: "seminar",
      valid_from: moscowDate(-7),
    })).json as { id: string };
    expect(ws.id).toBeTruthy();
    // без ручного обновления: сетка отобразит новое занятие (WS-событие)
    await expect(page.locator("#cal-grid")).toContainText("E2E WS Курс", { timeout: 30_000 });
  }, 120_000);
});
