/**
 * web/src/pages/calendar.ts — F3-2 (1): календарь.
 * Месяц/неделя из GET /v1/calendar; повестка дня; ручные события
 * (POST /v1/calendar); слоты/исключения (редактирование через UI,
 * reconcile на бэкенде).
 */
import { del, get, patch, post } from "../api.js";
import { DOW_NAMES, addDays, dateStrOf, esc, fmtAgendaTime, fmtTime, isToday, monthMatrix, toast, todayStr, tz, ymd } from "../util.js";
import type { Me } from "../main.js";

interface AgendaItem {
  kind: string;
  title: string;
  starts_at: string;
  ends_at: string | null;
  location: string | null;
  overdue: boolean;
  all_day: boolean;
  source_id: string;
}
interface Course {
  id: string;
  name: string;
  color: string | null;
}
interface Slot {
  id: string;
  course_id: string;
  weekday: number;
  start_time: string;
  end_time: string;
  location: string | null;
  kind: string;
  valid_from: string;
  valid_to: string | null;
  course_name: string;
}
interface ExceptionRow {
  id: string;
  schedule_slot_id: string;
  on_date: string;
  exception_kind: string;
  new_start: string | null;
  new_end: string | null;
  note: string | null;
  course_name: string;
  slot_weekday: number;
  slot_start_time: string;
}

const KIND_LABEL: Record<string, string> = {
  class: "занятие",
  exam: "экзамен",
  study_block: "план",
  personal: "личное",
  other: "прочее",
  deadline: "дедлайн",
};

function agendaItemHtml(a: AgendaItem): string {
  const cls = a.kind === "deadline" ? (a.overdue ? "ev deadline overdue" : "ev deadline") : a.kind === "exam" ? "ev deadline" : "ev";
  const time = fmtAgendaTime(a.starts_at, a.ends_at, a.all_day);
  return `<span class="${cls}" title="${esc(a.title)}">${esc(time)} ${esc(a.title)}${a.location ? ` · ${esc(a.location)}` : ""}</span>`;
}

