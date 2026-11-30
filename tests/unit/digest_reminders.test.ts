/**
 * tests/unit/digest_reminders.test.ts — F2-4, чистые функции:
 *  - parseIntervalMs: интервал PG -> ms;
 *  - shiftForQuietHours: тихие часы (overnight-окна, TZ, границы);
 *  - nextRruleOccurrence: FREQ=DAILY|WEEKLY (+INTERVAL), DST, ошибки;
 *  - decideReminderStep: политика повторов (backoff 5/15/45, 3 попытки);
 *  - templateDigestText / assembleDigestPayload / buildDigestLlmPrompt:
 *    детерминированность (идемпотентность payload, критерий F2-4).
 * БД не требуется.
 */
import { describe, expect, it } from "vitest";
import {
  decideReminderStep,
  nextRruleOccurrence,
  parseIntervalMs,
  shiftForQuietHours,
} from "../../src/services/reminders.js";
import { assembleDigestPayload, buildDigestLlmPrompt, templateDigestText } from "../../src/services/digest.js";
import type { AgendaItem } from "../../src/services/calendar.js";

function agendaFixture(): AgendaItem[] {
  const mk = (partial: Partial<AgendaItem> & { kind: string; title: string }): AgendaItem => ({
    starts_at: "2026-11-30T08:00:00.000Z",
    ends_at: null,
    location: null,
    overdue: false,
    all_day: false,
    source_id: "src",
    ...partial,
  });
  return [
    mk({ kind: "class", title: "Матанализ (lecture)" }),
    mk({ kind: "class", title: "Физика (seminar)" }),
    mk({ kind: "deadline", title: "ДЗ по матану", overdue: true }),
    mk({ kind: "deadline", title: "Отчёт" }),
    mk({ kind: "study_block", title: "Подготовка к экзамену" }),
  ];
}

describe("parseIntervalMs", () => {
  it("еденицы PG: day/hour/minute/second", () => {
    expect(parseIntervalMs("1 day")).toBe(86_400_000);
    expect(parseIntervalMs("3 hours")).toBe(10_800_000);
    expect(parseIntervalMs("90 minutes")).toBe(5_400_000);
    expect(parseIntervalMs("30 seconds")).toBe(30_000);
  });
  it("комбинации и сокращения", () => {
    expect(parseIntervalMs("1 day 2 hours")).toBe(86_400_000 + 7_200_000);
    expect(parseIntervalMs("2h 30m")).toBe(7_200_000 + 1_800_000);
    expect(parseIntervalMs("90s")).toBe(90_000);
  });
  it("не-интервал -> бросает", () => {
    expect(() => parseIntervalMs("")).toThrow();
    expect(() => parseIntervalMs("abc")).toThrow();
    expect(() => parseIntervalMs("P1D")).toThrow();
  });
});

describe("shiftForQuietHours", () => {
  const tz = "UTC";
  it("null/пустое окно -> null", () => {
    const d = new Date("2026-11-30T15:00:00Z");
    expect(shiftForQuietHours(d, tz, null)).toBeNull();
    expect(shiftForQuietHours(d, tz, [7, 7])).toBeNull();
  });
  it("дневное окно: внутри -> конец того же дня; вне -> null", () => {
    expect(shiftForQuietHours(new Date("2026-11-30T15:00:00Z"), tz, [12, 18])?.toISOString()).toBe(
      "2026-11-30T18:00:00.000Z",
    );
    expect(shiftForQuietHours(new Date("2026-11-30T11:59:00Z"), tz, [12, 18])).toBeNull();
    expect(shiftForQuietHours(new Date("2026-11-30T18:00:00Z"), tz, [12, 18])).toBeNull();
  });
  it("overnight [23,7): после 23 -> 07:00 следующего дня; до 07 -> 07:00 того же дня", () => {
    expect(shiftForQuietHours(new Date("2026-11-30T23:30:00Z"), tz, [23, 7])?.toISOString()).toBe(
      "2026-12-01T07:00:00.000Z",
    );
    expect(shiftForQuietHours(new Date("2026-11-30T05:00:00Z"), tz, [23, 7])?.toISOString()).toBe(
      "2026-11-30T07:00:00.000Z",
    );
    expect(shiftForQuietHours(new Date("2026-11-30T12:00:00Z"), tz, [23, 7])).toBeNull();
    expect(shiftForQuietHours(new Date("2026-11-30T22:59:00Z"), tz, [23, 7])).toBeNull();
  });
  it("границы считаются в TZ пользователя, а не UTC", () => {
    // 20:00Z = 23:00 MSK (UTC+3) -> внутри [23,7) -> 07:00 MSK следующего дня = 04:00Z
    expect(shiftForQuietHours(new Date("2026-11-30T20:00:00Z"), "Europe/Moscow", [23, 7])?.toISOString()).toBe(
      "2026-12-01T04:00:00.000Z",
    );
    // 17:00Z = 20:00 MSK -> вне окна
    expect(shiftForQuietHours(new Date("2026-11-30T17:00:00Z"), "Europe/Moscow", [23, 7])).toBeNull();
  });
});

