#!/usr/bin/env node
/**
 * yclients-mcp-server — MCP server for managing a YClients branch with an AI agent.
 * Read tools, a data-quality audit, and write tools that preview changes and
 * only apply them with confirm=true (a JSON snapshot is saved before every write).
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  loadConfig,
  YClients,
  type AbonementType,
  type Category,
  type ScheduleDay,
  type Service,
  type Staff
} from "./api.js";
import { audit, isOnline, type Finding } from "./audit.js";

const cfg = loadConfig();
const yc = new YClients(cfg);
const CHARACTER_LIMIT = 25_000;

// ---------- helpers ----------

const Format = z.enum(["markdown", "json"]).default("markdown").describe("'markdown' — читаемый текст, 'json' — полные данные");
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Формат даты YYYY-MM-DD");
type Ctx = { mcpReq: { signal: AbortSignal } };

const text = (t: string) => ({ content: [{ type: "text" as const, text: t.length > CHARACTER_LIMIT ? t.slice(0, CHARACTER_LIMIT) + "\n\n…(обрезано, используйте фильтры)" : t }] });
const json = (data: unknown) => {
  const s = JSON.stringify(data, null, 2);
  return { content: [{ type: "text" as const, text: s.length > CHARACTER_LIMIT ? s.slice(0, CHARACTER_LIMIT) : s }] };
};
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 864e5);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const min = (sec: number | null | undefined) => (sec ? `${Math.round(sec / 60)} мин` : "—");
const rub = (a: number, b: number) => (a === b || !b ? `${a} ₽` : `${a}–${b} ₽`);

function guardWrite() {
  if (cfg.readOnly) throw new Error("Сервер запущен в режиме только чтения (YCLIENTS_READ_ONLY=1). Правки отключены.");
}

async function loadAll(signal: AbortSignal) {
  const [services, categories, staff] = await Promise.all([
    yc.request<Service[]>("GET", yc.c("/services"), undefined, signal),
    yc.request<Category[]>("GET", yc.c("/service_categories"), undefined, signal),
    yc.request<Staff[]>("GET", yc.c("/staff"), undefined, signal)
  ]);
  return { services: services ?? [], categories: categories ?? [], staff: staff ?? [] };
}

async function loadSchedule(start: string, end: string, signal: AbortSignal) {
  return (await yc.request<ScheduleDay[]>("GET", yc.c(`/staff/schedule?start_date=${start}&end_date=${end}`), undefined, signal)) ?? [];
}

async function loadAbonements(signal: AbortSignal) {
  try {
    return (await yc.request<AbonementType[]>("GET", yc.c("/loyalty/abonement_types/search"), undefined, signal)) ?? [];
  } catch {
    return [] as AbonementType[];
  }
}

function diffLines(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const lines: string[] = [];
  for (const k of keys) {
    const a = JSON.stringify(before[k]);
    const b = JSON.stringify(after[k]);
    if (a !== b) lines.push(`- ${k}: ${a ?? "—"} → ${b ?? "—"}`);
  }
  return lines;
}

// ---------- server ----------

function createServer(): McpServer {
  const server = new McpServer(
    { name: "yclients-mcp-server", version: "0.1.0" },
    {
      instructions:
        "Сервер управляет филиалом YClients. Перед правками запускайте yclients_audit и показывайте пользователю план. " +
        "Все инструменты записи сначала вызывайте без confirm (предпросмотр «было → станет»), и только после явного согласия пользователя — с confirm=true. " +
        "Перед каждой записью сервер сам сохраняет снимок данных."
    }
  );

  // ----- read -----

  server.registerTool(
    "yclients_get_company",
    {
      title: "Филиал",
      description: "Название, адрес, телефон, часовой пояс и ссылка на онлайн-запись филиала (YCLIENTS_COMPANY_ID).",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async (_a, ctx: Ctx) => {
      const c = await yc.request<Record<string, unknown>>("GET", yc.c(), undefined, ctx.mcpReq.signal);
      const pick = ["id", "title", "public_title", "address", "phone", "timezone_name", "city", "site", "bookform_group_id", "main_group_id"];
      return json(Object.fromEntries(pick.filter(k => k in (c ?? {})).map(k => [k, c[k]])));
    }
  );

  server.registerTool(
    "yclients_list_services",
    {
      title: "Услуги",
      description:
        "Список услуг филиала с категориями, ценами, длительностью у каждого специалиста и флагом онлайн-записи. " +
        "Фильтры: online_only, category_id, query (часть названия). Примеры: «какие услуги открыты для онлайн-записи», «сколько стоит диагностика».",
      inputSchema: z.strictObject({
        online_only: z.boolean().default(false).describe("Только услуги, открытые для онлайн-записи"),
        category_id: z.number().int().optional().describe("ID категории"),
        query: z.string().max(100).optional().describe("Часть названия, без учёта регистра"),
        response_format: Format
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ online_only, category_id, query, response_format }, ctx: Ctx) => {
      const { services, categories, staff } = await loadAll(ctx.mcpReq.signal);
      const cat = new Map(categories.map(c => [c.id, c.title]));
      const st = new Map(staff.map(s => [s.id, s.name.replace(/\s+/g, " ")]));
      let list = services;
      if (online_only) list = list.filter(isOnline);
      if (category_id) list = list.filter(s => s.category_id === category_id);
      if (query) list = list.filter(s => s.title.toLowerCase().includes(query.toLowerCase()));
      if (response_format === "json") {
        return json(list.map(s => ({ id: s.id, title: s.title, category: cat.get(s.category_id), category_id: s.category_id, price_min: s.price_min, price_max: s.price_max, online: isOnline(s), staff: (s.staff ?? []).map(l => ({ id: l.id, name: st.get(l.id), minutes: l.seance_length ? l.seance_length / 60 : null, price: l.price ?? null })) })));
      }
      if (!list.length) return text("Услуги не найдены. Уберите фильтры или проверьте category_id через yclients_list_categories.");
      const rows = list.map(
        s =>
          `- **${s.title}** (${s.id}) — ${cat.get(s.category_id) ?? s.category_id}, ${rub(s.price_min, s.price_max)}, ${isOnline(s) ? "онлайн ✓" : "онлайн ✗"}\n  ` +
          ((s.staff ?? []).map(l => `${st.get(l.id) ?? l.id}: ${min(l.seance_length)}${l.price ? `, ${l.price} ₽` : ""}`).join("; ") || "специалисты не привязаны")
      );
      return text(`# Услуги: ${list.length}\n\n${rows.join("\n")}`);
    }
  );

  server.registerTool(
    "yclients_list_categories",
    {
      title: "Категории услуг",
      description: "Категории услуг с количеством услуг и сотрудников.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async (_a, ctx: Ctx) => {
      const { services, categories } = await loadAll(ctx.mcpReq.signal);
      return text(
        "# Категории\n\n" +
          categories
            .map(c => {
              const n = services.filter(s => s.category_id === c.id);
              return `- **${c.title}** (${c.id}) — услуг: ${n.length}, онлайн: ${n.filter(isOnline).length}`;
            })
            .join("\n")
      );
    }
  );

  server.registerTool(
    "yclients_list_staff",
    {
      title: "Сотрудники",
      description: "Сотрудники филиала: должность, уволен/скрыт, сколько услуг ведёт (из них онлайн).",
      inputSchema: z.strictObject({ include_fired: z.boolean().default(false).describe("Показывать уволенных"), response_format: Format }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ include_fired, response_format }, ctx: Ctx) => {
      const { services, staff } = await loadAll(ctx.mcpReq.signal);
      const list = staff.filter(s => include_fired || !s.fired);
      const info = list.map(s => {
        const own = services.filter(x => (x.staff ?? []).some(l => l.id === s.id));
        return { id: s.id, name: s.name.replace(/\s+/g, " "), specialization: s.specialization ?? "", fired: !!s.fired, hidden: !!s.hidden, bookable: s.is_bookable ?? s.bookable ?? null, schedule_till: s.schedule_till ?? null, services: own.length, online_services: own.filter(isOnline).length };
      });
      if (response_format === "json") return json(info);
      return text("# Сотрудники\n\n" + info.map(s => `- **${s.name}** (${s.id}) — ${s.specialization}; услуг ${s.services}, онлайн ${s.online_services}${s.fired ? ", уволен(а)" : ""}${s.hidden ? ", скрыт(а)" : ""}${s.bookable === false ? ", закрыт(а) для онлайн-записи" : ""}${s.schedule_till ? `, график до ${s.schedule_till}` : ""}`).join("\n"));
    }
  );

  server.registerTool(
    "yclients_get_schedule",
    {
      title: "График работы",
      description:
        "График сотрудников за период (до 62 дней): рабочие дни и интервалы. Пример: «покажи график Павлышеной на следующую неделю» → staff_id, start_date, end_date.",
      inputSchema: z.strictObject({
        start_date: ISO.describe("Начало, YYYY-MM-DD"),
        end_date: ISO.describe("Конец включительно, YYYY-MM-DD"),
        staff_id: z.number().int().optional().describe("ID сотрудника; без него — все"),
        response_format: Format
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ start_date, end_date, staff_id, response_format }, ctx: Ctx) => {
      const [days, { staff }] = await Promise.all([loadSchedule(start_date, end_date, ctx.mcpReq.signal), loadAll(ctx.mcpReq.signal)]);
      const list = days.filter(d => !staff_id || d.staff_id === staff_id);
      if (response_format === "json") return json(list);
      const name = new Map(staff.map(s => [s.id, s.name.replace(/\s+/g, " ")]));
      const by = new Map<number, ScheduleDay[]>();
      for (const d of list) by.set(d.staff_id, [...(by.get(d.staff_id) ?? []), d]);
      if (!by.size) return text(`С ${start_date} по ${end_date} рабочих дней в графике нет${staff_id ? " у этого сотрудника" : ""}.`);
      const out = [...by].map(([id, ds]) => `## ${name.get(id) ?? id} (${id}) — ${ds.length} дн.\n` + ds.sort((a, b) => a.date.localeCompare(b.date)).map(d => `- ${d.date}: ${d.slots.map(s => `${s.from}–${s.to}`).join(", ")}`).join("\n"));
      return text(`# График ${start_date} — ${end_date}\n\n${out.join("\n\n")}`);
    }
  );

  server.registerTool(
    "yclients_list_abonements",
    {
      title: "Абонементы",
      description: "Типы абонементов: цена, срок действия, архив, онлайн-продажа.",
      inputSchema: z.strictObject({ include_archived: z.boolean().default(false), response_format: Format }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ include_archived, response_format }, ctx: Ctx) => {
      const list = (await loadAbonements(ctx.mcpReq.signal)).filter(a => include_archived || !a.is_archived);
      if (response_format === "json") return json(list);
      const unit: Record<number, string> = { 1: "дн.", 2: "нед.", 3: "мес.", 4: "г." };
      return text("# Абонементы\n\n" + (list.map(a => `- **${a.title}** (${a.id}) — ${a.cost ?? "?"} ₽, срок ${a.period ?? "?"} ${unit[a.period_unit_id ?? 0] ?? ""}${a.is_archived ? ", в архиве" : ""}`).join("\n") || "Абонементов нет."));
    }
  );

  // ----- audit -----

  server.registerTool(
    "yclients_audit",
    {
      title: "Аудит заполнения",
      description:
        "Проверяет филиал на ошибки, которые мешают онлайн-записи: дубли услуг, услуги без специалистов, длительность в названии не совпадает с фактической, " +
        "двусмысленные названия, нулевые цены, пустые категории, специалисты без графика на N дней вперёд, абонементы. Возвращает список с подсказками, как исправить.",
      inputSchema: z.strictObject({
        days_ahead: z.number().int().min(7).max(62).default(28).describe("На сколько дней вперёд проверять график"),
        min_working_days: z.number().int().min(1).max(40).default(8).describe("Сколько рабочих дней за период считать нормой"),
        response_format: Format
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ days_ahead, min_working_days, response_format }, ctx: Ctx) => {
      const today = new Date();
      const [all, schedule, abonements] = await Promise.all([loadAll(ctx.mcpReq.signal), loadSchedule(iso(today), iso(addDays(today, days_ahead)), ctx.mcpReq.signal), loadAbonements(ctx.mcpReq.signal)]);
      const findings: Finding[] = audit({ ...all, schedule, abonements, days: days_ahead, minWorkingDays: min_working_days });
      if (response_format === "json") return json(findings);
      if (!findings.length) return text("Аудит: ошибок не найдено.");
      const icon = { error: "🔴", warning: "🟠", info: "🔵" } as const;
      const count = (s: string) => findings.filter(f => f.severity === s).length;
      return text(
        `# Аудит филиала ${cfg.companyId}\nОшибок: ${count("error")}, предупреждений: ${count("warning")}, заметок: ${count("info")}\n\n` +
          findings.map(f => `${icon[f.severity]} ${f.message}${f.fix ? `\n   → ${f.fix}` : ""}`).join("\n")
      );
    }
  );

  server.registerTool(
    "yclients_snapshot",
    {
      title: "Снимок данных",
      description: "Сохраняет полный снимок услуг, категорий, сотрудников, абонементов и графика на 62 дня в JSON-файл (YCLIENTS_SNAPSHOT_DIR). Делайте перед серией правок.",
      inputSchema: z.strictObject({ label: z.string().max(40).default("manual").describe("Метка в имени файла") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async ({ label }, ctx: Ctx) => {
      const today = new Date();
      const [all, schedule, abonements] = await Promise.all([loadAll(ctx.mcpReq.signal), loadSchedule(iso(today), iso(addDays(today, 62)), ctx.mcpReq.signal), loadAbonements(ctx.mcpReq.signal)]);
      const file = await yc.snapshot(label, { companyId: cfg.companyId, takenAt: new Date().toISOString(), ...all, schedule, abonements });
      return text(`Снимок сохранён: ${file}`);
    }
  );

  // ----- write: services -----

  server.registerTool(
    "yclients_update_service",
    {
      title: "Изменить услугу",
      description:
        "Меняет услугу: название, название для онлайн-записи, цены, описание, категорию, онлайн-запись (вкл/выкл), длительность и цену у отдельных специалистов. " +
        "Без confirm возвращает предпросмотр «было → станет» и ничего не меняет. С confirm=true сохраняет снимок услуги и применяет правку, затем перечитывает её для проверки. " +
        "Пример: «выключи онлайн-запись у дубля диагностики» → service_id, online=false.",
      inputSchema: z.strictObject({
        service_id: z.number().int().describe("ID услуги (yclients_list_services)"),
        title: z.string().min(2).max(150).optional(),
        booking_title: z.string().max(150).optional().describe("Название в онлайн-записи; пустая строка — как основное"),
        price_min: z.number().min(0).optional(),
        price_max: z.number().min(0).optional(),
        comment: z.string().max(1000).optional().describe("Описание услуги"),
        category_id: z.number().int().optional(),
        online: z.boolean().optional().describe("Доступна ли услуга для онлайн-записи"),
        staff: z
          .array(z.strictObject({ id: z.number().int(), minutes: z.number().int().min(5).max(600).optional(), price: z.number().min(0).nullable().optional() }))
          .optional()
          .describe("Изменить длительность/цену у привязанных специалистов; новые ID будут привязаны"),
        unlink_staff_ids: z.array(z.number().int()).optional().describe("Отвязать специалистов от услуги"),
        confirm: z.boolean().default(false).describe("true — применить. По умолчанию только предпросмотр")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    },
    async (a, ctx: Ctx) => {
      guardWrite();
      const path = yc.c(`/services/${a.service_id}`);
      const before = await yc.request<Service>("GET", path, undefined, ctx.mcpReq.signal);
      const next: Service = structuredClone(before);
      if (a.title !== undefined) next.title = a.title;
      if (a.booking_title !== undefined) next.booking_title = a.booking_title;
      if (a.price_min !== undefined) next.price_min = a.price_min;
      if (a.price_max !== undefined) next.price_max = a.price_max;
      if (a.comment !== undefined) next.comment = a.comment;
      if (a.category_id !== undefined) next.category_id = a.category_id;
      if (a.online !== undefined) {
        // In YClients online availability is service_type: 1 = online, 0 = only for admins
        next.service_type = a.online ? 1 : 0;
        next.active = a.online ? 1 : 0;
      }
      let links = [...(next.staff ?? [])];
      if (a.unlink_staff_ids?.length) links = links.filter(l => !a.unlink_staff_ids!.includes(l.id));
      for (const s of a.staff ?? []) {
        const i = links.findIndex(l => l.id === s.id);
        const base = i >= 0 ? links[i] : { id: s.id, seance_length: before.duration ?? 3600, technological_card_id: 0, price: null };
        const upd = { ...base, ...(s.minutes ? { seance_length: s.minutes * 60 } : {}), ...(s.price !== undefined ? { price: s.price } : {}) };
        if (i >= 0) links[i] = upd;
        else links.push(upd);
      }
      next.staff = links;

      const view = (s: Service) => ({
        title: s.title,
        booking_title: s.booking_title,
        price: rub(s.price_min, s.price_max),
        comment: s.comment,
        category_id: s.category_id,
        online: s.service_type === 1,
        staff: (s.staff ?? []).map(l => `${l.id}:${min(l.seance_length)}${l.price ? `/${l.price}₽` : ""}`).join(", ")
      });
      const diff = diffLines(view(before), view(next));
      if (!diff.length) return text("Изменений нет: новые значения совпадают с текущими.");
      if (!a.confirm) {
        return text(`## Предпросмотр: «${before.title}» (${before.id})\n${diff.join("\n")}\n\nНичего не изменено. Чтобы применить, вызовите снова с confirm=true после согласия пользователя.`);
      }
      const snap = await yc.snapshot(`service_${before.id}`, before);
      await yc.request("PATCH", path, next, ctx.mcpReq.signal);
      const after = await yc.request<Service>("GET", path, undefined, ctx.mcpReq.signal);
      const left = diffLines(view(after), view(next));
      return text(
        `## Применено: «${after.title}» (${after.id})\n${diff.join("\n")}\n\nСнимок до правки: ${snap}` +
          (left.length ? `\n\n⚠️ YClients сохранил не всё:\n${left.join("\n")}` : "\nПроверено: данные в YClients совпадают.")
      );
    }
  );

  // ----- write: schedule -----

  server.registerTool(
    "yclients_set_schedule",
    {
      title: "Изменить график",
      description:
        "Задаёт рабочие интервалы сотрудника на список дат или делает даты выходными. Без confirm — предпросмотр текущего и нового графика. " +
        "С confirm=true — снимок графика и запись. Пример: «Павлышена работает 2, 4 и 6 декабря с 10 до 18» → staff_id, dates, slots=[{from:'10:00',to:'18:00'}].",
      inputSchema: z.strictObject({
        staff_id: z.number().int(),
        dates: z.array(ISO).min(1).max(62).describe("Даты YYYY-MM-DD"),
        slots: z
          .array(z.strictObject({ from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) }))
          .max(6)
          .default([])
          .describe("Рабочие интервалы; пустой список — выходной"),
        confirm: z.boolean().default(false)
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    },
    async ({ staff_id, dates, slots, confirm }, ctx: Ctx) => {
      guardWrite();
      const sorted = [...dates].sort();
      const current = (await loadSchedule(sorted[0], sorted[sorted.length - 1], ctx.mcpReq.signal)).filter(d => d.staff_id === staff_id && sorted.includes(d.date));
      const cur = (d: string) => current.find(x => x.date === d)?.slots.map(s => `${s.from}–${s.to}`).join(", ") || "выходной";
      const want = slots.length ? slots.map(s => `${s.from}–${s.to}`).join(", ") : "выходной";
      const lines = sorted.map(d => `- ${d}: ${cur(d)} → ${want}`);
      if (!confirm) return text(`## Предпросмотр графика сотрудника ${staff_id}\n${lines.join("\n")}\n\nНичего не изменено. Для записи вызовите с confirm=true.`);
      const snap = await yc.snapshot(`schedule_${staff_id}`, current);
      const body = slots.length
        ? { schedules_to_set: [{ staff_id, dates: sorted, slots }], schedules_to_delete: [] }
        : { schedules_to_set: [], schedules_to_delete: [{ staff_id, dates: sorted }] };
      await yc.request("PUT", yc.c("/staff/schedule"), body, ctx.mcpReq.signal);
      const after = (await loadSchedule(sorted[0], sorted[sorted.length - 1], ctx.mcpReq.signal)).filter(d => d.staff_id === staff_id && sorted.includes(d.date));
      const got = (d: string) => after.find(x => x.date === d)?.slots.map(s => `${s.from}–${s.to}`).join(", ") || "выходной";
      const bad = sorted.filter(d => got(d) !== want);
      return text(`## График записан\n${lines.join("\n")}\n\nСнимок до правки: ${snap}\n` + (bad.length ? `⚠️ Не совпало после записи: ${bad.map(d => `${d} (${got(d)})`).join(", ")}` : "Проверено: график в YClients совпадает."));
    }
  );

  // ----- prompt -----

  server.registerPrompt(
    "yclients_weekly_check",
    { title: "Еженедельная проверка филиала", description: "Аудит, график на 4 недели и план исправлений" },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Проверь филиал YClients: запусти yclients_audit (28 дней), покажи ошибки по важности, график специалистов на 4 недели (yclients_get_schedule) " +
              "и предложи план исправлений списком «было → станет». Ничего не меняй без моего подтверждения."
          }
        }
      ]
    })
  );

  return server;
}

serveStdio(createServer);
console.error(`yclients-mcp-server: company ${cfg.companyId}${cfg.readOnly ? " (read-only)" : ""}, stdio`);
