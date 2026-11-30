/**
 * tests/unit/telegram_parse.test.ts — F3-1: parseAddText/parseAddLocally
 * (датировки /add, TZ, деградация LLM -> локальный парсер), parseDateArg.
 * БД не требуется.
 */
import { describe, expect, it } from "vitest";
import { parseAddLocally, parseAddText, parseDateArg } from "../../src/telegram/parse.js";

// 2026-12-01T12:00Z = 15:00 Europe/Moscow (+03:00, зимнее время)
const NOW = new Date("2026-12-01T12:00:00Z");
const TZ = "Europe/Moscow";

describe("parseAddLocally: относительные даты", () => {
  it("«завтра» -> +1 день, 23:59 в TZ", () => {
    const r = parseAddLocally("Сдать лабу завтра", NOW, TZ);
    expect(r.title).toBe("Сдать лабу");
    // 2026-12-02T23:59+03:00 = 20:59Z
    expect(r.deadline?.toISOString()).toBe("2026-12-02T20:59:00.000Z");
  });

  it("«послезавтра» -> +2 дня", () => {
    const r = parseAddLocally("Экзамен по физике послезавтра", NOW, TZ);
    expect(r.deadline?.toISOString()).toBe("2026-12-03T20:59:00.000Z");
  });

  it("«через 3 дня» -> +3 дня; «через неделю» -> +7", () => {
    expect(parseAddLocally("Отчёт через 3 дня", NOW, TZ).deadline?.toISOString()).toBe("2026-12-04T20:59:00.000Z");
    expect(parseAddLocally("Сдать через неделю", NOW, TZ).deadline?.toISOString()).toBe("2026-12-08T20:59:00.000Z");
  });

  it("«сегодня» -> 23:59 текущего TZ-дня", () => {
    const r = parseAddLocally("Созвон с группой сегодня", NOW, TZ);
    expect(r.deadline?.toISOString()).toBe("2026-12-01T20:59:00.000Z");
  });

  it("время «18:30» переопределяет 23:59 (день — TZ-день)", () => {
    const r = parseAddLocally("Созвон завтра в 18:30", NOW, TZ);
    // 2026-12-02T18:30+03:00 = 15:30Z
    expect(r.deadline?.toISOString()).toBe("2026-12-02T15:30:00.000Z");
    expect(r.title).toBe("Созвон");
  });
});

describe("parseAddLocally: абсолютные даты", () => {
  it("dd.mm без года — ближайшее вхождение (2026-12-15 впереди)", () => {
    const r = parseAddLocally("Отчёт по матану, дедлайн 15.12", NOW, TZ);
    expect(r.title).toBe("Отчёт по матану");
    expect(r.deadline?.toISOString()).toBe("2026-12-15T20:59:00.000Z");
  });

  it("dd.mm прошедший месяц -> следующий год", () => {
    const r = parseAddLocally("Заявка 15.11", NOW, TZ);
    expect(r.deadline?.toISOString()).toBe("2027-11-15T20:59:00.000Z");
  });

  it("явная дата в прошлом — не переносится (год задан)", () => {
    const r = parseAddLocally("Заявка на 31.10.2026", NOW, TZ);
    expect(r.deadline?.toISOString()).toBe("2026-10-31T20:59:00.000Z");
  });

  it("«15 декабря» — месяц по названию", () => {
    const r = parseAddLocally("Сдать реферат 15 декабря", NOW, TZ);
    expect(r.title).toBe("Сдать реферат");
    expect(r.deadline?.toISOString()).toBe("2026-12-15T20:59:00.000Z");
  });

  it("ISO yyyy-mm-dd", () => {
    const r = parseAddLocally("Курсовая 2026-12-20", NOW, TZ);
    expect(r.deadline?.toISOString()).toBe("2026-12-20T20:59:00.000Z");
  });

  it("даты нет -> deadline null, заголовок нетронут", () => {
    const r = parseAddLocally("Прочитать главу 5", NOW, TZ);
    expect(r.title).toBe("Прочитать главу 5");
    expect(r.deadline).toBeNull();
  });
});

describe("parseAddText: LLM с деградацией", () => {
  it("валидный LLM-ответ используется", async () => {
    const llm = async (_p: string) =>
      JSON.stringify({ title: "Курсовая по матану", deadline: "2026-12-20T18:00:00.000Z" });
    const r = await parseAddText("курсовая по матану дедлайн 20 декабря", { llm, now: NOW, tz: TZ });
    expect(r.title).toBe("Курсовая по матану");
    expect(r.deadline?.toISOString()).toBe("2026-12-20T18:00:00.000Z");
  });

  it("LLM-сбой -> локальный fallback", async () => {
    const llm = async (_p: string) => {
      throw new Error("llm down");
    };
    const r = await parseAddText("Отчёт, дедлайн 15.12", { llm, now: NOW, tz: TZ });
    expect(r.title).toBe("Отчёт");
    expect(r.deadline?.toISOString()).toBe("2026-12-15T20:59:00.000Z");
  });

  it("мусорный LLM-ответ (не JSON) -> локальный fallback", async () => {
    const llm = async (_p: string) => "просто текст без json";
    const r = await parseAddText("Отчёт, дедлайн 15.12", { llm, now: NOW, tz: TZ });
    expect(r.deadline?.toISOString()).toBe("2026-12-15T20:59:00.000Z");
  });

  it("LLM без дедлайна (null) + title -> принимается", async () => {
    const llm = async (_p: string) => JSON.stringify({ title: "Прочитать книгу", deadline: null });
    const r = await parseAddText("прочитать книгу", { llm, now: NOW, tz: TZ });
    expect(r.title).toBe("Прочитать книгу");
    expect(r.deadline).toBeNull();
  });
});

describe("parseDateArg (/tasks [дата])", () => {
  it("ISO, dd.mm, «15 декабря» — валидные; до конца дня в TZ", () => {
    expect(parseDateArg("2026-12-15", NOW, TZ)?.toISOString()).toBe("2026-12-15T20:59:59.000Z");
    expect(parseDateArg("15.12", NOW, TZ)?.toISOString()).toBe("2026-12-15T20:59:59.000Z");
    expect(parseDateArg("15 декабря", NOW, TZ)?.toISOString()).toBe("2026-12-15T20:59:59.000Z");
  });

  it("прошедший месяц без года -> следующий год", () => {
    expect(parseDateArg("31.10", NOW, TZ)?.toISOString()).toBe("2027-10-31T20:59:59.000Z");
  });

  it("мусор/относительные даты -> null", () => {
    expect(parseDateArg("завтра", NOW, TZ)).toBeNull();
    expect(parseDateArg("15.99", NOW, TZ)).toBeNull();
    expect(parseDateArg("мусор", NOW, TZ)).toBeNull();
  });
});
