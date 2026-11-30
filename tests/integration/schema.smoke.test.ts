/**
 * schema.smoke.test.ts — F0-1: проверка целевой схемы v1 (0001_init).
 *
 * Предусловие: ЧИСТАЯ база postgres:16, миграция накатана одной командой
 * (`npm run migrate`). Покрывает критерии приёмки F0-1:
 *   1) каталог: 28 таблиц + 2 представления;
 *   2) enum'ы — ровно целевые значения (assignment_status БЕЗ 'overdue');
 *   3) уникальные ключи идемпотентности: (source_id, external_id),
 *      (slot_id, starts_at) — upsert проходит, дубль отклоняется,
 *      (user_id, digest_date) — DO NOTHING;
 *   4) §2.1 построчно: снят UNIQUE assignments(source_id, external_id),
 *      нет rrule (slots/calendar_events), нет focus_score, нет material_chunks,
 *      есть users.telegram_user_id / assignments.estimated_hours;
 *   5) v_course_progress считает overdue вычислением (не статусом).
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createTestUser,
  dropTestUser,
  isUniqueViolation,
  query,
  singleRow,
  testPool,
} from "./helpers.js";

afterAll(async () => {
  await testPool.end();
});

const EXPECTED_TABLES = new Set([
  "users", "features", "agents", "agent_features", "notification_settings",
  "semesters", "courses", "schedule_slots", "schedule_exceptions",
  "sources", "source_credentials",
  "assignments", "subtasks", "assignment_progress",
  "calendar_events",
  "day_capacity", "study_plans", "study_plan_items", "study_sessions",
  "reminders", "notifications", "daily_digests",
  "review_items", "review_logs", "materials", "scraped_items",
  "agent_runs", "agent_actions",
]);

async function tableNames(): Promise<string[]> {
  const res = await query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  );
  // schema_migrations — реестр загрузчика миграций (инфраструктура, не доменная схема)
  return res.rows.map((r) => r.table_name as string).filter((t) => t !== "schema_migrations");
}

async function enumValues(type: string): Promise<string[]> {
  const res = await query("SELECT enumlabel FROM pg_enum WHERE enumtypid = $1::regtype ORDER BY enumsortorder", [type]);
  return res.rows.map((r) => r.enumlabel as string);
}

async function columnsOf(table: string): Promise<Set<string>> {
  const res = await query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1", [table]);
  return new Set(res.rows.map((r) => r.column_name as string));
}

describe("каталог схемы (28 таблиц + 2 представления)", () => {
  it("существуют ровно 28 целевых таблиц", async () => {
    const tables = await tableNames();
    const found = new Set(tables);
    const missing = [...EXPECTED_TABLES].filter((t) => !found.has(t));
    const extra = tables.filter((t) => !EXPECTED_TABLES.has(t));
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  it("material_chunks удалена (ADR-009)", async () => {
    const tables = await tableNames();
    expect(tables).not.toContain("material_chunks");
  });

  it("существуют 2 представления v_today_agenda и v_course_progress", async () => {
    const res = await query(
      "SELECT table_name FROM information_schema.views WHERE table_schema = 'public'",
    );
    const views = new Set(res.rows.map((r) => r.table_name as string));
    expect(views.has("v_today_agenda")).toBe(true);
    expect(views.has("v_course_progress")).toBe(true);
  });

  it("pgcrypto/pg_trgm не создаются расширениями миграции", async () => {
    const res = await query(
      "SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto','pg_trgm')",
    );
    // допустимо, если расширение уже было в кластере до миграции,
    // но на чистой БД из образа postgres:16 — его нет
    expect(res.rows.map((r) => r.extname as string)).toEqual([]);
  });
});

describe("enum'ы — ровно целевые значения (§2.1)", () => {
  it("assignment_status: todo/in_progress/submitted/done/graded/canceled, БЕЗ 'overdue'", async () => {
    expect(await enumValues("assignment_status")).toEqual([
      "todo", "in_progress", "submitted", "done", "graded", "canceled",
    ]);
  });

  it("reminder_channel: telegram/webchat", async () => {
    expect(await enumValues("reminder_channel")).toEqual(["telegram", "webchat"]);
  });

  it("event_status: planned/canceled/moved", async () => {
    expect(await enumValues("event_status")).toEqual(["planned", "canceled", "moved"]);
  });

  it("import_status: new/imported/ignored/failed", async () => {
    expect(await enumValues("import_status")).toEqual(["new", "imported", "ignored", "failed"]);
  });

  it("digest_status: pending/sent/failed", async () => {
    expect(await enumValues("digest_status")).toEqual(["pending", "sent", "failed"]);
  });
});

describe("колонки по diff §2.1 (построчно)", () => {
  it("users.telegram_user_id существует (п.11)", async () => {
    const cols = await columnsOf("users");
    expect(cols.has("telegram_user_id")).toBe(true);
  });

  it("assignments.estimated_hours существует (п.4)", async () => {
    const cols = await columnsOf("assignments");
    expect(cols.has("estimated_hours")).toBe(true);
  });

  it("schedule_slots: rrule удалён (п.6)", async () => {
    const cols = await columnsOf("schedule_slots");
    expect(cols.has("rrule")).toBe(false);
  });

  it("calendar_events: rrule удалён, есть slot_id и status (п.7)", async () => {
    const cols = await columnsOf("calendar_events");
    expect(cols.has("rrule")).toBe(false);
    expect(cols.has("slot_id")).toBe(true);
    expect(cols.has("status")).toBe(true);
  });

  it("study_sessions: focus_score удалён (п.8)", async () => {
    const cols = await columnsOf("study_sessions");
    expect(cols.has("focus_score")).toBe(false);
  });

  it("telegram_user_id уникален", async () => {
    const u1 = await createTestUser();
    try {
      const chatId = 999000123;
      await query("UPDATE users SET telegram_user_id = $2 WHERE id = $1", [u1.id, chatId]);
      let dup: unknown;
      try {
        const u2 = await createTestUser();
        await query("UPDATE users SET telegram_user_id = $2 WHERE id = $1", [u2.id, chatId]);
      } catch (err) {
        dup = err;
        await query("DELETE FROM users WHERE telegram_user_id = $1", [chatId]);
        // u2 удалён каскадом выше; убираем u1 тоже
      }
      expect(isUniqueViolation(dup)).toBe(true);
    } finally {
      await query("DELETE FROM users WHERE id = $1", [u1.id]);
    }
  });
});

describe("уникальные ключи идемпотентности (§2.3, §3.3.1)", () => {
  it("scraped_items: UNIQUE (source_id, external_id) отклоняет дубль", async () => {
    const user = await createTestUser();
    try {
      const sourceId = randomUUID();
      await query(
        "INSERT INTO sources (id, user_id, kind, title) VALUES ($1, $2, 'site', 'src')",
        [sourceId, user.id],
      );
      await query(
        `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload)
         VALUES ($1, $2, 'ext-1', 'assignment', 't', '{}'::jsonb)`,
        [user.id, sourceId],
      );
      let dup: unknown;
      try {
        await query(
          `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload)
           VALUES ($1, $2, 'ext-1', 'deadline', 't2', '{}'::jsonb)`,
          [user.id, sourceId],
        );
      } catch (err) {
        dup = err;
      }
      expect(isUniqueViolation(dup)).toBe(true);
    } finally {
      await dropTestUser(user.id);
    }
  });

  it("scraped_items: повторный обход — UPSERT по (source_id, external_id), new-статус не сбрасывается", async () => {
    const user = await createTestUser();
    try {
      const sourceId = randomUUID();
      await query(
        "INSERT INTO sources (id, user_id, kind, title) VALUES ($1, $2, 'site', 'src')",
        [sourceId, user.id],
      );
      await query(
        `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload, import_status)
         VALUES ($1, $2, 'ext-up', 'assignment', 't', '{}'::jsonb, 'imported')`,
        [user.id, sourceId],
      );
      // Повторный обход: тот же external_id — одна строка, last_seen_at обновился,
      // import_status остаётся 'imported'.
      await new Promise((r) => setTimeout(r, 5));
      await query(
        `INSERT INTO scraped_items (user_id, source_id, external_id, item_kind, title, raw_payload)
         VALUES ($1, $2, 'ext-up', 'assignment', 't2', '{}'::jsonb)
         ON CONFLICT (source_id, external_id)
         DO UPDATE SET last_seen_at = now(), raw_payload = EXCLUDED.raw_payload, title = EXCLUDED.title`,
        [user.id, sourceId],
      );
      const cnt = await query(
        "SELECT count(*)::int AS n FROM scraped_items WHERE source_id = $1",
        [sourceId],
      );
      const row = await query(
        "SELECT import_status, title FROM scraped_items WHERE source_id = $1",
        [sourceId],
      );
      expect(singleRow(cnt).n).toBe(1);
      expect(singleRow(row).import_status).toBe("imported");
      expect(singleRow(row).title).toBe("t2");
    } finally {
      await dropTestUser(user.id);
    }
  });

  it("calendar_events: UNIQUE (slot_id, starts_at) — повторный upsert проходит, дубль отклоняется", async () => {
    const user = await createTestUser();
    try {
      const courseId = randomUUID();
      const slotId = randomUUID();
      await query(
        "INSERT INTO courses (id, user_id, name) VALUES ($1, $2, 'c')",
        [courseId, user.id],
      );
      await query(
        `INSERT INTO schedule_slots (id, course_id, weekday, start_time, end_time, valid_from)
         VALUES ($1, $2, 1, '10:00', '11:30', '2026-01-05')`,
        [slotId, courseId],
      );
      const startsAt = "2026-01-05T10:00:00+03:00";
      const endsAt = "2026-01-05T11:30:00+03:00";
      // Материализация: два одинаковых прогона Reconciler.
      const upsert = `
        INSERT INTO calendar_events (user_id, course_id, kind, origin, title, starts_at, ends_at, slot_id, status)
        VALUES ($1, $2, 'class', 'agent', 'c (lecture)', $3, $5, $4, 'planned')
        ON CONFLICT (slot_id, starts_at) DO UPDATE SET title = EXCLUDED.title`;
      await query(upsert, [user.id, courseId, startsAt, slotId, endsAt]);
      await query(upsert, [user.id, courseId, startsAt, slotId, endsAt]);
      const afterUpserts = await query(
        "SELECT count(*)::int AS n FROM calendar_events WHERE slot_id = $1",
        [slotId],
      );
      expect(singleRow(afterUpserts).n).toBe(1);
      // Дубль тем же (slot_id, starts_at), но не через upsert → нарушение.
      let dup: unknown;
      try {
        await query(
          `INSERT INTO calendar_events (user_id, course_id, kind, origin, title, starts_at, slot_id, status)
           VALUES ($1, $2, 'class', 'agent', 'dup', $3, $4, 'planned')`,
          [user.id, courseId, startsAt, slotId],
        );
      } catch (err) {
        dup = err;
      }
      expect(isUniqueViolation(dup)).toBe(true);
    } finally {
      await dropTestUser(user.id);
    }
  });

  it("daily_digests: UNIQUE (user_id, digest_date) — повторная генерация того же дня невозможна", async () => {
    const user = await createTestUser();
    try {
      const insert = `
        INSERT INTO daily_digests (user_id, digest_date, payload, status)
        VALUES ($1, $2, '{}'::jsonb, 'pending')
        ON CONFLICT (user_id, digest_date) DO NOTHING`;
      await query(insert, [user.id, "2026-01-05"]);
      await query(insert, [user.id, "2026-01-05"]);
      const res = await query(
        "SELECT count(*)::int AS n FROM daily_digests WHERE user_id = $1 AND digest_date = $2",
        [user.id, "2026-01-05"],
      );
      expect(singleRow(res).n).toBe(1);
    } finally {
      await dropTestUser(user.id);
    }
  });
});

describe("assignments: UNIQUE (source_id, external_id) снят (§2.1 п.4)", () => {
  it("две записи с одинаковыми source_id и external_id допускаются", async () => {
    const user = await createTestUser();
    try {
      const sourceId = randomUUID();
      await query(
        "INSERT INTO sources (id, user_id, kind, title) VALUES ($1, $2, 'lms', 'src')",
        [sourceId, user.id],
      );
      for (const t of ["a1", "a2"]) {
        await query(
          "INSERT INTO assignments (user_id, source_id, external_id, title) VALUES ($1, $2, 'ext-42', $3)",
          [user.id, sourceId, t],
        );
      }
      const res = await query(
        "SELECT count(*)::int AS n FROM assignments WHERE source_id = $1 AND external_id = 'ext-42'",
        [sourceId],
      );
      expect(singleRow(res).n).toBe(2);
    } finally {
      await dropTestUser(user.id);
    }
  });
});

describe("v_course_progress: overdue — вычисление, а не статус (ADR-003)", () => {
  it("считает просроченные по (due_at < now() AND status IN ('todo','in_progress'))", async () => {
    const user = await createTestUser();
    try {
      const courseId = randomUUID();
      await query("INSERT INTO courses (id, user_id, name) VALUES ($1, $2, 'курс')", [courseId, user.id]);
      // 1) просрочено: due_at в прошлом, status 'todo'
      await query(
        `INSERT INTO assignments (user_id, course_id, title, due_at, status)
         VALUES ($1, $2, 'просрочено', now() - interval '1 hour', 'todo')`,
        [user.id, courseId],
      );
      // 2) в работе и просрочено — тоже считается
      await query(
        `INSERT INTO assignments (user_id, course_id, title, due_at, status)
         VALUES ($1, $2, 'в работе просрочено', now() - interval '2 hours', 'in_progress')`,
        [user.id, courseId],
      );
      // 3) сдано с прошлым дедлайном — НЕ просрочено
      await query(
        `INSERT INTO assignments (user_id, course_id, title, due_at, status)
         VALUES ($1, $2, 'сдано', now() - interval '3 hours', 'submitted')`,
        [user.id, courseId],
      );
      // 4) будущий дедлайн — не просрочено
      await query(
        `INSERT INTO assignments (user_id, course_id, title, due_at, status)
         VALUES ($1, $2, 'впереди', now() + interval '1 day', 'todo')`,
        [user.id, courseId],
      );
      const res = await query(
        `SELECT total_assignments::int, overdue_assignments::int, done_assignments::int
         FROM v_course_progress WHERE course_id = $1`,
        [courseId],
      );
      const prog = singleRow(res);
      expect(prog.total_assignments).toBe(4);
      expect(prog.overdue_assignments).toBe(2);
      expect(prog.done_assignments).toBe(1);
    } finally {
      await dropTestUser(user.id);
    }
  });
});
