/**
 * tests/integration/planner.test.ts — F1-4 (интеграция, сценарии приёмки):
 *  (1) дет-черновик воспроизводим (два вызова — одинаковые items) и не
 *      превышает свободные минуты ни на один день (занятия/personal-события
 *      учитываются, day_capacity-override работает);
 *  (2) задание с дедлайном завтра полностью разложено до дедлайна;
 *  (3) мок-LLM: невалидный JSON -> финал = черновик + agent_actions с
 *      ошибкой; превышение бюджета -> финал = черновик; валидный move
 *      с объяснением -> применён, объяснение в agent_actions;
 *  (4) markItem(done) -> строка study_sessions (minutes = planned_minutes);
 *  (5) предплан периода: незавершённые items помечены skipped.
 * + API: GET /v1/plans, PATCH item (400/404/409), POST /v1/study-sessions,
 *   GET/PUT /v1/day-capacity.
 *
 * LLM — реальный LLMAdapter (F1-1) с HTTP-моком (node:http): прогоняется
 * настоящий путь generate -> parse -> validate -> fallback + аудит llm_call.
 * TZ пользователя — Europe/Moscow (testConfig), без DST.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { LLMAdapter } from "../../src/llm/adapter.js";
import { PlannerService } from "../../src/services/planner.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import { addDays, currentDateStr } from "../../src/core/timezones.js";

const TZ = "Europe/Moscow";
const cfg = testConfig();
const TOKEN = cfg.personalToken;

let app: AppHandle;
let base = "";
let userId = "";
let agentId = "";
let courseId = "";
let assignmentX = ""; // дедлайн завтра, 3ч
let assignmentY = ""; // дедлайн +5 дней, 4ч
let today = "";
let llmContent = ""; // управляемый ответ мок-LLM
let llmServer: Server;
let llmPlanner: PlannerService;

const authHeaders = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function j(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

interface ItemLike {
  id: string;
  day: string;
  assignment_id: string | null;
  title: string;
  planned_minutes: number;
  position: number;
  status: string;
}

async function planItems(planId: string): Promise<ItemLike[]> {
  const res = await query("SELECT * FROM study_plan_items WHERE plan_id = $1 ORDER BY day ASC, position ASC", [planId]);
  return res.rows as unknown as ItemLike[];
}

function sumByDay(items: Array<{ day: string; planned_minutes: number }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) out[it.day] = (out[it.day] ?? 0) + it.planned_minutes;
  return out;
}

/** Сигнатура contents (без UUID id/plan_id): для сравнения планов между собой. */
function sig(items: ItemLike[]): string {
  return JSON.stringify(
    items.map((i) => ({
      day: i.day,
      assignment_id: i.assignment_id,
      title: i.title,
      minutes: i.planned_minutes,
      position: i.position,
      status: i.status,
    })),
  );
}

