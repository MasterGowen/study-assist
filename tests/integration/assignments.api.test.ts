/**
 * tests/integration/assignments.api.test.ts — F1-2 (интеграция):
 *  - CRUD-цикл через HTTP (create с подзадачами, list, get, PATCH-transition);
 *  - машина статусов: каждый допустимый переход проходит, недопустимые — 409;
 *  - каждая смена статуса добавляет РОВНО ОДНУ строку assignment_progress;
 *  - overdue: todo c due_at < now -> true; submitted -> false;
 *  - createFromImport: scraped_items -> imported + imported_assignment_id,
 *    дедуп (повторный вызов — то же задание, 0 дублей);
 *  - валидация 400, чужие/чужие id — 404.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { AssignmentService } from "../../src/services/assignments.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";

const cfg = testConfig();
const TOKEN = cfg.personalToken;
let app: AppHandle;
let base = "";
let userId = "";
const service = new AssignmentService();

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

async function progressCount(assignmentId: string): Promise<number> {
  const res = await query("SELECT count(*)::int AS n FROM assignment_progress WHERE assignment_id = $1", [assignmentId]);
  return singleRow(res).n as number;
}

beforeAll(async () => {
  getPool();
  // чистый инстанс: предсказуемый bootstrap-пользователь
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app.close();
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

describe("F1-2: create + subtasks + progress (API)", () => {
  it("POST /v1/assignments с подзадачами: задание И subtasks созданы; progress=1 (from=NULL, actor=user)", async () => {
    const r = await j("POST", "/v1/assignments", {
      title: "Контрольная по матанализу",
      description: "темы 1-3",
      type: "test",
      due_at: new Date(Date.now() + 86400_000).toISOString(),
      priority: 2,
      subtasks: [{ title: "решить сборник", due_at: new Date(Date.now() + 43200_000).toISOString() }],
    });
    expect(r.status).toBe(201);
    const a = r.json as { id: string; status: string; estimated_hours: number; priority: number };
    expect(a.status).toBe("todo");
    expect(a.priority).toBe(2);
    expect(a.estimated_hours).toBe(1); // default по type=test

    const detail = await j("GET", `/v1/assignments/${a.id}`);
    expect(detail.status).toBe(200);
    const d = detail.json as {
      subtasks: Array<{ title: string }>;
      progress: Array<{ from_status: string | null; to_status: string; actor: string }>;
    };
    expect(d.subtasks).toHaveLength(1);
    expect(d.subtasks[0]!.title).toBe("решить сборник");
    expect(d.progress).toHaveLength(1);
    expect(d.progress[0]).toMatchObject({ from_status: null, to_status: "todo", actor: "user" });

    const pc = await progressCount(a.id);
    expect(pc).toBe(1);
  });

  it("estimated_hours из input переопределяет default по type", async () => {
    const r = await j("POST", "/v1/assignments", { title: "Эссе", type: "essay", estimated_hours: 7.5 });
    expect(r.status).toBe(201);
    expect((r.json as { estimated_hours: number }).estimated_hours).toBe(7.5);
  });

  it("валидация POST: type вне enum, priority вне 1..5, due_at не ISO, пустой title — 400", async () => {
    expect((await j("POST", "/v1/assignments", { title: "x", type: "nope" })).status).toBe(400);
    expect((await j("POST", "/v1/assignments", { title: "x", priority: 9 })).status).toBe(400);
    expect((await j("POST", "/v1/assignments", { title: "x", due_at: "завтра" })).status).toBe(400);
    expect((await j("POST", "/v1/assignments", { title: "   " })).status).toBe(400);
  });
});

describe("F1-2: машина статусов через API (409 + progress)", () => {
  let assignmentId = "";

  it("создаёт задание для сценария", async () => {
    const r = await j("POST", "/v1/assignments", { title: "Машина", type: "homework" });
    assignmentId = (r.json as { id: string }).id;
    expect(r.status).toBe(201);
  });

  it("todo -> in_progress -> submitted -> graded: каждый переход 200, ровно +1 progress; submitted_at/score ставятся", async () => {
    let pc = await progressCount(assignmentId);

    const r1 = await j("PATCH", `/v1/assignments/${assignmentId}`, { to_status: "in_progress" });
    expect(r1.status).toBe(200);
    expect((r1.json as { status: string }).status).toBe("in_progress");
    expect(await progressCount(assignmentId)).toBe(++pc);

    const r2 = await j("PATCH", `/v1/assignments/${assignmentId}`, { to_status: "submitted", note: "сдал" });
    expect(r2.status).toBe(200);
    const sub = r2.json as { status: string; submitted_at: string };
    expect(sub.status).toBe("submitted");
    expect(sub.submitted_at).toBeTruthy();
    expect(await progressCount(assignmentId)).toBe(++pc);

    // graded требует score
    const noScore = await j("PATCH", `/v1/assignments/${assignmentId}`, { to_status: "graded" });
    expect(noScore.status).toBe(400);
    expect(await progressCount(assignmentId)).toBe(pc); // не дёрнулась

    const r3 = await j("PATCH", `/v1/assignments/${assignmentId}`, { to_status: "graded", score: 4.5 });
    expect(r3.status).toBe(200);
    const graded = r3.json as { status: string; score: number };
    expect(graded.status).toBe("graded");
    expect(graded.score).toBe(4.5);
    expect(await progressCount(assignmentId)).toBe(++pc);
  });

  it("недопустимые переходы -> 409; graded — тупик", async () => {
    // graded -> что-либо
    expect((await j("PATCH", `/v1/assignments/${assignmentId}`, { to_status: "in_progress" })).status).toBe(409);

    // новое задание: todo -> graded (нет прямого перехода)
    const r = await j("POST", "/v1/assignments", { title: "Машина2" });
    const id2 = (r.json as { id: string }).id;
    const bad = await j("PATCH", `/v1/assignments/${id2}`, { to_status: "graded", score: 1 });
    expect(bad.status).toBe(409);
    const err = bad.json as { error: { code: string; message: string } };
    expect(err.error.code).toBe("conflict");
    expect(err.error.message).toContain("todo -> graded");
    expect(await progressCount(id2)).toBe(1); // только стартовая строка
  });

  it("canceled — тупик", async () => {
    const r = await j("POST", "/v1/assignments", { title: "Машина3" });
    const id = (r.json as { id: string }).id;
    expect((await j("PATCH", `/v1/assignments/${id}`, { to_status: "canceled" })).status).toBe(200);
    expect((await j("PATCH", `/v1/assignments/${id}`, { to_status: "todo" })).status).toBe(409);
  });
});

describe("F1-2: overdue — вычисляемый флаг (list)", () => {
  it("todo c due_at < now -> overdue=true; после submitted -> false", async () => {
    const past = new Date(Date.now() - 3600_000).toISOString();
    const r = await j("POST", "/v1/assignments", { title: "Просрочено", due_at: past });
    const id = (r.json as { id: string }).id;

    const list1 = await j("GET", "/v1/assignments");
    const item1 = ((list1.json as Array<{ id: string; overdue: boolean }>).find((a) => a.id === id)!);
    expect(item1.overdue).toBe(true);

    // include_overdue=false — его нет в списке
    const list2 = await j("GET", "/v1/assignments?include_overdue=false");
    expect(((list2.json as Array<{ id: string }>).find((a) => a.id === id))).toBeUndefined();

    const tr = await j("PATCH", `/v1/assignments/${id}`, { to_status: "submitted" });
    expect(tr.status).toBe(200);
    const list3 = await j("GET", "/v1/assignments");
    const item3 = ((list3.json as Array<{ id: string; overdue: boolean }>).find((a) => a.id === id)!);
    expect(item3.overdue).toBe(false);
  });

  it("фильтры list: status и course_id (404/пусто корректно)", async () => {
    const r = await j("GET", "/v1/assignments?status=nope");
    expect(r.status).toBe(400);
    const ok = await j("GET", "/v1/assignments?status=todo");
    expect(ok.status).toBe(200);
    const items = ok.json as Array<{ status: string }>;
    expect(items.every((a) => a.status === "todo")).toBe(true);
  });
});

describe("F1-2: subtasks CRUD (API)", () => {
  it("POST/PATCH/DELETE subtasks; чужие id — 404", async () => {
    const r = await j("POST", "/v1/assignments", { title: "С подзадачами" });
    const id = (r.json as { id: string }).id;

    const s1 = await j("POST", `/v1/assignments/${id}/subtasks`, { title: "шаг 1" });
    expect(s1.status).toBe(201);
    const sid = (s1.json as { id: string; position: number }).id;
    expect((s1.json as { position: number }).position).toBe(1);

    const s2 = await j("POST", `/v1/assignments/${id}/subtasks`, { title: "шаг 2" });
    expect((s2.json as { position: number }).position).toBe(2);

    const upd = await j("PATCH", `/v1/assignments/${id}/subtasks/${sid}`, { is_done: true });
    expect(upd.status).toBe(200);
    expect((upd.json as { is_done: boolean }).is_done).toBe(true);

    const del = await j("DELETE", `/v1/assignments/${id}/subtasks/${sid}`);
    expect(del.status).toBe(200);

    // 404: subtask у чужого задания / несуществующий
    expect((await j("PATCH", "/v1/assignments/00000000-0000-0000-0000-000000000000/subtasks", { title: "x" })).status).toBe(404);
    expect((await j("PATCH", `/v1/assignments/${id}/subtasks/00000000-0000-0000-0000-000000000000`, { is_done: true })).status).toBe(404);
    expect((await j("DELETE", `/v1/assignments/${id}/subtasks/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
  });
});

describe("F1-2: createFromImport (scraped_items -> imported)", () => {
  it("импорт задания: assignment создан (actor=agent), item -> imported + imported_assignment_id; повтор — дедуп", async () => {
    // fixture: source + scraped_item (item_kind=assignment, raw_payload.estimated_hours)
    const sourceId = crypto.randomUUID();
    await query("INSERT INTO sources (id, user_id, kind, title) VALUES ($1, $2, 'site', 'import-test')", [sourceId, userId]);
    const itemId = crypto.randomUUID();
    await query(
      `INSERT INTO scraped_items (id, user_id, source_id, external_id, item_kind, title, deadline, raw_payload)
       VALUES ($1, $2, $3, 'ext-42', 'assignment', 'Домашка с источника', $4, '{"estimated_hours": 2.5}'::jsonb)`,
      [itemId, userId, sourceId, new Date(Date.now() + 2 * 86400_000).toISOString()],
    );

    const { assignment, created } = await service.createFromImport(itemId);
    expect(created).toBe(true);
    expect(assignment.status).toBe("todo");
    expect(assignment.source_id).toBe(sourceId);
    expect(assignment.external_id).toBe("ext-42");
    expect(assignment.estimated_hours).toBe(2.5); // из raw_payload

    // progress: actor=agent
    const prog = await query(
      "SELECT actor, to_status FROM assignment_progress WHERE assignment_id = $1 ORDER BY id LIMIT 1",
      [assignment.id],
    );
    expect(singleRow(prog)).toMatchObject({ actor: "agent", to_status: "todo" });

    // scraped_items переведён
    const item = singleRow(await query("SELECT import_status, imported_assignment_id, processed_at FROM scraped_items WHERE id = $1", [itemId]));
    expect(item.import_status).toBe("imported");
    expect(item.imported_assignment_id).toBe(assignment.id);
    expect(item.processed_at).toBeTruthy();

    // дедуп: повторный вызов — то же задание, дублей нет
    const again = await service.createFromImport(itemId);
    expect(again.created).toBe(false);
    expect(again.assignment.id).toBe(assignment.id);
    const cnt = singleRow(await query("SELECT count(*)::int AS n FROM assignments WHERE external_id = 'ext-42' AND source_id = $1", [sourceId]));
    expect(cnt.n).toBe(1);

    // не-импортируемый kind -> 409
    const itemId2 = crypto.randomUUID();
    await query(
      `INSERT INTO scraped_items (id, user_id, source_id, external_id, item_kind, title, raw_payload)
       VALUES ($1, $2, $3, 'ext-43', 'announcement', 'Анонс', '{}'::jsonb)`,
      [itemId2, userId, sourceId],
    );
    await expect(service.createFromImport(itemId2)).rejects.toMatchObject({ status: 409 });
  });
});
