/**
 * tests/integration/monitor.test.ts — F2-2 (интеграция, критерии 1–7):
 *  1. мок-источник (локальный HTTP) -> scraped_items с confidence и
 *     external_id; повторный обход — 0 новых строк, last_seen_at обновился;
 *  2. источник без ID на странице -> external_id = стабильный hashContent;
 *  3. confirm(import) -> задание + progress + scraped->imported;
 *     confirm(ignore) -> ignored; повторное решение -> 409;
 *  4. автоимпорт: 0.85 -> очередь подтверждений (notifications pending),
 *     0.95 при auto_import=true -> сразу в assignments;
 *  5. schedule_event при подтверждении -> слоты + материализованные
 *     экземпляры (calendar_events slot_id);
 *  6. источник молчит 3 интервала (обход падает) -> алерт:
 *     agent_actions 'source_silent_alert' + notifications;
 *  7. креденшелы: в БД только шифртекст (AES-GCM), fetch использует
 *     расшифрованные (Basic + Cookie).
 *
 * LLM — мок-сервер (OpenAI-compatible), источник — локальный HTTP-сервер;
 * реальный сервер стартует через startServer (cfg.llmExtraction -> мок).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as httpCreateServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppHandle } from "../../src/server.js";
import { startServer } from "../../src/server.js";
import { createScheduler } from "../../src/workers/scheduler.js";
import type { WorkerRuntime } from "../../src/workers/runtime.js";
import { bootstrap } from "../../src/core/bootstrap.js";
import { closePool, getPool } from "../../src/db/pool.js";
import { query, singleRow, testPool } from "./helpers.js";
import { testConfig } from "./config.js";
import type { AppConfig } from "../../src/config.js";
import { hashContent } from "../../src/services/monitoring/hash.js";

let cfg: AppConfig = testConfig();
const TOKEN = cfg.personalToken;
let app: AppHandle;
let scheduler: WorkerRuntime;
let base = "";
let userId = "";
let agentId = "";
let llmServer: Server;
let sourceServer: Server;
let sourceUrl = "";
let llmContent = "[]";
let sourceFail = false;
let authRequired = false;
let lastSourceHeaders: Record<string, string | string[] | undefined> = {};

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

async function sourceRow(sourceId: string) {
  const res = await query("SELECT * FROM sources WHERE id = $1", [sourceId]);
  return res.rows[0] as { id: string; last_checked_at: Date; last_status: string | null; last_seen?: unknown } | undefined;
}

beforeAll(async () => {
  // мок-LLM: OpenAI-compatible, ответ управляется llmContent
  const llmLocal = httpCreateServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          model: "mock-model",
          choices: [{ index: 0, message: { role: "assistant", content: llmContent }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((r) => llmLocal.listen(0, "127.0.0.1", () => r()));
  const llmPort = (llmLocal.address() as AddressInfo).port;
  llmServer = llmLocal;

  // мок-источник: 200 с HTML; sourceFail -> 500; authRequired -> валидация
  // Basic + Cookie (критерий №7: fetch использует расшифрованные креденшелы)
  const srcLocal = httpCreateServer((req, res) => {
    lastSourceHeaders = req.headers;
    if (sourceFail) {
      res.writeHead(500);
      res.end("boom");
      return;
    }
    if (authRequired) {
      const basic = "Basic " + Buffer.from("bot:s3cret").toString("base64");
      if (req.headers.authorization !== basic || req.headers.cookie !== "session=test123") {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>департамент: новости и задания</body></html>");
  });
  await new Promise<void>((r) => srcLocal.listen(0, "127.0.0.1", () => r()));
  sourceUrl = `http://127.0.0.1:${(srcLocal.address() as AddressInfo).port}`;
  sourceServer = srcLocal;

  // реальный сервер: LLM-профиль extraction -> мок (остальное — testConfig)
  cfg = testConfig({
    llmExtraction: { ...testConfig().llmExtraction, baseUrl: `http://127.0.0.1:${llmPort}/v1` },
  });
  getPool();
  await query("TRUNCATE users CASCADE");
  const bs = await bootstrap(cfg);
  userId = bs.userId;
  agentId = bs.agentId;
  app = await startServer(cfg, 0, () => {});
  base = `http://127.0.0.1:${app.port}`;
  // in-process scheduler для полного monitor-цикла (критерий №6:
  // alertSilentSources живёт в runForAgent, а не в ручном check)
  scheduler = createScheduler(cfg);
}, 120_000);

afterAll(async () => {
  scheduler?.stop();
  await app.close();
  await new Promise<void>((r) => llmServer.close(() => r()));
  await new Promise<void>((r) => sourceServer.close(() => r()));
  await query("TRUNCATE users CASCADE");
  await testPool.end();
  await closePool();
});

async function createSource(title: string): Promise<string> {
  const r = await j("POST", "/v1/sources", { kind: "site", title, url: sourceUrl, check_interval: 1 });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id;
}

async function checkSource(sourceId: string) {
  return j("POST", `/v1/sources/${sourceId}/check`);
}

async function scrapedCount(sourceId: string): Promise<number> {
  const res = await query("SELECT count(*)::int AS n FROM scraped_items WHERE source_id = $1", [sourceId]);
  return singleRow(res).n as number;
}

describe("F2-2: мониторинг (мок-источник + мок-LLM)", () => {
  it("(1) обход: элементы в scraped_items с confidence/external_id; повтор — 0 новых, last_seen_at обновлён", async () => {
    llmContent = JSON.stringify([
      { item_kind: "assignment", title: "ДЗ по матанализу", external_id: "hw-42", deadline: "2026-12-10T00:00:00Z", course_hint: "Матанализ", confidence: 0.85 },
      { item_kind: "announcement", title: "Семестр: расписание сессии", confidence: 0.99 },
    ]);
    const sourceId = await createSource("Кафедра");
    const r = await checkSource(sourceId);
    expect(r.status).toBe(200);
    expect((r.json as { status: string; items_found: number }).status).toBe("ok");
    expect((r.json as { items_found: number }).items_found).toBe(2);

    const rows = await query(
      "SELECT external_id, item_kind, title, extraction_confidence, import_status FROM scraped_items WHERE source_id = $1 ORDER BY external_id",
      [sourceId],
    );
    expect(rows.rows).toHaveLength(2);
    const hw = rows.rows.find((x) => x.external_id === "hw-42")!;
    expect(hw.item_kind).toBe("assignment");
    expect(hw.title).toBe("ДЗ по матанализу");
    expect(hw.extraction_confidence).toBe("0.85"); // numeric -> string (pg)
    expect(hw.import_status).toBe("new");

    // оба новых элемента -> очередь подтверждений (notifications pending)
    const queued = await query("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND status = 'pending' AND payload->>'type' = 'scraped_item'", [userId]);
    expect(singleRow(queued).n).toBe(2);

    // web-очередь: GET /v1/scraped
    const q = await j("GET", "/v1/scraped");
    expect(q.status).toBe(200);
    expect((q.json as Array<{ title: string }>).map((x) => x.title)).toContain("ДЗ по матанализу");

    // повторный обход: 0 новых строк, last_seen_at обновился
    const before = await query("SELECT max(last_seen_at) AS t FROM scraped_items WHERE source_id = $1", [sourceId]);
    await new Promise((r) => setTimeout(r, 20));
    const r2 = await checkSource(sourceId);
    expect(r2.status).toBe(200);
    expect((r2.json as { items_found: number }).items_found).toBe(0);
    expect(await scrapedCount(sourceId)).toBe(2);
    const after = await query("SELECT max(last_seen_at) AS t FROM scraped_items WHERE source_id = $1", [sourceId]);
    expect((after.rows[0]!.t as Date).getTime()).toBeGreaterThan((before.rows[0]!.t as Date).getTime());
  });

  it("(2) без ID на странице: external_id = стабильный hashContent (два раза одинаково)", async () => {
    llmContent = JSON.stringify([{ item_kind: "assignment", title: "Лаба №3 по физике", confidence: 0.5, body: "Лаба номер три по физике" }]);
    const sourceId = await createSource("LMS без ID");
    const r = await checkSource(sourceId);
    expect(r.status).toBe(200);
    expect((r.json as { items_found: number }).items_found).toBe(1);
    const expectedId = hashContent("Лаба номер три по физике");
    const row = await query("SELECT external_id FROM scraped_items WHERE source_id = $1", [sourceId]);
    expect(row.rows[0]!.external_id).toBe(expectedId);
    // повторный обход: дедуп по хэшу, 0 новых
    const r2 = await checkSource(sourceId);
    expect((r2.json as { items_found: number }).items_found).toBe(0);
    expect(await scrapedCount(sourceId)).toBe(1);
    const row2 = await query("SELECT external_id FROM scraped_items WHERE source_id = $1", [sourceId]);
    expect(row2.rows[0]!.external_id).toBe(expectedId);
  });

  it("(3) confirm(import) -> задание + progress + imported; confirm(ignore) -> ignored; повтор -> 409", async () => {
    const hw = await query("SELECT id FROM scraped_items WHERE external_id = 'hw-42'");
    const itemId = (hw.rows[0] as { id: string }).id;
    const r = await j("POST", `/v1/scraped/${itemId}`, { decision: "import" });
    expect(r.status).toBe(200);
    const res = r.json as { action: string; assignmentId: string };
    expect(res.action).toBe("imported");
    expect(res.assignmentId).toBeTruthy();

    // задание создано (F1-2 createFromImport: todo + progress actor=agent)
    const a = await query("SELECT title, status FROM assignments WHERE id = $1", [res.assignmentId]);
    expect(a.rows[0]!.title).toBe("ДЗ по матанализу");
    expect(a.rows[0]!.status).toBe("todo");
    const prog = await query("SELECT count(*)::int AS n FROM assignment_progress WHERE assignment_id = $1 AND actor = 'agent'", [res.assignmentId]);
    expect(singleRow(prog).n).toBeGreaterThanOrEqual(1);

    // scraped_items -> imported
    const si = await query("SELECT import_status, imported_assignment_id FROM scraped_items WHERE id = $1", [itemId]);
    expect(si.rows[0]!.import_status).toBe("imported");
    expect(si.rows[0]!.imported_assignment_id).toBe(res.assignmentId);

    // ignore: announcement
    const ann = await query("SELECT id FROM scraped_items WHERE title = 'Семестр: расписание сессии'");
    const annId = (ann.rows[0] as { id: string }).id;
    const r2 = await j("POST", `/v1/scraped/${annId}`, { decision: "ignore" });
    expect(r2.status).toBe(200);
    expect((r2.json as { action: string }).action).toBe("ignored");
    const si2 = await query("SELECT import_status FROM scraped_items WHERE id = $1", [annId]);
    expect(si2.rows[0]!.import_status).toBe("ignored");

    // повторное решение — 409 (идемпотентность)
    const r3 = await j("POST", `/v1/scraped/${itemId}`, { decision: "ignore" });
    expect(r3.status).toBe(409);
    // чужой/несуществующий id — 404
    const r4 = await j("POST", "/v1/scraped/00000000-0000-4000-8000-000000000000", { decision: "import" });
    expect(r4.status).toBe(404);
  });

  it("(4) автоимпорт: 0.85 -> очередь, 0.95 при auto_import=true -> сразу в assignments", async () => {
    await query("UPDATE agent_features SET settings = '{\"auto_import\": true}'::jsonb WHERE agent_id = $1 AND feature_key = 'monitoring'", [agentId]);
    llmContent = JSON.stringify([
      { item_kind: "assignment", title: "Авто-ДЗ (высокая уверенность)", external_id: "auto-1", deadline: "2026-12-20T00:00:00Z", confidence: 0.95 },
      { item_kind: "assignment", title: "ДЗ в очередь (низкая уверенность)", external_id: "queue-1", deadline: "2026-12-21T00:00:00Z", confidence: 0.85 },
    ]);
    const sourceId = await createSource("Автоимпорт");
    const r = await checkSource(sourceId);
    expect(r.status).toBe(200);
    expect((r.json as { items_found: number }).items_found).toBe(2);

    // 0.95: автоимпорт (imported + задание, без действия пользователя)
    const auto = await query("SELECT import_status, imported_assignment_id FROM scraped_items WHERE external_id = 'auto-1'");
    expect(auto.rows[0]!.import_status).toBe("imported");
    const a = await query("SELECT count(*)::int AS n FROM assignments WHERE id = $1", [auto.rows[0]!.imported_assignment_id]);
    expect(singleRow(a).n).toBe(1);
    const auditAuto = await query("SELECT count(*)::int AS n FROM agent_actions WHERE action = 'auto_import' AND payload->>'external_id' = 'auto-1'");
    expect(singleRow(auditAuto).n).toBe(1);

    // 0.85: ниже порога 0.9 -> остаётся 'new' + в очереди подтверждений
    const q = await query("SELECT import_status FROM scraped_items WHERE external_id = 'queue-1'");
    expect(q.rows[0]!.import_status).toBe("new");
    const queued = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND status = 'pending' AND payload->>'type' = 'scraped_item' AND payload->>'external_id' = 'queue-1'",
      [userId],
    );
    expect(singleRow(queued).n).toBe(1);
  });

  it("(5) schedule_event: подтверждение -> слоты + материализованные экземпляры", async () => {
    llmContent = JSON.stringify([
      {
        item_kind: "schedule_event",
        title: "Лекция: матанализ",
        course_hint: "Матанализ",
        week_pattern: { weekdays: [1, 3], start_time: "10:00", end_time: "11:30", location: "ауд. 101" },
        confidence: 0.97,
      },
    ]);
    const sourceId = await createSource("Расписание");
    const r = await checkSource(sourceId);
    expect(r.status).toBe(200);
    // schedule_event никогда не автоимпортируется (подтверждение обязательно)
    const item = await query("SELECT id, import_status FROM scraped_items WHERE source_id = $1", [sourceId]);
    expect(item.rows[0]!.import_status).toBe("new");

    const r2 = await j("POST", `/v1/scraped/${item.rows[0]!.id}`, { decision: "import" });
    expect(r2.status).toBe(200);
    const res = r2.json as { action: string; slotIds: string[] };
    expect(res.action).toBe("imported");
    expect(res.slotIds).toHaveLength(2); // weekdays [1, 3]

    const slots = await query(
      "SELECT s.weekday, s.start_time, s.end_time, c.name FROM schedule_slots s JOIN courses c ON c.id = s.course_id WHERE s.id = ANY($1::uuid[]) ORDER BY s.weekday",
      [res.slotIds],
    );
    expect(slots.rows).toHaveLength(2);
    expect(slots.rows.map((x) => x.weekday).sort()).toEqual([1, 3]);
    expect(slots.rows[0]!.name).toBe("Матанализ");

    // материализованные экземпляры (Reconciler): calendar_events c slot_id
    const inst = await query(
      "SELECT count(*)::int AS n FROM calendar_events WHERE user_id = $1 AND slot_id = ANY($2::uuid[])",
      [userId, res.slotIds],
    );
    expect(singleRow(inst).n).toBeGreaterThan(0);

    // повторное подтверждение — безопасно (дублей слотов нет)
    const r3 = await j("POST", `/v1/scraped/${item.rows[0]!.id}`, { decision: "import" });
    expect(r3.status).toBe(409); // элемент уже processed
    const slots2 = await query(
      "SELECT count(*)::int AS n FROM schedule_slots s JOIN courses c ON c.id = s.course_id WHERE c.name = 'Матанализ' AND s.start_time::text LIKE '10:00%'",
    );
    expect(singleRow(slots2).n).toBe(2);
  });

  it("(6) молчание 3 интервала: обход падает -> agent_actions + notifications (алерт)", async () => {
    llmContent = JSON.stringify([]);
    const sourceId = await createSource("Молчуный");
    // последний УСПЕШНЫЙ обход 4 часа назад (3 интервала по 1 ч уже прошли)
    await query("UPDATE sources SET last_checked_at = now() - interval '4 hours', last_status = 'error: previous' WHERE id = $1", [sourceId]);
    sourceFail = true; // источник отвечает 500

    // ручной обход: ошибка (run status='error', 502 из API)
    const r = await checkSource(sourceId);
    expect(r.status).toBe(502);
    expect((r.json as { status: string }).status).toBe("error");
    const s = await sourceRow(sourceId);
    expect(s!.last_status).toContain("error");
    // last_checked_at при сбое НЕ обновляется (источник остаётся due)
    const runs = await query("SELECT status, log FROM agent_runs WHERE source_id = $1 AND run_kind = 'monitor' ORDER BY id DESC LIMIT 1", [sourceId]);
    expect(runs.rows[0]!.status).toBe("error");

    // полный monitor-цикл (in-process tick): молчащий источник -> алерт
    const tick = await scheduler.tick("monitor");
    expect(tick.started).toBe(true);
    const silent = await query(
      "SELECT count(*)::int AS n FROM agent_actions WHERE action = 'source_silent_alert' AND entity_id = $1::uuid",
      [sourceId],
    );
    expect(singleRow(silent).n).toBe(1);
    const notifs = await query(
      "SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND status = 'pending' AND payload->>'type' = 'source_silent'",
      [userId],
    );
    expect(singleRow(notifs).n).toBe(1);
    const tickRuns = await query(
      "SELECT log FROM agent_runs WHERE run_kind = 'monitor' ORDER BY id DESC LIMIT 1",
    );
    expect(String(tickRuns.rows[0]!.log)).toContain("silent sources: 1");
    sourceFail = false;
  });

  it("(7) креденшелы: в БД только шифртекст; fetch использует расшифрованные (Basic + Cookie)", async () => {
    const sourceId = await createSource("Закрытый LMS");
    const cr = await j("POST", `/v1/sources/${sourceId}/credentials`, { login: "bot", secret: "s3cret", cookie: "session=test123" });
    expect(cr.status).toBe(200);
    expect(cr.json).toEqual({ ok: true, has_credentials: true });

    // в БД: шифртекст (AES-GCM nonce||ct), НЕ plaintext; login — текст
    const cred = await query("SELECT login, secret_enc, cookie_blob FROM source_credentials WHERE source_id = $1", [sourceId]);
    expect(cred.rows[0]!.login).toBe("bot");
    const secretEnc = (cred.rows[0]!.secret_enc as Buffer).toString("base64");
    const cookieEnc = (cred.rows[0]!.cookie_blob as Buffer).toString("base64");
    expect(secretEnc.length).toBeGreaterThan(0);
    expect(cookieEnc.length).toBeGreaterThan(0);
    expect(secretEnc).not.toContain(Buffer.from("s3cret").toString("base64"));
    expect(cookieEnc).not.toContain(Buffer.from("session=test123").toString("base64"));

    // источник требует Basic + Cookie: fetch обязан прислать расшифрованные
    authRequired = true;
    llmContent = JSON.stringify([{ item_kind: "assignment", title: "ДЗ из закрытого LMS", external_id: "closed-1", confidence: 0.6 }]);
    const r = await checkSource(sourceId);
    expect(r.status).toBe(200);
    expect((r.json as { status: string }).status).toBe("ok");
    expect(lastSourceHeaders.authorization).toBe("Basic " + Buffer.from("bot:s3cret").toString("base64"));
    expect(lastSourceHeaders.cookie).toBe("session=test123");
    authRequired = false;
  });
});