beforeAll(async () => {
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  agentId = bs.agentId;

  today = currentDateStr(TZ);
  const tomorrow = addDays(today, 1);
  const d2 = addDays(today, 2);
  const d5 = addDays(today, 5);

  courseId = crypto.randomUUID();
  await query("INSERT INTO courses (id, user_id, name) VALUES ($1, $2, 'Матанализ')", [courseId, userId]);

  // задание X: дедлайн завтра 09:00Z, 3ч
  const xRes = await query(
    `INSERT INTO assignments (user_id, course_id, title, type, status, due_at, estimated_hours, priority)
     VALUES ($1, $2, 'Задача X (дедлайн завтра)', 'homework', 'todo', $3, 3.0, 1) RETURNING id`,
    [userId, courseId, `${tomorrow}T09:00:00Z`],
  );
  assignmentX = (xRes.rows[0] as { id: string }).id;
  // задание Y: дедлайн +5 дней 12:00Z, 4ч
  const yRes = await query(
    `INSERT INTO assignments (user_id, course_id, title, type, status, due_at, estimated_hours, priority)
     VALUES ($1, $2, 'Задача Y (срок +5)', 'homework', 'todo', $3, 4.0, 2) RETURNING id`,
    [userId, courseId, `${d5}T12:00:00Z`],
  );
  assignmentY = (yRes.rows[0] as { id: string }).id;

  // занятость: занятие завтра 12:00-13:30Z (90 мин); personal-событие +2 дня 12:00-14:00Z (120 мин)
  await query(
    `INSERT INTO calendar_events (user_id, kind, origin, title, starts_at, ends_at, status)
     VALUES ($1, 'class', 'manual', 'Семинар', $2, $3, 'planned')`,
    [userId, `${tomorrow}T12:00:00Z`, `${tomorrow}T13:30:00Z`],
  );
  await query(
    `INSERT INTO calendar_events (user_id, kind, origin, title, starts_at, ends_at, status)
     VALUES ($1, 'personal', 'manual', 'Совещание', $2, $3, 'planned')`,
    [userId, `${d2}T12:00:00Z`, `${d2}T14:00:00Z`],
  );

  // мок-LLM: ответ управляется переменной llmContent; __DYNAMIC__ —
  // валидный move первого блока на конец периода (с разбором промпта)
  const llmServerLocal: Server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let content = llmContent;
      if (content === "__DYNAMIC__") {
        try {
          const body = JSON.parse(data) as { messages: Array<{ content: string }> };
          const prompt = body.messages[body.messages.length - 1]?.content ?? "";
          const m = /Период плана: (\d{4}-\d{2}-\d{2}) \.\. (\d{4}-\d{2}-\d{2})/.exec(prompt);
          if (m && m[2]) {
            content = JSON.stringify({
              moves: [{ index: 0, new_day: m[2] }],
              skips: [],
              merges: [],
              explanations: [{ index: 0, reason: "перенос на конец периода — там свободнее" }],
            });
          } else {
            content = "не json";
          }
        } catch {
          content = "не json";
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          model: "mock-model",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => llmServerLocal.listen(0, "127.0.0.1", () => resolve()));
  const llmPort = (llmServerLocal.address() as AddressInfo).port;

  const llmCfg = testConfig({ llmGeneration: { ...cfg.llmGeneration, baseUrl: `http://127.0.0.1:${llmPort}/v1` } });
  const llmAdapter = new LLMAdapter({ cfg: llmCfg });
  llmServer = llmServerLocal;
  llmPlanner = new PlannerService({
    generate: (p: string) => llmAdapter.generate("generation", p),
  });

  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => llmServer.close(() => r()));
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

const noLlmPlanner = new PlannerService(null);

async function latestPlanId(): Promise<string> {
  const res = await query(
    "SELECT id FROM study_plans WHERE user_id = $1 ORDER BY period_start DESC, created_at DESC LIMIT 1",
    [userId],
  );
  return (res.rows[0] as { id: string }).id;
}

async function lastPlanItems(): Promise<ItemLike[]> {
  return planItems(await latestPlanId());
}

describe("F1-4 сценарий 1: детерминированность и бюджет", () => {
  let baselineItems: ItemLike[] = [];

  it("buildPlan: план создан, items записаны; повторный вызов — идентичные items (критерий №1)", async () => {
    await noLlmPlanner.buildPlan(userId, 7);
    const first = await lastPlanItems();
    expect(first.length).toBeGreaterThan(0);

    await noLlmPlanner.buildPlan(userId, 7);
    const second = await lastPlanItems();
    expect(sig(second)).toBe(sig(first));
    baselineItems = second;
  });

  it("ни один день не превышает свободные минуты (занятия/personal/defaults/override)", async () => {
    // ожидаемый free: default 240; завтра -90 (занятие); +2 дня -120 (personal)
    const expectedFree: Record<string, number> = {};
    for (let i = 0; i <= 7; i++) {
      const d = addDays(today, i);
      expectedFree[d] = 240;
    }
    expectedFree[addDays(today, 1)] = 150;
    expectedFree[addDays(today, 2)] = 120;
    const perDay = sumByDay(baselineItems);
    for (const [day, sum] of Object.entries(perDay)) {
      const free = expectedFree[day] ?? 0;
      expect(sum, `day ${day}: ${sum} > free ${free}`).toBeLessThanOrEqual(free);
    }
    // день с занятием реально ограничен: если там есть items — строго <= 150
    const onTomorrow = perDay[addDays(today, 1)];
    expect(onTomorrow === undefined || onTomorrow <= 150).toBe(true);
  });

  it("day_capacity-override: строка ограничивает день жёстче default", async () => {
    const d3 = addDays(today, 3);
    await query(
      "INSERT INTO day_capacity (user_id, day, available_minutes, busy_minutes) VALUES ($1, $2, 60, 0) ON CONFLICT (user_id, day) DO NOTHING",
      [userId, d3],
    );
    await noLlmPlanner.buildPlan(userId, 7);
    const items = await lastPlanItems();
    const perDay = sumByDay(items);
    expect(perDay[d3] ?? 0).toBeLessThanOrEqual(60);
  });
});

describe("F1-4 сценарий 2: дедлайн завтра полностью разложен", () => {
  it("все блоки задания X — до дедлайна (запас 1 день), сумма = 180 мин", async () => {
    const items = (await lastPlanItems()).filter((i) => i.assignment_id === assignmentX);
    expect(items.length).toBeGreaterThan(0);
    const tomorrow = addDays(today, 1);
    for (const it of items) {
      expect(it.day < tomorrow, `блок ${it.day} не раньше дедлайна`).toBe(true);
    }
    const sum = items.reduce((s, i) => s + i.planned_minutes, 0);
    expect(sum).toBe(180); // 3ч полностью, до дедлайна
  });
});

describe("F1-4 сценарий 3: LLM-деградация и валидный патч", () => {
  it("невалидный JSON -> финал = черновик, agent_actions содержит ошибку (критерий №3)", async () => {
    llmContent = "это не json, а проза";
    const before = await lastPlanItems();
    const res = await llmPlanner.buildPlan(userId, 7);
    expect(res.refined).toBe(false);
    expect(res.llmError).toMatch(/invalid patch format/i);
    const after = await planItems(res.plan.id);
    expect(sig(after)).toBe(sig(before));

    const audit = await query(
      "SELECT payload FROM agent_actions WHERE action = 'plan_build' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
      [res.plan.id],
    );
    const payload = (audit.rows[0] as { payload: Record<string, unknown> })?.payload;
    expect(payload).toBeTruthy();
    expect(payload!.llm_error).toMatch(/invalid patch format/i);
    expect(payload!.refined).toBe(false);
  });

  it("превышение бюджета в патче -> финал = черновик (валидация на сервере, ADR-015)", async () => {
    llmContent = JSON.stringify({
      moves: [{ index: 0, new_day: today, new_minutes: 480 }],
      skips: [],
      merges: [],
      explanations: [{ index: 0, reason: "попытка превысить бюджет" }],
    });
    const before = await lastPlanItems();
    const res = await llmPlanner.buildPlan(userId, 7);
    expect(res.refined).toBe(false);
    expect(res.llmError).toMatch(/validation/i);
    const after = await planItems(res.plan.id);
    expect(sig(after)).toBe(sig(before));
  });

  it("валидный move с объяснением -> применён; объяснение и финал в agent_actions (критерий №3)", async () => {
    llmContent = "__DYNAMIC__"; // move index 0 -> end периода
    const periodEnd = addDays(today, 7);
    const res = await llmPlanner.buildPlan(userId, 7);
    expect(res.refined).toBe(true);
    expect(res.llmError).toBeNull();
    expect(res.explanations.length).toBeGreaterThan(0);

    const items = await planItems(res.plan.id);
    const moved = items.filter((i) => i.day === periodEnd);
    expect(moved.length).toBeGreaterThan(0);

    const audit = await query(
      "SELECT payload FROM agent_actions WHERE action = 'plan_build' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
      [res.plan.id],
    );
    const payload = (audit.rows[0] as { payload: Record<string, unknown> })?.payload;
    expect(payload!.refined).toBe(true);
    expect((payload!.explanations as string[]).length).toBeGreaterThan(0);

    // LLM-вызов прошёл через LLMAdapter: аудит llm_call есть
    const llmAudit = await query(
      "SELECT count(*)::int AS n FROM agent_actions WHERE action = 'llm_call' AND agent_id = $1",
      [agentId],
    );
    expect((llmAudit.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });
});

describe("F1-4 сценарий 4: markItem(done) -> study_sessions", () => {
  it("PATCH /v1/plans/:id/items/:iid done -> 200, строка study_sessions с minutes = planned_minutes (критерий №4)", async () => {
    const planId = await latestPlanId();
    const items = await planItems(planId);
    const target = items[0]!;
    const r = await j("PATCH", `/v1/plans/${planId}/items/${target.id}`, { status: "done" });
    expect(r.status).toBe(200);
    expect((r.json as { status: string }).status).toBe("done");

    const res = await query(
      "SELECT * FROM study_sessions WHERE user_id = $1 AND assignment_id = $2 AND notes = 'plan item done' ORDER BY started_at DESC LIMIT 1",
      [userId, target.assignment_id],
    );
    expect(res.rowCount).toBe(1);
    expect((res.rows[0] as { minutes: number }).minutes).toBe(target.planned_minutes);
  });

  it("невалидный статус -> 400; чужой item -> 404; повторный done -> 409", async () => {
    const planId = await latestPlanId();
    const items = await planItems(planId);
    const target = items[0]!;
    expect((await j("PATCH", `/v1/plans/${planId}/items/${target.id}`, { status: "broken" })).status).toBe(400);
    expect((await j("PATCH", `/v1/plans/${planId}/items/${crypto.randomUUID()}`, { status: "done" })).status).toBe(404);
    expect((await j("PATCH", `/v1/plans/${crypto.randomUUID()}/items/${target.id}`, { status: "done" })).status).toBe(404);
    expect((await j("PATCH", `/v1/plans/${planId}/items/${target.id}`, { status: "done" })).status).toBe(409);
  });
});

describe("F1-4 сценарий 5: предплан периода", () => {
  it("повторный buildPlan: незавершённые items предплана -> skipped (критерий №5)", async () => {
    const planId = await latestPlanId();
    const items = await planItems(planId);
    // среди items есть done (сценарий 4) и planned; после нового buildPlan
    // все незавершённые -> skipped, done сохраняются
    const doneCount = items.filter((i) => i.status === "done").length;
    expect(doneCount).toBeGreaterThan(0);

    await noLlmPlanner.buildPlan(userId, 7);
    const after = await planItems(planId);
    for (const it of after) {
      if (it.status !== "done") expect(it.status).toBe("skipped");
    }
    expect(after.filter((i) => i.status === "done")).toHaveLength(doneCount);
    // план остаётся в истории
    const countRes = await query("SELECT count(*)::int AS n FROM study_plans WHERE user_id = $1", [userId]);
    expect((countRes.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(2);
  });
});

describe("F1-4: API-роуты", () => {
  it("GET /v1/plans: текущий план с items; ?period=YYYY-MM-DD; валидации", async () => {
    const r = await j("GET", "/v1/plans");
    expect(r.status).toBe(200);
    const plans = r.json as Array<{ id: string; items: unknown[] }>;
    expect(plans.length).toBeGreaterThan(0);
    expect(plans[0]!.items.length).toBeGreaterThan(0);

    expect((await j("GET", `/v1/plans?period=${today}`)).status).toBe(200);
    expect((await j("GET", "/v1/plans?period=bad-date")).status).toBe(400);
    expect((await j("GET", "/v1/plans?from=2026-12-02&to=2026-12-01")).status).toBe(400);
  });

  it("POST /v1/study-sessions: 201; валидации 400; чужое задание -> 404", async () => {
    const r = await j("POST", "/v1/study-sessions", {
      assignment_id: assignmentY,
      started_at: new Date().toISOString(),
      minutes: 45,
      notes: "ручная сессия",
    });
    expect(r.status).toBe(201);
    expect((r.json as { minutes: number }).minutes).toBe(45);

    expect((await j("POST", "/v1/study-sessions", { started_at: "not-a-date" })).status).toBe(400);
    expect((await j("POST", "/v1/study-sessions", { assignment_id: crypto.randomUUID() })).status).toBe(400);
    expect((await j("POST", "/v1/study-sessions", { started_at: new Date().toISOString(), minutes: -5 })).status).toBe(400);
  });

  it("GET/PUT /v1/day-capacity/:date: upsert + чтение; 404 без строки; 400 на мусоре", async () => {
    const d4 = addDays(today, 4);
    const put = await j("PUT", `/v1/day-capacity/${d4}`, { available_minutes: 100, busy_minutes: 20, energy_level: 4 });
    expect(put.status).toBe(200);
    expect((put.json as { available_minutes: number }).available_minutes).toBe(100);

    const get = await j("GET", `/v1/day-capacity/${d4}`);
    expect(get.status).toBe(200);
    expect((get.json as { energy_level: number }).energy_level).toBe(4);

    // частичный patch не затирает остальное
    const put2 = await j("PUT", `/v1/day-capacity/${d4}`, { energy_level: 2 });
    expect(put2.status).toBe(200);
    expect((put2.json as { available_minutes: number; energy_level: number }).available_minutes).toBe(100);

    const d6 = addDays(today, 6);
    expect((await j("GET", `/v1/day-capacity/${d6}`)).status).toBe(404);
    expect((await j("PUT", "/v1/day-capacity/bad-date", { available_minutes: 10 })).status).toBe(400);
    expect((await j("PUT", `/v1/day-capacity/${d4}`, { energy_level: 9 })).status).toBe(400);
  });
});
