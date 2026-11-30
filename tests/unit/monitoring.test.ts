/**
 * tests/unit/monitoring.test.ts — F2-2 (unit):
 *  - hashContent/normalizeContent (§2.3: стабильность, нормализация);
 *  - parseExtraction: валидный ответ vs мусор (принцип 6);
 *  - fetchSource: ретраи (5xx/сеть — да, 4xx — нет), URL-валидация,
 *    креденшелы (basic/cookie) только в заголовках;
 *  - autoImportPolicy (§3.1: фича + auto_import + порог, default 0.9).
 */
import { describe, expect, it } from "vitest";
import { hashContent, normalizeContent } from "../../src/services/monitoring/hash.js";
import { ExtractorError, buildExtractionPrompt, parseExtraction, prepareRawText, resolveMaxRawChars } from "../../src/llm/prompts/extractor.js";
import { FetchSourceError, fetchSource } from "../../src/services/monitoring/fetcher.js";
import { AUTO_IMPORT_KINDS, ImportService } from "../../src/services/monitoring/import.js";
import { AssignmentService } from "../../src/services/assignments.js";
import type { FeatureService } from "../../src/core/featureService.js";

describe("hashContent (§2.3)", () => {
  it("стабильность: тот же контент -> тот же external_id", () => {
    expect(hashContent("Домашнее задание №3")).toBe(hashContent("Домашнее задание №3"));
  });

  it("нормализация: HTML-теги, регистр и пробелы не влияют на хэш", () => {
    expect(hashContent("<b>Hello</b>   WORLD")).toBe(hashContent("hello world"));
    expect(normalizeContent("  A  B <i>C</i> ")).toBe("a b c");
  });

  it("разный контент -> разный хэш", () => {
    expect(hashContent("задание 1")).not.toBe(hashContent("задание 2"));
  });
});

describe("parseExtraction (строгая JSON-схема)", () => {
  it("валидный массив: все kinds, поля, week_pattern, score", () => {
    const items = parseExtraction([
      {
        item_kind: "assignment",
        title: "ДЗ по матанализу",
        external_id: "hw-42",
        deadline: "2026-12-10T00:00:00Z",
        course_hint: "Матанализ",
        estimated_hours: 2,
        confidence: 0.9,
      },
      {
        item_kind: "schedule_event",
        title: "Лекция",
        week_pattern: { weekdays: [1, 3], start_time: "10:00", end_time: "11:30", location: "ауд. 1", kind: "lecture" },
        confidence: 1,
      },
      { item_kind: "grade", title: "Оценка за контрольную", score: 4.5, confidence: 0.99 },
      { item_kind: "announcement", title: "Объявление", confidence: 0.5 },
    ]);
    expect(items).toHaveLength(4);
    expect(items[0]!.deadline).toBe("2026-12-10T00:00:00.000Z");
    expect(items[1]!.week_pattern?.weekdays).toEqual([1, 3]);
    expect(items[2]!.score).toBe(4.5);
    expect(items[3]!.external_id).toBeNull();
  });

  it("пустой массив — валиден (элементов нет)", () => {
    expect(parseExtraction([])).toEqual([]);
  });

  it.each([
    ["не массив", "не json"],
    ["нет title", [{ item_kind: "assignment", confidence: 0.5 }]],
    ["плохой kind", [{ item_kind: "homework", title: "x", confidence: 0.5 }]],
    ["confidence > 1", [{ item_kind: "assignment", title: "x", confidence: 1.5 }]],
    ["confidence не число", [{ item_kind: "assignment", title: "x", confidence: "high" }]],
    ["schedule_event без week_pattern", [{ item_kind: "schedule_event", title: "x", confidence: 0.5 }]],
    ["weekdays пустые", [{ item_kind: "schedule_event", title: "x", week_pattern: { weekdays: [], start_time: "10:00", end_time: "11:00" }, confidence: 0.5 }]],
    ["weekdays вне 1..7", [{ item_kind: "schedule_event", title: "x", week_pattern: { weekdays: [0], start_time: "10:00", end_time: "11:00" }, confidence: 0.5 }]],
    ["время не HH:MM", [{ item_kind: "schedule_event", title: "x", week_pattern: { weekdays: [1], start_time: "25:00", end_time: "11:00" }, confidence: 0.5 }]],
    ["grade без score", [{ item_kind: "grade", title: "x", confidence: 0.9 }]],
    ["grade со score < 0", [{ item_kind: "grade", title: "x", score: -1, confidence: 0.9 }]],
    ["deadline не ISO", [{ item_kind: "assignment", title: "x", deadline: "завтра", confidence: 0.9 }]],
  ])("мусор: %s -> ExtractorError", (_label, value) => {
    expect(() => parseExtraction(value)).toThrow(ExtractorError);
  });

  it("промпт включает parser_config-подсказки и содержимое", () => {
    const p = buildExtractionPrompt({ format: "datatables" }, "SYLLABUS");
    expect(p).toContain("datatables");
    expect(p).toContain("SYLLABUS");
  });
});

