/**
 * Data-quality audit of a YClients branch: finds what breaks online booking
 * or confuses clients (duplicates, services without staff, empty schedules...).
 */
import type { AbonementType, Category, ScheduleDay, Service, Staff } from "./api.js";

export type Severity = "error" | "warning" | "info";
export interface Finding {
  severity: Severity;
  code: string;
  message: string;
  fix?: string;
  ids?: number[];
}

export const titleMinutes = (t: string): number | null => {
  const m = t.match(/(\d+)\s*мин/i);
  return m ? Number(m[1]) : null;
};
export const baseTitle = (t: string): string =>
  t
    .toLowerCase()
    .replace(/\(\s*\d+\s*мин[^)]*\)/g, "")
    .replace(/[—–-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export const isOnline = (s: Service): boolean =>
  s.is_online === true || (s.is_online === undefined && s.service_type === 1);

export function audit(input: {
  services: Service[];
  categories: Category[];
  staff: Staff[];
  schedule: ScheduleDay[];
  abonements: AbonementType[];
  days: number;
  minWorkingDays: number;
}): Finding[] {
  const { services, categories, staff, schedule, abonements, days, minWorkingDays } = input;
  const out: Finding[] = [];
  const staffById = new Map(staff.map(s => [s.id, { ...s, name: s.name.replace(/\s+/g, " ").trim() }]));
  const activeStaff = (id: number) => {
    const s = staffById.get(id);
    return !!s && !s.fired && !s.hidden;
  };
  const online = services.filter(isOnline);

  // 1. Duplicates among online services
  const groups = new Map<string, Service[]>();
  for (const s of online) {
    const key = `${baseTitle(s.title)}|${titleMinutes(s.title) ?? s.staff?.[0]?.seance_length ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  for (const g of groups.values()) {
    if (g.length > 1) {
      out.push({
        severity: "error",
        code: "duplicate_service",
        message: `Дубль в онлайн-записи: ${g.map(s => `«${s.title}» (${s.id}, ${s.price_min}–${s.price_max} ₽)`).join(" и ")}. Клиент видит две одинаковые услуги.`,
        fix: "Оставьте одну услугу; у лишней выключите онлайн-запись (yclients_update_service, online=false). Разные цены у специалистов задаются внутри одной услуги.",
        ids: g.map(s => s.id)
      });
    }
  }

  // 2. Same base title, different durations, but no duration in the title
  const byBase = new Map<string, Service[]>();
  for (const s of online) byBase.set(baseTitle(s.title), [...(byBase.get(baseTitle(s.title)) ?? []), s]);
  for (const g of byBase.values()) {
    if (g.length < 2) continue;
    for (const s of g) {
      if (titleMinutes(s.title) === null) {
        const len = s.staff?.[0]?.seance_length;
        out.push({
          severity: "warning",
          code: "ambiguous_title",
          message: `«${s.title}» (${s.id}) — в онлайн-записи есть похожие услуги другой длительности, а в названии длительность не указана${len ? ` (фактически ${len / 60} мин)` : ""}.`,
          fix: len ? `Переименуйте в «${s.title} (${len / 60} минут)».` : "Добавьте длительность в название.",
          ids: [s.id]
        });
      }
    }
  }

  // 3. Online services nobody can take
  for (const s of online) {
    const links = (s.staff ?? []).filter(l => activeStaff(l.id));
    const bookable = links.filter(l => (staffById.get(l.id)?.is_bookable ?? staffById.get(l.id)?.bookable) !== false);
    if (!bookable.length) {
      out.push({
        severity: "error",
        code: "service_without_staff",
        message: links.length
          ? `«${s.title}» (${s.id}) открыта для онлайн-записи, но все её специалисты (${links.map(l => staffById.get(l.id)?.name).join(", ")}) закрыты для онлайн-записи — клиенты её не увидят.`
          : `«${s.title}» (${s.id}) открыта для онлайн-записи, но к ней не привязан ни один работающий специалист.`,
        fix: "Откройте онлайн-запись специалисту, привяжите другого или выключите у услуги онлайн-запись.",
        ids: [s.id]
      });
    }
  }

  // 4. Duration in title vs real session length
  for (const s of online) {
    const tm = titleMinutes(s.title);
    if (tm === null) continue;
    const wrong = (s.staff ?? []).filter(l => l.seance_length && l.seance_length / 60 !== tm);
    if (wrong.length) {
      out.push({
        severity: "warning",
        code: "duration_mismatch",
        message: `«${s.title}» (${s.id}): в названии ${tm} мин, а у ${wrong.map(l => `${staffById.get(l.id)?.name ?? l.id} — ${(l.seance_length ?? 0) / 60} мин`).join(", ")}.`,
        fix: "Исправьте длительность у специалиста или название.",
        ids: [s.id]
      });
    }
  }

  // 5. Prices
  for (const s of online) {
    if (s.price_min > s.price_max && s.price_max > 0) {
      out.push({ severity: "error", code: "price_range", message: `«${s.title}» (${s.id}): цена «от» ${s.price_min} больше цены «до» ${s.price_max}.`, ids: [s.id] });
    }
    if (!s.price_min && !s.price_max) {
      out.push({ severity: "info", code: "zero_price", message: `«${s.title}» (${s.id}) в онлайн-записи с ценой 0 ₽ — если это не бесплатная услуга, укажите цену.`, ids: [s.id] });
    }
  }

  // 6. Titles with technical noise
  for (const s of services) {
    if (/\s{2,}/.test(s.title) || s.title !== s.title.trim()) {
      out.push({ severity: "info", code: "title_spaces", message: `«${s.title}» (${s.id}): двойные или лишние пробелы в названии.`, fix: `Переименуйте в «${s.title.replace(/\s+/g, " ").trim()}».`, ids: [s.id] });
    }
  }

  // 7. Categories
  for (const c of categories) {
    const inCat = services.filter(s => s.category_id === c.id);
    if (!inCat.length) out.push({ severity: "info", code: "empty_category", message: `Категория «${c.title}» (${c.id}) пустая.`, fix: "Удалите её в кабинете YClients или добавьте услуги.", ids: [c.id] });
    else if (!inCat.some(isOnline)) out.push({ severity: "info", code: "offline_category", message: `Категория «${c.title}» (${c.id}): все услуги выключены из онлайн-записи — в виджете её не видно.`, ids: [c.id] });
  }

  // 8. Schedules: online staff with too few working days ahead
  const onlineStaffIds = new Set(online.flatMap(s => (s.staff ?? []).map(l => l.id)).filter(activeStaff));
  for (const id of onlineStaffIds) {
    const st = staffById.get(id)!;
    const workDays = new Set(schedule.filter(d => d.staff_id === id && d.slots?.length).map(d => d.date));
    if ((st.is_bookable ?? st.bookable) === false) {
      out.push({ severity: "info", code: "staff_closed", message: `${st.name} (${id}) привязан(а) к онлайн-услугам, но закрыт(а) для онлайн-записи.`, fix: "Откройте онлайн-запись сотруднику или отвяжите от онлайн-услуг.", ids: [id] });
      continue;
    }
    if (workDays.size < minWorkingDays) {
      out.push({
        severity: workDays.size === 0 ? "error" : "warning",
        code: "schedule_gap",
        message: `${st.name} (${id}): рабочих дней в графике на ближайшие ${days} дн. — ${workDays.size}${st.schedule_till ? ` (график заполнен до ${st.schedule_till})` : ""}. Клиенты почти не найдут свободного времени.`,
        fix: "Заполните график (yclients_set_schedule) минимум на 4 недели вперёд.",
        ids: [id]
      });
    }
  }

  // 9. Subscriptions
  const live = abonements.filter(a => !a.is_archived);
  if (abonements.length && !live.length) {
    out.push({ severity: "info", code: "no_active_abonements", message: "Все абонементы в архиве." });
  }
  for (const a of live) {
    if (a.online_sale_price && a.cost && a.online_sale_price !== a.cost) {
      out.push({ severity: "info", code: "abonement_price_diff", message: `Абонемент «${a.title}» (${a.id}): цена ${a.cost} ₽, а при онлайн-продаже ${a.online_sale_price} ₽.`, ids: [a.id] });
    }
  }

  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}