export async function renderCalendar(view: HTMLElement, _me: Me): Promise<void> {
  const now = new Date();
  let focus = todayStr(now); // YYYY-MM-DD в TZ пользователя
  let selected = focus;

  function monthLabel(): string {
    const [y, m] = focus.split("-").map(Number) as [number, number];
    return new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: tz() }).format(new Date(Date.UTC(y, m - 1, 15)));
  }

  async function load(): Promise<void> {
    const [y, m] = focus.split("-").map(Number) as [number, number];
    const cells = monthMatrix(y, m);
    const from = ymd(cells[0]!);
    const to = ymd(cells[41]!);
    const agenda = await get<AgendaItem[]>(`/v1/calendar?from=${from}&to=${to}`);
    const byDay = new Map<string, AgendaItem[]>();
    for (const a of agenda) {
      const d = dateStrOf(new Date(a.starts_at), tz());
      const list = byDay.get(d) ?? [];
      list.push(a);
      byDay.set(d, list);
    }
    for (const list of byDay.values()) list.sort((x, z) => x.starts_at.localeCompare(z.starts_at));

    view.innerHTML = `
      <h1>Календарь</h1>
      <div class="row" style="margin-bottom:12px">
        <button id="cal-prev">←</button>
        <button id="cal-today">Сегодня</button>
        <button id="cal-next">→</button>
        <strong id="cal-month" style="min-width:180px">${esc(monthLabel())}</strong>
      </div>
      <div id="cal-grid"></div>
      <h2 id="day-title"></h2>
      <div id="day-agenda"></div>
      <h2>Ручное событие</h2>
      <div class="card" id="event-form"></div>
      <h2>Расписание (слоты)</h2>
      <div class="card" id="slots"></div>
      <h2>Исключения</h2>
      <div class="card" id="exceptions"></div>
    `;
    const grid = view.querySelector("#cal-grid")!;
    grid.innerHTML =
      DOW_NAMES.map((d) => `<div class="dow">${d}</div>`).join("") +
      cells
        .map((c) => {
          const d = ymd(c);
          const items = byDay.get(d) ?? [];
          const chips = items.slice(0, 3).map(agendaItemHtml).join("");
          const more = items.length > 3 ? `<span class="ev" style="background:#f1f5f9">+${items.length - 3}</span>` : "";
          return `<div class="day ${c.getUTCMonth() !== m - 1 ? "other" : ""} ${isToday(d) ? "today" : ""}" data-date="${d}"><span class="n">${c.getUTCDate()}</span>${chips}${more}</div>`;
        })
        .join("");
    grid.querySelectorAll<HTMLElement>(".day").forEach((cell) => {
      cell.addEventListener("click", () => {
        selected = cell.dataset.date ?? focus;
        void selectDay();
      });
    });

    view.querySelector("#cal-prev")!.addEventListener("click", async () => {
      const [yy, mm] = focus.split("-").map(Number) as [number, number];
      const d = new Date(Date.UTC(yy, mm - 2, 15));
      focus = d.toISOString().slice(0, 7) + "-01";
      await load();
    });
    view.querySelector("#cal-next")!.addEventListener("click", async () => {
      const [yy, mm] = focus.split("-").map(Number) as [number, number];
      const d = new Date(Date.UTC(yy, mm, 15));
      focus = d.toISOString().slice(0, 7) + "-01";
      await load();
    });
    view.querySelector("#cal-today")!.addEventListener("click", async () => {
      focus = todayStr();
      selected = focus;
      await load();
    });

    await selectDay();
    await renderEventForm(view);
    await renderSlots(view);
    await renderExceptions(view);
  }

  async function selectDay(): Promise<void> {
    const title = view.querySelector("#day-title")!;
    const box = view.querySelector("#day-agenda")!;
    const date = selected;
    const d = new Date(`${date}T12:00:00Z`);
    title.textContent = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: tz() }).format(d);
    try {
      const agenda = await get<AgendaItem[]>(`/v1/calendar?date=${date}`);
      if (agenda.length === 0) {
        box.innerHTML = '<p class="muted">Повестка пуста</p>';
        return;
      }
      box.innerHTML = agenda
        .map(
          (a) => `
          <div class="agenda-item">
            <div class="t">${esc(fmtAgendaTime(a.starts_at, a.ends_at, a.all_day))}</div>
            <div>
              <div>${a.overdue ? '<span class="tag err">просрочено</span> ' : ""}${KIND_LABEL[a.kind] ?? a.kind}: <strong>${esc(a.title)}</strong></div>
              ${a.location ? `<div class="muted">${esc(a.location)}</div>` : ""}
            </div>
          </div>`,
        )
        .join("");
    } catch {
      box.innerHTML = '<p class="muted">Не удалось загрузить повестку</p>';
    }
  }

  async function renderEventForm(root: HTMLElement): Promise<void> {
    const box = root.querySelector("#event-form")!;
    box.innerHTML = `
      <label>Вид</label>
      <select id="ev-kind">${["class", "exam", "study_block", "personal", "other"].map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join("")}</select>
      <label>Название</label>
      <input id="ev-title" placeholder="Например: консультации по матану" style="width:100%">
      <div class="row">
        <div style="flex:1"><label>Дата</label><input id="ev-date" type="date" value="${esc(selected)}"></div>
        <div><label>Начало</label><input id="ev-start" type="time" value="18:00"></div>
        <div><label>Конец</label><input id="ev-end" type="time" value="19:00"></div>
      </div>
      <label>Место</label>
      <input id="ev-loc" placeholder="аудитория" style="width:100%">
      <div class="row" style="margin-top:12px"><button class="primary" id="ev-save">Добавить</button></div>
    `;
    box.querySelector("#ev-save")!.addEventListener("click", async () => {
      const title = (box.querySelector("#ev-title") as HTMLInputElement).value.trim();
      if (!title) {
        toast("Введите название", true);
        return;
      }
      const date = (box.querySelector("#ev-date") as HTMLInputElement).value;
      const start = (box.querySelector("#ev-start") as HTMLInputElement).value || "00:00";
      const end = (box.querySelector("#ev-end") as HTMLInputElement).value || "01:00";
      const loc = (box.querySelector("#ev-loc") as HTMLInputElement).value.trim() || null;
      const kind = (box.querySelector("#ev-kind") as HTMLSelectElement).value;
      try {
        await post("/v1/calendar", {
          kind,
          title,
          starts_at: localIso(date, start),
          ends_at: localIso(date, end),
          location: loc,
        });
        toast("Событие добавлено");
        selected = date;
        await load();
      } catch (err) {
        toast(String(err instanceof Error ? err.message : err), true);
      }
    });
  }

  async function renderSlots(root: HTMLElement): Promise<void> {
    const box = root.querySelector("#slots")!;
    try {
      const [slots, courses] = await Promise.all([get<Slot[]>("/v1/schedule/slots"), get<Course[]>("/v1/courses")]);
      const courseOpts = courses.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
      box.innerHTML = `
        <table id="slots-table">
          <tr><th>Курс</th><th>День</th><th>Время</th><th>Вид</th><th>Место</th><th></th></tr>
          ${slots
            .map(
              (s) => `<tr data-id="${s.id}">
                <td>${esc(s.course_name)}</td>
                <td>${DOW_NAMES[s.weekday - 1] ?? s.weekday}</td>
                <td>${esc(fmtTimeSlot(s.start_time))}–${esc(fmtTimeSlot(s.end_time))}</td>
                <td>${esc(s.kind)}</td>
                <td>${esc(s.location ?? "")}</td>
                <td><button class="danger slot-del">удалить</button></td>
              </tr>`,
            )
            .join("")}
        </table>
        ${slots.length === 0 ? '<p class="muted">Слотов нет — добавьте ниже</p>' : ""}
        <h2 style="margin-top:16px">Новый слот</h2>
        <div class="row" id="slot-form">
          <div><label>Курс</label><select id="slot-course">${courseOpts}</select></div>
          <div><label>День</label><select id="slot-dow">${DOW_NAMES.map((d, i) => `<option value="${i + 1}">${d}</option>`).join("")}</select></div>
          <div><label>Начало</label><input id="slot-start" type="time" value="10:00"></div>
          <div><label>Конец</label><input id="slot-end" type="time" value="11:30"></div>
          <div><label>Вид</label><select id="slot-kind"><option value="lecture">лекция</option><option value="seminar">семинар</option><option value="lab">лаба</option></select></div>
          <div><label>Место</label><input id="slot-loc" placeholder="ауд."></div>
          <div style="align-self:flex-end"><button class="primary" id="slot-save">Добавить</button></div>
        </div>
        <div class="row" style="margin-top:10px">
          <div><label>Новый курс</label><input id="course-new" placeholder="Название дисциплины"></div>
          <div style="align-self:flex-end"><button id="course-save">Создать курс</button></div>
        </div>
      `;
      box.querySelectorAll<HTMLElement>(".slot-del").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.closest("tr")?.dataset.id;
          if (!id) return;
          if (!confirm("Удалить слот? Материализованные занятия в окне reconcile будут пересчитаны.")) return;
          try {
            await del(`/v1/schedule/slots/${id}`);
            toast("Слот удалён");
            await load();
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        });
      });
      box.querySelector("#slot-save")!.addEventListener("click", async () => {
        const courseId = (box.querySelector("#slot-course") as HTMLSelectElement).value;
        if (!courseId) {
          toast("Создайте курс", true);
          return;
        }
        try {
          await post("/v1/schedule/slots", {
            course_id: courseId,
            weekday: Number((box.querySelector("#slot-dow") as HTMLSelectElement).value),
            start_time: (box.querySelector("#slot-start") as HTMLInputElement).value,
            end_time: (box.querySelector("#slot-end") as HTMLInputElement).value,
            kind: (box.querySelector("#slot-kind") as HTMLSelectElement).value,
            location: (box.querySelector("#slot-loc") as HTMLInputElement).value.trim() || null,
            valid_from: todayStr(),
          });
          toast("Слот добавлен, расписание пересчитано");
          await load();
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
      box.querySelector("#course-save")!.addEventListener("click", async () => {
        const name = (box.querySelector("#course-new") as HTMLInputElement).value.trim();
        if (!name) return;
        try {
          await post("/v1/courses", { name });
          toast("Курс создан");
          await load();
        } catch (err) {
          toast(String(err instanceof Error ? err.message : err), true);
        }
      });
    } catch {
      box.innerHTML = '<p class="muted">Не удалось загрузить расписание</p>';
    }
  }

  async function renderExceptions(root: HTMLElement): Promise<void> {
    const box = root.querySelector("#exceptions")!;
    try {
      const [exs, slots] = await Promise.all([get<ExceptionRow[]>("/v1/schedule/exceptions"), get<Slot[]>("/v1/schedule/slots")]);
      const slotOpts = slots.map((s) => `<option value="${s.id}">${esc(s.course_name)} · ${DOW_NAMES[s.weekday - 1] ?? ""} ${esc(fmtTimeSlot(s.start_time))}</option>`).join("");
      box.innerHTML = `
        ${
          exs.length === 0
            ? '<p class="muted">Исключений нет</p>'
            : `<table>
              <tr><th>Дата</th><th>Курс</th><th>Вид</th><th>Новое время</th><th>Заметка</th><th></th></tr>
              ${exs
                .map(
                  (e) => `<tr data-id="${e.id}">
                    <td>${esc(e.on_date)}</td>
                    <td>${esc(e.course_name)}</td>
                    <td>${esc(e.exception_kind)}</td>
                    <td>${e.new_start ? esc(fmtTime(e.new_start)) : "—"}</td>
                    <td>${esc(e.note ?? "")}</td>
                    <td><button class="danger ex-del">удалить</button></td>
                  </tr>`,
                )
                .join("")}
            </table>`
        }
        <h2 style="margin-top:16px">Новое исключение</h2>
        ${
          slots.length === 0
            ? '<p class="muted">Сначала добавьте слот</p>'
            : `<div class="row">
              <div><label>Слот</label><select id="ex-slot">${slotOpts}</select></div>
              <div><label>Дата</label><input id="ex-date" type="date" value="${esc(addDays(todayStr(), 1))}"></div>
              <div><label>Вид</label><select id="ex-kind"><option value="cancelled">отмена</option><option value="moved">перенос</option><option value="extra">дополнительное</option></select></div>
              <div><label>Новое время (moved)</label><input id="ex-time" type="time" value="18:00"></div>
              <div><label>Заметка</label><input id="ex-note" placeholder="по желанию"></div>
              <div style="align-self:flex-end"><button class="primary" id="ex-save">Добавить</button></div>
            </div>`
        }
      `;
      box.querySelectorAll<HTMLElement>(".ex-del").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.closest("tr")?.dataset.id;
          if (!id) return;
          try {
            await del(`/v1/schedule/exceptions/${id}`);
            toast("Исключение удалено");
            await load();
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        });
      });
      const save = box.querySelector("#ex-save");
      if (save) {
        save.addEventListener("click", async () => {
          const kind = (box.querySelector("#ex-kind") as HTMLSelectElement).value as "cancelled" | "moved" | "extra";
          const date = (box.querySelector("#ex-date") as HTMLInputElement).value;
          const time = (box.querySelector("#ex-time") as HTMLInputElement).value;
          const note = (box.querySelector("#ex-note") as HTMLInputElement).value.trim() || null;
          try {
            await post("/v1/schedule/exceptions", {
              schedule_slot_id: (box.querySelector("#ex-slot") as HTMLSelectElement).value,
              on_date: date,
              exception_kind: kind,
              ...(kind === "moved" ? { new_start: localIso(date, time), new_end: localIso(date, plusMinutes(time, 90)) } : {}),
              note,
            });
            toast("Исключение добавлено, расписание пересчитано");
            await load();
          } catch (err) {
            toast(String(err instanceof Error ? err.message : err), true);
          }
        });
      }
    } catch {
      box.innerHTML = '<p class="muted">Не удалось загрузить исключения</p>';
    }
  }

  await load();

  // TZ-локальные ISO для POST /v1/calendar и exceptions.new_start
  function localIso(date: string, time: string): string {
    return wallClockToUtcIso(date, time);
  }
}

/** «HH:MM:SS» (time-колонки PG) -> «HH:MM». */
function fmtTimeSlot(t: string): string {
  return t.slice(0, 5);
}

function plusMinutes(time: string, mins: number): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const total = h * 60 + (m || 0) + mins;
  return `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * Стенковое время (TZ пользователя) -> ISO UTC.
 * Смещение TZ считаем от UTC-полудня через Intl (учитывает DST).
 */
function wallClockToUtcIso(date: string, time: string): string {
  const utcNoon = new Date(`${date}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(utcNoon);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const tzDay = get("day");
  const tzHour = get("hour") % 24; // en-CA может дать «24» для полуночи
  const tzMinute = get("minute");
  let offsetMin = tzDay * 1440 + tzHour * 60 + tzMinute - (15 * 1440 + 720);
  while (offsetMin <= -12 * 60) offsetMin += 24 * 60;
  while (offsetMin > 14 * 60) offsetMin -= 24 * 60;
  const [wh, wm] = time.split(":").map(Number) as [number, number];
  return new Date(utcNoon.getTime() + (wh * 60 + wm - 720) * 60000 - offsetMin * 60000).toISOString();
}