describe("fetchSource (ретраи, заголовки, креденшелы)", () => {
  const noSleep = async () => {};

  function mockFetch(responses: Array<Response | Error>): { fetchImpl: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const r = responses.shift();
      if (!r) throw new Error("mockFetch: no more responses");
      if (r instanceof Error) throw r;
      return r;
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  it("500 -> повтор -> 200: attempts=2 (spec §3.3.3: 1 ретрай)", async () => {
    const { fetchImpl, calls } = mockFetch([
      new Response("err", { status: 500 }),
      new Response("<html>ok</html>", { status: 200 }),
    ]);
    const res = await fetchSource("http://example.org/a", null, null, { fetchImpl, sleep: noSleep });
    expect(res.status).toBe(200);
    expect(res.attempts).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it("404 -> без повтора (неретраируемая 4xx)", async () => {
    const { fetchImpl, calls } = mockFetch([new Response("nf", { status: 404 })]);
    await expect(fetchSource("http://example.org/a", null, null, { fetchImpl, sleep: noSleep })).rejects.toThrow(FetchSourceError);
    expect(calls).toHaveLength(1);
  });

  it("сетевой сбой -> повтор -> 200", async () => {
    const { fetchImpl } = mockFetch([new Error("ECONNRESET"), new Response("ok", { status: 200 })]);
    const res = await fetchSource("http://example.org/a", null, null, { fetchImpl, sleep: noSleep });
    expect(res.status).toBe(200);
    expect(res.attempts).toBe(2);
  });

  it("сетевой сбой дважды -> FetchSourceError (ретраев только 1)", async () => {
    const { fetchImpl, calls } = mockFetch([new Error("ECONNRESET"), new Error("ECONNRESET")]);
    await expect(fetchSource("http://example.org/a", null, null, { fetchImpl, sleep: noSleep })).rejects.toThrow(FetchSourceError);
    expect(calls).toHaveLength(2);
  });

  it("не http(s) URL -> FetchSourceError без запросов", async () => {
    const { fetchImpl, calls } = mockFetch([]);
    await expect(fetchSource("ftp://example.org", null, null, { fetchImpl, sleep: noSleep })).rejects.toThrow(FetchSourceError);
    expect(calls).toHaveLength(0);
  });

  it("креденшелы: Basic + Cookie только в заголовках (принцип 7)", async () => {
    const { fetchImpl, calls } = mockFetch([new Response("ok", { status: 200 })]);
    await fetchSource("http://example.org/a", null, { login: "bot", secret: "s3cret", cookie: "session=abc" }, {
      fetchImpl,
      sleep: noSleep,
    });
    const headers = (calls[0]!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["authorization"]).toBe("Basic " + Buffer.from("bot:s3cret").toString("base64"));
    expect(headers["cookie"]).toBe("session=abc");
  });

  it("POST при parser_config.method='POST'", async () => {
    const { fetchImpl, calls } = mockFetch([new Response("ok", { status: 200 })]);
    await fetchSource("http://example.org/a", { method: "POST" }, null, { fetchImpl, sleep: noSleep });
    expect((calls[0]!.init as { method: string }).method).toBe("POST");
  });
});

describe("autoImportPolicy (§3.1)", () => {
  function fakeFeatureService(enabled: boolean, settings: Record<string, unknown>): FeatureService {
    return {
      isEnabled: async () => enabled,
      settings: async () => settings,
    } as unknown as FeatureService;
  }
  const svc = (enabled: boolean, settings: Record<string, unknown>): ImportService =>
    new ImportService({ assignments: new AssignmentService(), featureService: fakeFeatureService(enabled, settings) });

  it("фича monitoring выключена -> false (независимо от порога)", async () => {
    expect(await svc(false, { auto_import: true, auto_import_threshold: 0.5 }).autoImportPolicy("agent-1", 0.99)).toBe(false);
  });

  it("auto_import не включён -> false", async () => {
    expect(await svc(true, {}).autoImportPolicy("agent-1", 0.99)).toBe(false);
  });

  it("confidence ниже порога (default 0.9): 0.85 -> false", async () => {
    expect(await svc(true, { auto_import: true }).autoImportPolicy("agent-1", 0.85)).toBe(false);
  });

  it("confidence выше порога: 0.95 -> true", async () => {
    expect(await svc(true, { auto_import: true }).autoImportPolicy("agent-1", 0.95)).toBe(true);
  });

  it("порог на границе: 0.9 >= 0.9 -> true", async () => {
    expect(await svc(true, { auto_import: true }).autoImportPolicy("agent-1", 0.9)).toBe(true);
  });

  it("кастомный порог: 0.8 -> 0.85 проходит", async () => {
    expect(await svc(true, { auto_import: true, auto_import_threshold: 0.8 }).autoImportPolicy("agent-1", 0.85)).toBe(true);
  });

  it("AUTO_IMPORT_KINDS: assignment/deadline/grade — да; schedule_event — нет (§3.1: подтверждение обязательно)", () => {
    expect(AUTO_IMPORT_KINDS.has("assignment")).toBe(true);
    expect(AUTO_IMPORT_KINDS.has("deadline")).toBe(true);
    expect(AUTO_IMPORT_KINDS.has("grade")).toBe(true);
    expect(AUTO_IMPORT_KINDS.has("schedule_event")).toBe(false);
    expect(AUTO_IMPORT_KINDS.has("announcement")).toBe(false);
  });
});

describe("prepareRawText (F2-6: лимиты входа LLM)", () => {
  it("выкидывает script/style/nav/footer, сохраняет контент и таблицы", () => {
    const html = [
      "<html><head><style>body{}</style><script>var x=1;</script></head>",
      "<body><nav>Главная | О нас</nav>",
      "<main><table><tr><td>Лаба 3: отчёт</td><td>15.12</td></tr></table></main>",
      "<footer>© Кафедра</footer></body></html>",
    ].join("");
    const out = prepareRawText(html, 60_000);
    expect(out).toContain("Лаба 3: отчёт");
    expect(out).toContain("<table>");
    expect(out).not.toContain("var x=1");
    expect(out).not.toContain("body{}");
    expect(out).not.toContain("Главная | О нас");
    expect(out).not.toContain("© Кафедра");
  });

  it("схлопывает пробельные пустоты", () => {
    const out = prepareRawText("a\t b  c\n\n\n\n\nd", 60_000);
    expect(out).toBe("a b c\n\nd");
  });

  it("JSON (без тегов) не повреждается", () => {
    const json = '{"items":[{"title":"lab"}]}';
    expect(prepareRawText(json, 60_000)).toBe(json);
  });

  it("обрезка по maxChars + маркер с числом сброшено символов", () => {
    const text = "x".repeat(1000);
    const out = prepareRawText(text, 100);
    expect(out.length).toBeLessThan(100 + 40);
    expect(out.endsWith("…[обрезано: 900 символов]"));
    expect(out.startsWith("x".repeat(100)));
  });

  it("пустой/малый текст возвращается как есть (trim)", () => {
    expect(prepareRawText("  hi  ", 60_000)).toBe("hi");
    expect(prepareRawText("", 60_000)).toBe("");
  });
});

describe("resolveMaxRawChars (F2-6: override по источнику)", () => {
  it("parser_config.max_raw_chars переопределяет default", () => {
    expect(resolveMaxRawChars({ max_raw_chars: 5000 }, 60_000)).toBe(5000);
  });
  it("битые значения -> default", () => {
    expect(resolveMaxRawChars({ max_raw_chars: 0 }, 60_000)).toBe(60_000);
    expect(resolveMaxRawChars({ max_raw_chars: -5 }, 60_000)).toBe(60_000);
    expect(resolveMaxRawChars({ max_raw_chars: "100" }, 60_000)).toBe(60_000);
    expect(resolveMaxRawChars(null, 60_000)).toBe(60_000);
  });
  it("дробное значение округляется вниз", () => {
    expect(resolveMaxRawChars({ max_raw_chars: 5000.9 }, 60_000)).toBe(5000);
  });
});

describe("buildExtractionPrompt (F2-6: today для относительных дат)", () => {
  it("с today: строка с датой и запретом домыслов об обрезке", () => {
    const p = buildExtractionPrompt({}, "TEXT", "2026-12-01");
    expect(p).toContain("Сегодня: 2026-12-01");
    expect(p).toContain("ISO-8601");
    expect(p).toContain("[обрезано]");
  });
  it("без today: строки нет (сигнатура совместима)", () => {
    const p = buildExtractionPrompt({}, "TEXT");
    expect(p).not.toContain("Сегодня:");
  });
});