describe("nextRruleOccurrence", () => {
  const anchor = new Date("2026-11-30T12:00:00Z");
  const tz = "UTC";
  it("FREQ=DAILY -> +1 день (wall-clock сохраняется)", () => {
    expect(nextRruleOccurrence(anchor, "FREQ=DAILY", tz)?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });
  it("INTERVAL учитывается", () => {
    expect(nextRruleOccurrence(anchor, "FREQ=DAILY;INTERVAL=2", tz)?.toISOString()).toBe(
      "2026-12-02T12:00:00.000Z",
    );
    expect(nextRruleOccurrence(anchor, "FREQ=WEEKLY", tz)?.toISOString()).toBe("2026-12-07T12:00:00.000Z");
    expect(nextRruleOccurrence(anchor, "FREQ=WEEKLY;INTERVAL=2", tz)?.toISOString()).toBe(
      "2026-12-14T12:00:00.000Z",
    );
  });
  it("регистронезависимо", () => {
    expect(nextRruleOccurrence(anchor, "freq=daily", tz)?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });
  it("DST: wall-clock время сохраняется (весенний сдвиг США)", () => {
    // 2026-03-07 17:00Z = 12:00 EST; +1 день = 2026-03-08 12:00 EDT = 16:00Z
    const dst = new Date("2026-03-07T17:00:00Z");
    expect(nextRruleOccurrence(dst, "FREQ=DAILY", "America/New_York")?.toISOString()).toBe(
      "2026-03-08T16:00:00.000Z",
    );
  });
  it("неподдерживаемый/битый rrule -> null (вызовер: failed)", () => {
    expect(nextRruleOccurrence(anchor, "FREQ=HOURLY", tz)).toBeNull();
    expect(nextRruleOccurrence(anchor, "garbage", tz)).toBeNull();
    expect(nextRruleOccurrence(anchor, "FREQ=DAILY;INTERVAL=0", tz)).toBeNull();
  });
});

describe("decideReminderStep", () => {
  const sentAt = new Date("2026-11-30T10:00:00Z");
  const backoff = [5 * 60_000, 15 * 60_000, 45 * 60_000];
  it("нет попыток -> send", () => {
    expect(decideReminderStep({ latest: null, failedCount: 0, now: sentAt, backoffMs: backoff, maxAttempts: 3 })).toBe(
      "send",
    );
  });
  it("pending-строка (в полёте) -> skip-inflight (дублей не создаём)", () => {
    expect(
      decideReminderStep({
        latest: { status: "pending", sent_at: sentAt },
        failedCount: 0,
        now: sentAt,
        backoffMs: backoff,
        maxAttempts: 3,
      }),
    ).toBe("skip-inflight");
  });
  it("failed + backoff не выдержан -> wait-backoff; выдержан -> send", () => {
    const base = { latest: { status: "failed", sent_at: sentAt }, failedCount: 1, backoffMs: backoff, maxAttempts: 3 };
    expect(decideReminderStep({ ...base, now: new Date(sentAt.getTime() + 60_000) })).toBe("wait-backoff");
    expect(decideReminderStep({ ...base, now: new Date(sentAt.getTime() + 6 * 60_000) })).toBe("send");
  });
  it("3 неудачные попытки -> giveup-failed", () => {
    expect(
      decideReminderStep({
        latest: { status: "failed", sent_at: sentAt },
        failedCount: 3,
        now: new Date(sentAt.getTime() + 10 * 60 * 60_000),
        backoffMs: backoff,
        maxAttempts: 3,
      }),
    ).toBe("giveup-failed");
  });
  it("sent (защитное) -> send; кастомный backoff", () => {
    expect(
      decideReminderStep({
        latest: { status: "sent", sent_at: sentAt },
        failedCount: 0,
        now: sentAt,
        backoffMs: backoff,
        maxAttempts: 3,
      }),
    ).toBe("send");
    const short = [10, 20, 30];
    const b2 = { latest: { status: "failed", sent_at: sentAt }, failedCount: 1, backoffMs: short, maxAttempts: 3 };
    expect(decideReminderStep({ ...b2, now: new Date(sentAt.getTime() + 5) })).toBe("wait-backoff");
    expect(decideReminderStep({ ...b2, now: new Date(sentAt.getTime() + 10) })).toBe("send");
  });
});

describe("digest: payload и текст (детерминированность)", () => {
  const agenda = agendaFixture();
  const alerts = [{ title: "ИЛС не отвечает", last_checked_at: "2026-11-30T01:00:00Z", last_status: "error" }];

  it("templateDigestText: детерминирован, содержит счётчики", () => {
    const t1 = templateDigestText("2026-11-30", agenda, 3, alerts);
    const t2 = templateDigestText("2026-11-30", agenda, 3, alerts);
    expect(t1).toBe(t2);
    expect(t1).toContain("2026-11-30");
    expect(t1).toContain("занятий 2");
    expect(t1).toContain("дедлайнов 2");
    expect(t1).toContain("просрочено 1");
    expect(t1).toContain("плановых блоков 1");
    expect(t1).toContain("Ожидают подтверждения: 3");
    expect(t1).toContain("Алертов: 1");
  });

  it("assembleDigestPayload: идемпотентна, массивы копируются", () => {
    const input = { date: "2026-11-30", agenda, pending_confirms: 3, alerts, text: "x" };
    const p1 = assembleDigestPayload(input);
    const p2 = assembleDigestPayload(input);
    expect(p1).toEqual(p2);
    expect(p1.agenda).not.toBe(agenda); // копия, не ссылка
    expect(p1.pending_confirms).toBe(3);
  });

  it("buildDigestLlmPrompt: дата, повестка, подтверждения", () => {
    const prompt = buildDigestLlmPrompt("2026-11-30", {
      date: "2026-11-30",
      agenda,
      pending_confirms: 3,
      alerts,
    });
    expect(prompt).toContain("2026-11-30");
    expect(prompt).toContain("Матанализ (lecture)");
    expect(prompt).toContain("Просрочено");
    expect(prompt).toContain("Ожидают подтверждения: 3");
    expect(prompt).toContain("ИЛС не отвечает");
  });
});
