import { InlineKeyboard } from 'grammy';
import { addDaysIso } from './digest';
import { normalizeCategory } from './ogfFinance';
import { formatIsoDateRu } from './ogfImport';
import { escapeTelegramHtml, truncateLabel } from './stockSearch';

const NBSP = '\u00A0';
const OGF_LOW_DEFAULT_DAYS = 7;
const OGF_LOW_MIN_DAYS = 1;
const OGF_LOW_MAX_DAYS = 90;

/**
 * Форматирует количество с неразрывными пробелами тысяч и до 3 знаков после точки.
 */
function formatOgfQuantity(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 1000) / 1000;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const [intPart, fracPart] = normalized.toFixed(3).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  const trimmedFrac = fracPart ? fracPart.replace(/0+$/, '') : '';
  return trimmedFrac ? `${formattedInt}.${trimmedFrac}` : formattedInt;
}

/**
 * Форматирует денежную сумму с неразрывными пробелами тысяч.
 */
function formatOgfMoney(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 100) / 100;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const [intPart, fracPart] = normalized.toFixed(2).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  const trimmedFrac = fracPart ? fracPart.replace(/0+$/, '') : '';
  return trimmedFrac ? `${formattedInt}.${trimmedFrac}` : formattedInt;
}

export const OGF_ANOMALIES_OVERVIEW_LIMIT = 3;
export const OGF_ANOMALIES_PAGE_SIZE = 20;
export const OGF_ANOMALIES_MIN_WEEKS = 4;
export const OGF_ANOMALIES_MIN_STALE_DAYS = 30;
export const OGF_ANOMALIES_NAME_MAX_LEN = 46;
export const OGF_MAX_TELEGRAM_MESSAGE_LEN = 4096;

/**
 * Допустимые типы аномалий ОГФ, возвращаемые SQL-функцией ogf_anomalies.
 */
export type OgfAnomalyType =
  | 'real_growth'
  | 'new_or_revived'
  | 'stop'
  | 'stale'
  | 'errors'
  | 'money_jump';

/**
 * Покрытие одной календарной недели (пн–вс) отчётами ОГФ.
 */
export interface OgfWeekCoverage {
  week_start: string;
  covered_days: number;
  is_complete: boolean;
}

/**
 * Агрегированные метаданные истории отчётов ОГФ из SQL-функции ogf_analysis_meta.
 */
export interface OgfAnalysisMeta {
  complete_weeks: number;
  covered_days: number;
  crossed_reports_count: number;
  last_complete_week_start: string | null;
  last_complete_week_end: string | null;
  max_date_to: string | null;
  week_coverages: OgfWeekCoverage[];
}

/**
 * Строка недельного расхода позиции из SQL-функции ogf_weeks.
 */
export interface OgfWeekEntry {
  week_start: string;
  code: string;
  name: string;
  unit: string;
  category: string | null;
  expense_qty: number;
  expense_sum: number;
  covered_days: number;
  is_complete: boolean;
}

/**
 * Строка обнаруженной аномалии из SQL-функции ogf_anomalies.
 */
export interface OgfAnomalyRow {
  anomaly_type: OgfAnomalyType;
  code: string;
  name: string;
  unit: string;
  category: string | null;
  week_start: string | null;
  week_end: string | null;
  current_qty: number;
  baseline_qty: number;
  ratio: number | null;
  diff_qty: number;
  current_sum: number;
  baseline_sum: number;
  diff_sum: number;
  closing_qty: number;
  closing_sum: number;
  days_without_expense: number | null;
  error_reason: string | null;
  report_date: string | null;
}

/**
 * Настраиваемые параметры анализа и аномалий ОГФ в таблице meta.
 */
export interface OgfParams {
  ogf_growth_ratio: number;
  ogf_growth_base_floor: number;
  ogf_growth_base_floor_sum: number;
  ogf_min_units: number;
  ogf_min_sum: number;
  ogf_money_jump_ratio: number;
  ogf_low_days: number;
}

export type OgfParamKey = keyof OgfParams;

export interface OgfParamDefinition {
  key: OgfParamKey;
  defaultValue: number;
  min: number;
  max: number;
  integerOnly: boolean;
  label: string;
  hint: string;
}

/**
 * Справочник настраиваемых параметров ОГФ и ограничений их значений.
 */
export const OGF_PARAM_DEFS: Record<OgfParamKey, OgfParamDefinition> = {
  ogf_growth_ratio: {
    key: 'ogf_growth_ratio',
    defaultValue: 1.5,
    min: 1.01,
    max: 100,
    integerOnly: false,
    label: 'Кратность роста расхода',
    hint: 'во сколько раз расход недели должен превысить среднее (по умолчанию 1.5)',
  },
  ogf_growth_base_floor: {
    key: 'ogf_growth_base_floor',
    defaultValue: 2,
    min: 0,
    max: 1_000_000,
    integerOnly: false,
    label: 'Порог базового кол-ва для реального роста (ед./нед)',
    hint: 'ниже этого среднего кол-ва рост считается «Начали часто расходовать» (по умолчанию 2)',
  },
  ogf_growth_base_floor_sum: {
    key: 'ogf_growth_base_floor_sum',
    defaultValue: 2000,
    min: 0,
    max: 1_000_000_000,
    integerOnly: false,
    label: 'Порог базовой суммы для реального роста (в учётных ценах)',
    hint: 'ниже этой средней суммы/нед рост считается «Начали часто расходовать» (по умолчанию 2000)',
  },
  ogf_min_units: {
    key: 'ogf_min_units',
    defaultValue: 5,
    min: 0.001,
    max: 1_000_000,
    integerOnly: false,
    label: 'Минимальный прирост / расход (ед.)',
    hint: 'минимальное изменение или база в натуральных единицах (по умолчанию 5)',
  },
  ogf_min_sum: {
    key: 'ogf_min_sum',
    defaultValue: 5000,
    min: 0,
    max: 1_000_000_000,
    integerOnly: false,
    label: 'Минимальная сумма (в учётных ценах)',
    hint: 'порог прироста суммы или остатка залежей (по умолчанию 5000)',
  },
  ogf_money_jump_ratio: {
    key: 'ogf_money_jump_ratio',
    defaultValue: 1.3,
    min: 1.01,
    max: 100,
    integerOnly: false,
    label: 'Кратность скачка в деньгах',
    hint: 'порог роста суммы расхода по складу или категории (по умолчанию 1.3)',
  },
  ogf_low_days: {
    key: 'ogf_low_days',
    defaultValue: OGF_LOW_DEFAULT_DAYS,
    min: OGF_LOW_MIN_DAYS,
    max: OGF_LOW_MAX_DAYS,
    integerOnly: true,
    label: 'Порог «Скоро закончится» (дн.)',
    hint: 'запас в днях для предупреждений в сводке ОГФ (по умолчанию 7)',
  },
};

export const OGF_PARAM_KEYS = Object.keys(OGF_PARAM_DEFS) as OgfParamKey[];

export const DEFAULT_OGF_PARAMS: OgfParams = {
  ogf_growth_ratio: OGF_PARAM_DEFS.ogf_growth_ratio.defaultValue,
  ogf_growth_base_floor: OGF_PARAM_DEFS.ogf_growth_base_floor.defaultValue,
  ogf_growth_base_floor_sum: OGF_PARAM_DEFS.ogf_growth_base_floor_sum.defaultValue,
  ogf_min_units: OGF_PARAM_DEFS.ogf_min_units.defaultValue,
  ogf_min_sum: OGF_PARAM_DEFS.ogf_min_sum.defaultValue,
  ogf_money_jump_ratio: OGF_PARAM_DEFS.ogf_money_jump_ratio.defaultValue,
  ogf_low_days: OGF_PARAM_DEFS.ogf_low_days.defaultValue,
};

const OGF_SECTION_ORDER: readonly OgfAnomalyType[] = [
  'real_growth',
  'new_or_revived',
  'stop',
  'stale',
  'errors',
  'money_jump',
];

interface SectionMetaConfig {
  type: OgfAnomalyType;
  icon: string;
  title: string;
  shortTitle: string;
  summaryLabel: string;
  emptyText: string;
}

const SECTION_CONFIGS: Record<OgfAnomalyType, SectionMetaConfig> = {
  real_growth: {
    type: 'real_growth',
    icon: '📈',
    title: 'Расход вырос',
    shortTitle: 'Рост',
    summaryLabel: 'Рост',
    emptyText: 'Реального роста расхода не обнаружено.',
  },
  new_or_revived: {
    type: 'new_or_revived',
    icon: '🆕',
    title: 'Начали часто расходовать',
    shortTitle: 'Начали расходовать',
    summaryLabel: 'Начали расходовать',
    emptyText: 'Позиций с резким стартом с низкой базы нет.',
  },
  stop: {
    type: 'stop',
    icon: '⏸',
    title: 'Остановка',
    shortTitle: 'Остановка',
    summaryLabel: 'Остановка',
    emptyText: 'Остановок расхода при наличии остатка нет.',
  },
  stale: {
    type: 'stale',
    icon: '📦',
    title: 'Залежи',
    shortTitle: 'Залежи',
    summaryLabel: 'Залежи',
    emptyText: 'Позиций без движения за 30 дней не обнаружено.',
  },
  errors: {
    type: 'errors',
    icon: '⚠️',
    title: 'Ошибки учёта',
    shortTitle: 'Ошибки',
    summaryLabel: 'Ошибки',
    emptyText: 'Ошибок учёта и отрицательных остатков нет.',
  },
  money_jump: {
    type: 'money_jump',
    icon: '💰',
    title: 'Скачок в деньгах',
    shortTitle: 'Деньги',
    summaryLabel: 'Скачок в деньгах',
    emptyText: 'Скачков расхода в учётных ценах не обнаружено.',
  },
};

/**
 * Разбирает аргументы команды /ogf_set <параметр> <значение>.
 */
export function parseOgfSetArg(
  text: string | undefined,
):
  | { ok: true; key: OgfParamKey; value: number; formattedValue: string }
  | { ok: false; error: string } {
  const trimmed = text?.trim() ?? '';
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  if (parts.length !== 3) {
    return {
      ok: false,
      error:
        'Формат: /ogf_set <параметр> <значение>\nПример: /ogf_set ogf_growth_ratio 1.5\nСписок параметров: /ogf_params',
    };
  }

  const rawKey = parts[1].trim().toLowerCase();
  if (!(rawKey in OGF_PARAM_DEFS)) {
    return {
      ok: false,
      error: `Неизвестный параметр «${parts[1]}».\nДоступные параметры: ${OGF_PARAM_KEYS.join(', ')}`,
    };
  }

  const def = OGF_PARAM_DEFS[rawKey as OgfParamKey];
  const normalizedNum = parts[2].trim().replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(normalizedNum)) {
    return {
      ok: false,
      error: `Значение параметра «${def.key}» должно быть неотрицательным числом.`,
    };
  }

  const num = Number(normalizedNum);
  if (!Number.isFinite(num) || num < def.min || num > def.max) {
    return {
      ok: false,
      error: `Значение «${def.key}» должно быть от ${def.min} до ${def.max}.`,
    };
  }

  if (def.integerOnly && !Number.isInteger(num)) {
    return {
      ok: false,
      error: `Значение «${def.key}» должно быть целым числом от ${def.min} до ${def.max}.`,
    };
  }

  const cleanValue = def.integerOnly ? Math.trunc(num) : Math.round(num * 1000) / 1000;
  return {
    ok: true,
    key: def.key,
    value: cleanValue,
    formattedValue: String(cleanValue),
  };
}

/**
 * Форматирует текущие значения параметров ОГФ для ответа команды /ogf_params.
 */
export function formatOgfParamsView(params: OgfParams): string {
  const lines = ['⚙️ <b>Параметры анализа ОГФ</b>', ''];
  for (const key of OGF_PARAM_KEYS) {
    const def = OGF_PARAM_DEFS[key];
    const current = params[key];
    lines.push(
      `• <code>${def.key}</code> = <b>${current}</b>\n  ${escapeTelegramHtml(def.label)} — ${escapeTelegramHtml(def.hint)}`,
    );
  }
  lines.push('', 'Изменить параметр: <code>/ogf_set параметр значение</code>');
  return lines.join('\n');
}

/**
 * Преобразует дату YYYY-MM-DD в короткую строку ДД.ММ.
 */
function formatIsoDateShortRu(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  return `${m[3]}.${m[2]}`;
}

/**
 * Форматирует кратность (например ×1.8 или ×3).
 */
function formatRatioBadge(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) {
    return '';
  }
  const rounded = Math.round(ratio * 10) / 10;
  return `×${String(rounded).replace(/\.0$/, '')}`;
}

/**
 * Возвращает понедельник календарной недели (пн–вс) для даты YYYY-MM-DD (понедельник по ISO-8601).
 */
export function getIsoWeekStartAlmaty(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  // getUTCDay(): 0 = вс, 1 = пн ... 6 = сб
  const dow = d.getUTCDay();
  const offsetToMonday = dow === 0 ? -6 : 1 - dow;
  return addDaysIso(isoDate, offsetToMonday);
}

/**
 * Перебирает все календарные даты YYYY-MM-DD от dateFrom до dateTo включительно.
 */
function expandDateRangeIso(dateFrom: string, dateTo: string): string[] {
  const dates: string[] = [];
  let cursor = dateFrom;
  let guard = 0;
  while (cursor <= dateTo && guard < 500) {
    dates.push(cursor);
    cursor = addDaysIso(cursor, 1);
    guard += 1;
  }
  return dates;
}

/**
 * Входная структура отчёта для эталонного TS-расчёта недель и аномалий (для модульных тестов).
 */
export interface OgfRawReportInput {
  id: number;
  date_from: string;
  date_to: string;
  uploaded_at?: string;
}

/**
 * Входная строка позиции ведомости для эталонного TS-расчёта недель и аномалий.
 */
export interface OgfRawLedgerInput {
  report_id: number;
  code: string;
  name: string;
  unit: string;
  category: string | null;
  opening_qty: number;
  receipt_qty: number;
  expense_qty: number;
  closing_qty: number;
  expense_sum: number;
  closing_sum: number;
}

/**
 * Эталонный TS-расчёт метаданных покрытия неделями и днями (зеркалит SQL-функцию ogf_analysis_meta).
 */
export function computeOgfAnalysisMetaFromReports(
  reports: OgfRawReportInput[],
): OgfAnalysisMeta {
  if (reports.length === 0) {
    return {
      complete_weeks: 0,
      covered_days: 0,
      crossed_reports_count: 0,
      last_complete_week_start: null,
      last_complete_week_end: null,
      max_date_to: null,
      week_coverages: [],
    };
  }

  let maxDateTo = reports[0].date_to;
  const allCoveredDays = new Set<string>();
  const weekDaysMap = new Map<string, Set<string>>();
  let crossedCount = 0;

  for (const rep of reports) {
    if (rep.date_to > maxDateTo) {
      maxDateTo = rep.date_to;
    }
    for (const dayIso of expandDateRangeIso(rep.date_from, rep.date_to)) {
      allCoveredDays.add(dayIso);
    }

    const wStart = getIsoWeekStartAlmaty(rep.date_from);
    const wEnd = getIsoWeekStartAlmaty(rep.date_to);
    if (wStart !== wEnd) {
      crossedCount += 1;
      continue;
    }

    const set = weekDaysMap.get(wStart) ?? new Set<string>();
    for (const dayIso of expandDateRangeIso(rep.date_from, rep.date_to)) {
      set.add(dayIso);
    }
    weekDaysMap.set(wStart, set);
  }

  const weekCoverages: OgfWeekCoverage[] = Array.from(weekDaysMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([weekStart, daysSet]) => ({
      week_start: weekStart,
      covered_days: daysSet.size,
      is_complete: daysSet.size === 7,
    }));

  const completeList = weekCoverages.filter((w) => w.is_complete);
  const lastComplete = completeList[0]?.week_start ?? null;

  return {
    complete_weeks: completeList.length,
    covered_days: allCoveredDays.size,
    crossed_reports_count: crossedCount,
    last_complete_week_start: lastComplete,
    last_complete_week_end: lastComplete ? addDaysIso(lastComplete, 6) : null,
    max_date_to: maxDateTo,
    week_coverages: weekCoverages,
  };
}

/**
 * Эталонный TS-расчёт недельного расхода (зеркалит SQL-функцию ogf_weeks).
 */
export function computeOgfWeeksFromReports(
  reports: OgfRawReportInput[],
  ledger: OgfRawLedgerInput[],
  limitWeeks = 8,
): OgfWeekEntry[] {
  if (reports.length === 0) {
    return [];
  }
  let maxDateTo = reports[0].date_to;
  for (const r of reports) {
    if (r.date_to > maxDateTo) {
      maxDateTo = r.date_to;
    }
  }
  const latestWeek = getIsoWeekStartAlmaty(maxDateTo);
  const minWeek =
    limitWeeks > 0 ? addDaysIso(latestWeek, -((limitWeeks - 1) * 7)) : null;

  const inWeekById = new Map<number, OgfRawReportInput & { weekStart: string }>();
  const weekDays = new Map<string, Set<string>>();

  for (const r of reports) {
    const wFrom = getIsoWeekStartAlmaty(r.date_from);
    const wTo = getIsoWeekStartAlmaty(r.date_to);
    if (wFrom !== wTo) {
      continue;
    }
    if (minWeek && wFrom < minWeek) {
      continue;
    }
    inWeekById.set(r.id, { ...r, weekStart: wFrom });
    const set = weekDays.get(wFrom) ?? new Set<string>();
    for (const d of expandDateRangeIso(r.date_from, r.date_to)) {
      set.add(d);
    }
    weekDays.set(wFrom, set);
  }

  const aggMap = new Map<
    string,
    {
      weekStart: string;
      code: string;
      name: string;
      unit: string;
      category: string | null;
      expense_qty: number;
      expense_sum: number;
      latestSortKey: string;
    }
  >();

  for (const row of ledger) {
    const rep = inWeekById.get(row.report_id);
    if (!rep) {
      continue;
    }
    const key = `${rep.weekStart}::${row.code}`;
    const sortKey = `${rep.date_to}|${rep.date_from}|${String(rep.id).padStart(10, '0')}`;
    const existing = aggMap.get(key);
    if (!existing) {
      aggMap.set(key, {
        weekStart: rep.weekStart,
        code: row.code,
        name: row.name,
        unit: row.unit,
        category: row.category,
        expense_qty: row.expense_qty,
        expense_sum: row.expense_sum,
        latestSortKey: sortKey,
      });
    } else {
      existing.expense_qty += row.expense_qty;
      existing.expense_sum += row.expense_sum;
      if (sortKey > existing.latestSortKey) {
        existing.name = row.name;
        existing.unit = row.unit;
        existing.category = row.category;
        existing.latestSortKey = sortKey;
      }
    }
  }

  const result: OgfWeekEntry[] = [];
  for (const entry of aggMap.values()) {
    const covDays = weekDays.get(entry.weekStart)?.size ?? 0;
    result.push({
      week_start: entry.weekStart,
      code: entry.code,
      name: entry.name,
      unit: entry.unit,
      category: entry.category,
      expense_qty: entry.expense_qty,
      expense_sum: entry.expense_sum,
      covered_days: covDays,
      is_complete: covDays === 7,
    });
  }

  return result.sort((a, b) => {
    const wCmp = b.week_start.localeCompare(a.week_start);
    if (wCmp !== 0) return wCmp;
    if (b.expense_qty !== a.expense_qty) return b.expense_qty - a.expense_qty;
    return a.name.localeCompare(b.name, 'ru');
  });
}

/**
 * Эталонный TS-расчёт всех 5 правил аномалий (зеркалит SQL-функцию ogf_anomalies для тестирования).
 */
export function computeOgfAnomaliesFromData(params: {
  reports: OgfRawReportInput[];
  ledger: OgfRawLedgerInput[];
  ogfParams?: Partial<OgfParams>;
}): OgfAnomalyRow[] {
  const { reports, ledger } = params;
  if (reports.length === 0) {
    return [];
  }

  const cfg: OgfParams = {
    ...DEFAULT_OGF_PARAMS,
    ...params.ogfParams,
  };

  const sortedReports = [...reports].sort((a, b) => {
    const dTo = b.date_to.localeCompare(a.date_to);
    if (dTo !== 0) return dTo;
    const dFrom = b.date_from.localeCompare(a.date_from);
    if (dFrom !== 0) return dFrom;
    return b.id - a.id;
  });

  const latestReport = sortedReports[0];
  const maxDateTo = latestReport.date_to;
  let minDateFrom = sortedReports[0].date_from;
  for (const r of sortedReports) {
    if (r.date_from < minDateFrom) {
      minDateFrom = r.date_from;
    }
  }

  const reportById = new Map<number, OgfRawReportInput>(
    reports.map((r) => [r.id, r]),
  );

  // Метаданные позиций из самого свежего отчёта по каждой позиции и закрывающие остатки последнего отчёта
  const latestItemMeta = new Map<
    string,
    { name: string; unit: string; category: string | null; sortKey: string }
  >();
  const latestClosing = new Map<string, { closing_qty: number; closing_sum: number }>();

  for (const row of ledger) {
    const rep = reportById.get(row.report_id);
    if (!rep) continue;
    const sortKey = `${rep.date_to}|${rep.date_from}|${String(rep.id).padStart(10, '0')}`;
    const prev = latestItemMeta.get(row.code);
    if (!prev || sortKey > prev.sortKey) {
      latestItemMeta.set(row.code, {
        name: row.name,
        unit: row.unit,
        category: row.category,
        sortKey,
      });
    }
    if (row.report_id === latestReport.id) {
      latestClosing.set(row.code, {
        closing_qty: row.closing_qty,
        closing_sum: row.closing_sum,
      });
    }
  }

  const meta = computeOgfAnalysisMetaFromReports(reports);
  const completeWeeks = meta.week_coverages
    .filter((w) => w.is_complete)
    .map((w) => w.week_start);

  const lastWeekStart = completeWeeks[0] ?? null;
  const prevWeekStarts = completeWeeks.slice(1, 5);
  const hasEnoughWeeks = Boolean(lastWeekStart && prevWeekStarts.length >= 3);

  const anomalies: OgfAnomalyRow[] = [];

  if (hasEnoughWeeks && lastWeekStart) {
    const inWeekReports = new Map<number, string>();
    for (const r of reports) {
      const w1 = getIsoWeekStartAlmaty(r.date_from);
      const w2 = getIsoWeekStartAlmaty(r.date_to);
      if (w1 === w2) {
        inWeekReports.set(r.id, w1);
      }
    }

    const prevSet = new Set(prevWeekStarts);
    const lastWeekItems = new Map<string, { qty: number; sum: number }>();
    const prevWeekItems = new Map<string, { qty: number; sum: number }>();

    let lastMoneyAll = 0;
    let prevMoneyAllTotal = 0;
    const lastMoneyCat = new Map<string, number>();
    const prevMoneyCatTotal = new Map<string, number>();

    for (const row of ledger) {
      const wStart = inWeekReports.get(row.report_id);
      if (!wStart) continue;

      const catNorm = normalizeCategory(row.category);

      if (wStart === lastWeekStart) {
        const cur = lastWeekItems.get(row.code) ?? { qty: 0, sum: 0 };
        cur.qty += row.expense_qty;
        cur.sum += row.expense_sum;
        lastWeekItems.set(row.code, cur);

        lastMoneyAll += row.expense_sum;
        lastMoneyCat.set(catNorm, (lastMoneyCat.get(catNorm) ?? 0) + row.expense_sum);
      } else if (prevSet.has(wStart)) {
        const cur = prevWeekItems.get(row.code) ?? { qty: 0, sum: 0 };
        cur.qty += row.expense_qty;
        cur.sum += row.expense_sum;
        prevWeekItems.set(row.code, cur);

        prevMoneyAllTotal += row.expense_sum;
        prevMoneyCatTotal.set(
          catNorm,
          (prevMoneyCatTotal.get(catNorm) ?? 0) + row.expense_sum,
        );
      }
    }

    const prevDivisor = prevWeekStarts.length;
    const lastWeekEnd = addDaysIso(lastWeekStart, 6);

    // 1. Рост расхода с разделением на «Расход вырос» (real_growth) и «Начали часто расходовать» (new_or_revived)
    for (const [code, cur] of lastWeekItems.entries()) {
      const prev = prevWeekItems.get(code);
      if (!prev || cur.qty <= 0 || prev.qty <= 0) continue;
      const baseQty = prev.qty / prevDivisor;
      const baseSum = prev.sum / prevDivisor;
      const ratio = cur.qty / baseQty;
      const diffQty = cur.qty - baseQty;
      const diffSum = cur.sum - baseSum;
      if (
        ratio >= cfg.ogf_growth_ratio &&
        (diffQty >= cfg.ogf_min_units || diffSum >= cfg.ogf_min_sum)
      ) {
        const itemMeta = latestItemMeta.get(code);
        const closing = latestClosing.get(code);
        if (!itemMeta) continue;

        const isLowBase =
          baseQty < cfg.ogf_growth_base_floor ||
          baseSum < cfg.ogf_growth_base_floor_sum;
        const anomalyType: OgfAnomalyType = isLowBase
          ? 'new_or_revived'
          : 'real_growth';

        anomalies.push({
          anomaly_type: anomalyType,
          code,
          name: itemMeta.name,
          unit: itemMeta.unit,
          category: itemMeta.category,
          week_start: lastWeekStart,
          week_end: lastWeekEnd,
          current_qty: cur.qty,
          baseline_qty: baseQty,
          ratio: Math.round(ratio * 10000) / 10000,
          diff_qty: diffQty,
          current_sum: cur.sum,
          baseline_sum: baseSum,
          diff_sum: diffSum,
          closing_qty: closing?.closing_qty ?? 0,
          closing_sum: closing?.closing_sum ?? 0,
          days_without_expense: null,
          error_reason: null,
          report_date: null,
        });
      }
    }

    // 2. Остановка расхода (stop)
    for (const [code, prev] of prevWeekItems.entries()) {
      const baseQty = prev.qty / prevDivisor;
      const baseSum = prev.sum / prevDivisor;
      const cur = lastWeekItems.get(code);
      const curQty = cur?.qty ?? 0;
      const closing = latestClosing.get(code);
      if (baseQty >= cfg.ogf_min_units && curQty === 0 && (closing?.closing_qty ?? 0) > 0) {
        const itemMeta = latestItemMeta.get(code);
        if (!itemMeta || !closing) continue;
        anomalies.push({
          anomaly_type: 'stop',
          code,
          name: itemMeta.name,
          unit: itemMeta.unit,
          category: itemMeta.category,
          week_start: lastWeekStart,
          week_end: lastWeekEnd,
          current_qty: 0,
          baseline_qty: baseQty,
          ratio: 0,
          diff_qty: -baseQty,
          current_sum: cur?.sum ?? 0,
          baseline_sum: baseSum,
          diff_sum: -(cur?.sum ?? 0) - baseSum,
          closing_qty: closing.closing_qty,
          closing_sum: closing.closing_sum,
          days_without_expense: null,
          error_reason: null,
          report_date: null,
        });
      }
    }

    // 5. Скачок в деньгах (money_jump): всего и по категориям
    const baseMoneyAll = prevMoneyAllTotal / prevDivisor;
    if (baseMoneyAll > 0 && lastMoneyAll / baseMoneyAll >= cfg.ogf_money_jump_ratio) {
      anomalies.push({
        anomaly_type: 'money_jump',
        code: '__ALL__',
        name: 'Все позиции',
        unit: '',
        category: null,
        week_start: lastWeekStart,
        week_end: lastWeekEnd,
        current_qty: 0,
        baseline_qty: 0,
        ratio: Math.round((lastMoneyAll / baseMoneyAll) * 10000) / 10000,
        diff_qty: 0,
        current_sum: lastMoneyAll,
        baseline_sum: baseMoneyAll,
        diff_sum: lastMoneyAll - baseMoneyAll,
        closing_qty: 0,
        closing_sum: 0,
        days_without_expense: null,
        error_reason: null,
        report_date: null,
      });
    }

    for (const [catName, curSum] of lastMoneyCat.entries()) {
      const prevTotal = prevMoneyCatTotal.get(catName) ?? 0;
      const baseSum = prevTotal / prevDivisor;
      if (baseSum > 0 && curSum / baseSum >= cfg.ogf_money_jump_ratio) {
        anomalies.push({
          anomaly_type: 'money_jump',
          code: `__CAT__:${catName}`,
          name: catName,
          unit: '',
          category: catName,
          week_start: lastWeekStart,
          week_end: lastWeekEnd,
          current_qty: 0,
          baseline_qty: 0,
          ratio: Math.round((curSum / baseSum) * 10000) / 10000,
          diff_qty: 0,
          current_sum: curSum,
          baseline_sum: baseSum,
          diff_sum: curSum - baseSum,
          closing_qty: 0,
          closing_sum: 0,
          days_without_expense: null,
          error_reason: null,
          report_date: null,
        });
      }
    }
  }

  // 3. Залежи (stale) при истории >= 30 дней
  if (meta.covered_days >= OGF_ANOMALIES_MIN_STALE_DAYS) {
    const cutoff30 = addDaysIso(maxDateTo, -29);
    const expLast30 = new Map<string, number>();
    const lastExpDate = new Map<string, string>();

    for (const row of ledger) {
      const rep = reportById.get(row.report_id);
      if (!rep) continue;
      if (rep.date_to >= cutoff30) {
        expLast30.set(row.code, (expLast30.get(row.code) ?? 0) + row.expense_qty);
      }
      if (row.expense_qty > 0) {
        const prevDate = lastExpDate.get(row.code);
        if (!prevDate || rep.date_to > prevDate) {
          lastExpDate.set(row.code, rep.date_to);
        }
      }
    }

    for (const [code, closing] of latestClosing.entries()) {
      if (closing.closing_qty <= 0 || closing.closing_sum < cfg.ogf_min_sum) {
        continue;
      }
      if ((expLast30.get(code) ?? 0) !== 0) {
        continue;
      }
      const itemMeta = latestItemMeta.get(code);
      if (!itemMeta) continue;
      const lastDate = lastExpDate.get(code);
      const fromUtc = Date.parse(`${lastDate ?? minDateFrom}T00:00:00Z`);
      const toUtc = Date.parse(`${maxDateTo}T00:00:00Z`);
      const diffDays =
        Math.round((toUtc - fromUtc) / 86_400_000) + (lastDate ? 0 : 1);

      anomalies.push({
        anomaly_type: 'stale',
        code,
        name: itemMeta.name,
        unit: itemMeta.unit,
        category: itemMeta.category,
        week_start: null,
        week_end: null,
        current_qty: 0,
        baseline_qty: 0,
        ratio: null,
        diff_qty: 0,
        current_sum: 0,
        baseline_sum: 0,
        diff_sum: 0,
        closing_qty: closing.closing_qty,
        closing_sum: closing.closing_sum,
        days_without_expense: Math.max(30, diffDays),
        error_reason: null,
        report_date: maxDateTo,
      });
    }
  }

  // 4. Ошибки учёта (errors): работает при любом числе отчётов
  const bestErrorByCode = new Map<
    string,
    { prio: number; date: string; repId: number; anomaly: OgfAnomalyRow }
  >();
  for (const row of ledger) {
    const rep = reportById.get(row.report_id);
    if (!rep) continue;
    const avail = row.opening_qty + row.receipt_qty;
    const isNeg = row.report_id === latestReport.id && row.closing_qty < 0;
    const isOverExp = row.expense_qty > avail + 0.001;
    const isBalDiff = Math.abs(avail - row.expense_qty - row.closing_qty) > 0.01;
    if (!isNeg && !isOverExp && !isBalDiff) continue;

    const prio = isNeg ? 1 : isOverExp ? 2 : 3;
    const reason = isNeg
      ? 'Отрицательный остаток'
      : isOverExp
        ? 'Расход больше остатка и прихода'
        : 'Расхождение баланса';
    const itemMeta = latestItemMeta.get(row.code);
    if (!itemMeta) continue;

    const existing = bestErrorByCode.get(row.code);
    if (
      !existing ||
      prio < existing.prio ||
      (prio === existing.prio &&
        (rep.date_to > existing.date ||
          (rep.date_to === existing.date && rep.id > existing.repId)))
    ) {
      bestErrorByCode.set(row.code, {
        prio,
        date: rep.date_to,
        repId: rep.id,
        anomaly: {
          anomaly_type: 'errors',
          code: row.code,
          name: itemMeta.name,
          unit: itemMeta.unit,
          category: itemMeta.category,
          week_start: null,
          week_end: null,
          current_qty: row.expense_qty,
          baseline_qty: avail,
          ratio: null,
          diff_qty: row.expense_qty - avail,
          current_sum: 0,
          baseline_sum: 0,
          diff_sum: 0,
          closing_qty: row.closing_qty,
          closing_sum: row.closing_sum,
          days_without_expense: null,
          error_reason: reason,
          report_date: rep.date_to,
        },
      });
    }
  }
  for (const entry of bestErrorByCode.values()) {
    anomalies.push(entry.anomaly);
  }

  return sortAnomalies(anomalies);
}

/**
 * Единая сортировка аномалий по разделам и выраженности.
 */
function sortAnomalies(rows: OgfAnomalyRow[]): OgfAnomalyRow[] {
  const secIndex = new Map<OgfAnomalyType, number>(
    OGF_SECTION_ORDER.map((t, i) => [t, i]),
  );

  return [...rows].sort((a, b) => {
    const sa = secIndex.get(a.anomaly_type) ?? 99;
    const sb = secIndex.get(b.anomaly_type) ?? 99;
    if (sa !== sb) return sa - sb;

    switch (a.anomaly_type) {
      case 'real_growth':
      case 'new_or_revived': {
        const ra = a.ratio ?? 0;
        const rb = b.ratio ?? 0;
        if (rb !== ra) return rb - ra;
        if (b.diff_qty !== a.diff_qty) return b.diff_qty - a.diff_qty;
        break;
      }
      case 'stop': {
        if (b.baseline_qty !== a.baseline_qty) return b.baseline_qty - a.baseline_qty;
        if (b.closing_qty !== a.closing_qty) return b.closing_qty - a.closing_qty;
        break;
      }
      case 'stale': {
        if (b.closing_sum !== a.closing_sum) return b.closing_sum - a.closing_sum;
        if (b.closing_qty !== a.closing_qty) return b.closing_qty - a.closing_qty;
        break;
      }
      case 'errors': {
        const absCa = Math.abs(a.closing_qty);
        const absCb = Math.abs(b.closing_qty);
        if (absCb !== absCa) return absCb - absCa;
        const absDa = Math.abs(a.diff_qty);
        const absDb = Math.abs(b.diff_qty);
        if (absDb !== absDa) return absDb - absDa;
        break;
      }
      case 'money_jump': {
        const aAll = a.code === '__ALL__' ? 1 : 0;
        const bAll = b.code === '__ALL__' ? 1 : 0;
        if (bAll !== aAll) return bAll - aAll;
        const ra = a.ratio ?? 0;
        const rb = b.ratio ?? 0;
        if (rb !== ra) return rb - ra;
        if (b.diff_sum !== a.diff_sum) return b.diff_sum - a.diff_sum;
        break;
      }
    }

    return a.name.localeCompare(b.name, 'ru');
  });
}

/**
 * Форматирует одну аномалию одной понятной человеческой фразой с учётом прав на суммы (₸).
 */
function formatSingleAnomalyItem(
  row: OgfAnomalyRow,
  index: number,
  nameMaxLen: number,
  canSeeMoney: boolean,
): string {
  const safeName = escapeTelegramHtml(truncateLabel(row.name, nameMaxLen));
  const safeUnit = escapeTelegramHtml(row.unit);
  const unitSuffix = safeUnit ? ` ${safeUnit}` : '';

  switch (row.anomaly_type) {
    case 'real_growth': {
      const baseStr = formatOgfQuantity(row.baseline_qty);
      const curStr = formatOgfQuantity(row.current_qty);
      const approxMoney =
        canSeeMoney && row.current_sum > 0
          ? ` (≈${formatOgfMoney(row.current_sum)} ₸)`
          : '';
      return `${index}. ${safeName} — за неделю <b>${curStr}${unitSuffix}</b>${approxMoney}, обычно ~${baseStr}${unitSuffix}. Расход вырос.`;
    }

    case 'new_or_revived': {
      const baseStr = formatOgfQuantity(row.baseline_qty);
      const curStr = formatOgfQuantity(row.current_qty);
      const approxMoney =
        canSeeMoney && row.current_sum > 0
          ? ` (≈${formatOgfMoney(row.current_sum)} ₸)`
          : '';
      return `${index}. ${safeName} — за неделю <b>${curStr}${unitSuffix}</b>${approxMoney}, обычно ~${baseStr}${unitSuffix}. Начали часто расходовать.`;
    }

    case 'stop': {
      const baseStr = formatOgfQuantity(row.baseline_qty);
      return `${index}. ${safeName} — обычно ~${baseStr}${unitSuffix}/нед, на прошлой неделе 0.`;
    }

    case 'stale': {
      const closeStr = formatOgfQuantity(row.closing_qty);
      const days = row.days_without_expense ?? 30;
      if (canSeeMoney) {
        return `${index}. ${safeName} — остаток на <b>${formatOgfMoney(row.closing_sum)} ₸</b>, не расходуется ${days} дн.`;
      }
      return `${index}. ${safeName} — остаток <b>${closeStr}${unitSuffix}</b>, не расходуется ${days} дн.`;
    }

    case 'errors': {
      const closeAbs = formatOgfQuantity(Math.abs(row.closing_qty));
      const signedClose = row.closing_qty < 0 ? `−${closeAbs}` : closeAbs;
      if (row.error_reason === 'Отрицательный остаток') {
        return `${index}. ${safeName} — отрицательный остаток (${signedClose}${unitSuffix}).`;
      }
      if (row.error_reason === 'Расход больше остатка и прихода') {
        const expStr = formatOgfQuantity(row.current_qty);
        const availStr = formatOgfQuantity(row.baseline_qty);
        return `${index}. ${safeName} — расход (${expStr}${unitSuffix}) больше остатка и прихода (${availStr}${unitSuffix}).`;
      }
      const reason = escapeTelegramHtml((row.error_reason ?? 'ошибка учёта').toLowerCase());
      return `${index}. ${safeName} — ${reason} (остаток ${signedClose}${unitSuffix}).`;
    }

    case 'money_jump': {
      const titleLabel =
        row.code === '__ALL__'
          ? '<b>Все позиции</b>'
          : `Категория: <b>${escapeTelegramHtml(truncateLabel(row.name, nameMaxLen))}</b>`;
      const baseSumStr = formatOgfMoney(row.baseline_sum);
      const curSumStr = formatOgfMoney(row.current_sum);
      const ratioStr = formatRatioBadge(row.ratio);
      return `${index}. ${titleLabel} — за неделю <b>${curSumStr} ₸</b>, обычно ~${baseSumStr} ₸ (${ratioStr}).`;
    }
  }
}

/**
 * Собирает экран раздела «🚨 Аномалии»:
 * - обзор: строка счётчиков наверху + не более 3 строк на тип + кнопки «Показать N: <тип>» (открываются отдельным сообщением по 20 позиций);
 * - детали раздела: пагинация по 20 позиций.
 */
export function formatOgfAnomaliesView(params: {
  meta: OgfAnalysisMeta;
  anomalies: OgfAnomalyRow[];
  canSeeMoney: boolean;
  section?: OgfAnomalyType | null;
  page?: number;
  pageSize?: number;
  overviewLimit?: number;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? OGF_ANOMALIES_PAGE_SIZE;
  const overviewLimit = params.overviewLimit ?? OGF_ANOMALIES_OVERVIEW_LIMIT;
  const visibleSections = params.canSeeMoney
    ? OGF_SECTION_ORDER
    : OGF_SECTION_ORDER.filter((s) => s !== 'money_jump');

  const selectedSection: OgfAnomalyType | null =
    params.section && visibleSections.includes(params.section)
      ? params.section
      : null;

  const bySection = new Map<OgfAnomalyType, OgfAnomalyRow[]>();
  for (const s of visibleSections) {
    bySection.set(s, []);
  }
  const sortedAll = sortAnomalies(params.anomalies);
  for (const row of sortedAll) {
    if (!params.canSeeMoney && row.anomaly_type === 'money_jump') {
      continue;
    }
    const list = bySection.get(row.anomaly_type);
    if (list) {
      list.push(row);
    }
  }

  const checkRequirementNotice = (sec: OgfAnomalyType): string | null => {
    switch (sec) {
      case 'real_growth':
      case 'new_or_revived':
      case 'stop':
      case 'money_jump':
        if (params.meta.complete_weeks < OGF_ANOMALIES_MIN_WEEKS) {
          return `Для этого раздела нужно минимум ${OGF_ANOMALIES_MIN_WEEKS} полные недели, загружено ${params.meta.complete_weeks}.`;
        }
        return null;
      case 'stale':
        if (params.meta.covered_days < OGF_ANOMALIES_MIN_STALE_DAYS) {
          return `Для этого раздела нужно минимум ${OGF_ANOMALIES_MIN_STALE_DAYS} дней с отчётами, загружено ${params.meta.covered_days}.`;
        }
        return null;
      case 'errors':
        return null;
    }
  };

  const buildHeaderLines = (): string[] => {
    const lines = [
      '🚨 <b>Аномалии ОГФ</b>',
      `Данные: <b>${params.meta.complete_weeks}</b> полных недель, <b>${params.meta.covered_days}</b> дней с отчётами`,
    ];
    if (params.meta.crossed_reports_count > 0) {
      lines.push(
        `Отчётов на стыке недель (не в недельном расчёте): ${params.meta.crossed_reports_count}`,
      );
    }
    if (params.meta.last_complete_week_start && params.meta.last_complete_week_end) {
      lines.push(
        `Последняя полная неделя: ${formatIsoDateShortRu(params.meta.last_complete_week_start)}–${formatIsoDateShortRu(params.meta.last_complete_week_end)}`,
      );
    }
    if (params.canSeeMoney) {
      lines.push('<i>Суммы в ₸ указаны в учётных ценах.</i>');
    }
    return lines;
  };

  // Режим просмотра конкретного раздела (до 20 позиций на сообщение)
  if (selectedSection) {
    const secCfg = SECTION_CONFIGS[selectedSection];
    const secRows = bySection.get(selectedSection) ?? [];
    const totalCount = secRows.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const safePage = Math.max(1, Math.min(params.page ?? 1, totalPages));
    const startIdx = (safePage - 1) * pageSize;
    const pageRows = secRows.slice(startIdx, startIdx + pageSize);
    const reqNotice = checkRequirementNotice(selectedSection);

    const keyboard = new InlineKeyboard();
    if (totalPages > 1) {
      if (safePage > 1) {
        keyboard.text('⬅️ Назад', `ogfa:sec:${selectedSection}:${safePage - 1}`);
      }
      keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
      if (safePage < totalPages) {
        keyboard.text('Вперёд ➡️', `ogfa:sec:${selectedSection}:${safePage + 1}`);
      }
      keyboard.row();
    }
    keyboard
      .text('⬅️ Ко всем разделам', 'ogfa:overview')
      .text('⬅️ Меню ОГФ', 'ogf:menu:home');

    const renderSection = (nameMaxLen: number): string => {
      const lines = [
        ...buildHeaderLines(),
        '',
        `${secCfg.icon} <b>${secCfg.title}</b> (${totalCount})`,
      ];
      if (reqNotice) {
        lines.push(reqNotice);
        return lines.join('\n');
      }
      if (pageRows.length === 0) {
        lines.push(secCfg.emptyText);
        return lines.join('\n');
      }
      pageRows.forEach((row, idx) => {
        lines.push(
          formatSingleAnomalyItem(row, startIdx + idx + 1, nameMaxLen, params.canSeeMoney),
        );
      });
      return lines.join('\n');
    };

    let nameMax = OGF_ANOMALIES_NAME_MAX_LEN;
    let text = renderSection(nameMax);
    while (text.length > OGF_MAX_TELEGRAM_MESSAGE_LEN && nameMax > 14) {
      nameMax = Math.max(14, nameMax - 8);
      text = renderSection(nameMax);
    }
    return { text, replyMarkup: keyboard };
  }

  // Режим общего обзора: строка счётчиков наверху + не более 3 строк на раздел + кнопки «Показать N: <тип>»
  const keyboard = new InlineKeyboard();
  const moreSections: Array<{ cfg: SectionMetaConfig; count: number }> = [];
  for (const sec of visibleSections) {
    const reqNotice = checkRequirementNotice(sec);
    const rows = reqNotice ? [] : (bySection.get(sec) ?? []);
    if (rows.length > overviewLimit) {
      moreSections.push({ cfg: SECTION_CONFIGS[sec], count: rows.length });
    }
  }
  moreSections.forEach((entry, idx) => {
    if (idx > 0 && idx % 2 === 0) {
      keyboard.row();
    }
    keyboard.text(
      `Показать ${entry.count}: ${entry.cfg.shortTitle}`,
      `ogfa:sec:${entry.cfg.type}:1`,
    );
  });
  if (moreSections.length > 0) {
    keyboard.row();
  }
  keyboard.text('⬅️ Меню ОГФ', 'ogf:menu:home');

  const summaryParts = visibleSections.map((sec) => {
    const cfg = SECTION_CONFIGS[sec];
    const reqNotice = checkRequirementNotice(sec);
    const count = reqNotice ? 0 : (bySection.get(sec)?.length ?? 0);
    return `${cfg.summaryLabel}: <b>${count}</b>`;
  });
  const summaryLine = summaryParts.join(' · ');

  const renderOverview = (nameMaxLen: number, perSecLimit: number): string => {
    const lines = [...buildHeaderLines(), summaryLine];
    for (const sec of visibleSections) {
      const cfg = SECTION_CONFIGS[sec];
      const reqNotice = checkRequirementNotice(sec);
      const secRows = reqNotice ? [] : (bySection.get(sec) ?? []);

      lines.push('', `${cfg.icon} <b>${cfg.title}</b> (${secRows.length})`);
      if (reqNotice) {
        lines.push(reqNotice);
        continue;
      }
      if (secRows.length === 0) {
        lines.push(cfg.emptyText);
        continue;
      }

      const slice = secRows.slice(0, perSecLimit);
      slice.forEach((row, idx) => {
        lines.push(
          formatSingleAnomalyItem(row, idx + 1, nameMaxLen, params.canSeeMoney),
        );
      });
      if (secRows.length > slice.length) {
        lines.push(`… и ещё ${secRows.length - slice.length} (см. «Показать ${secRows.length}: ${cfg.shortTitle}»)`);
      }
    }
    return lines.join('\n');
  };

  let nameMax = OGF_ANOMALIES_NAME_MAX_LEN;
  let perSecLimit = overviewLimit;
  let text = renderOverview(nameMax, perSecLimit);
  while (text.length > OGF_MAX_TELEGRAM_MESSAGE_LEN && nameMax > 18) {
    nameMax = Math.max(18, nameMax - 8);
    text = renderOverview(nameMax, perSecLimit);
  }
  while (text.length > OGF_MAX_TELEGRAM_MESSAGE_LEN && perSecLimit > 1) {
    perSecLimit -= 1;
    text = renderOverview(nameMax, perSecLimit);
  }

  return { text, replyMarkup: keyboard };
}

/**
 * Строит график расхода позиции за 8 календарных недель (пн–вс) символами █ и числами
 * для карточки «📊 Позиция».
 */
export function buildOgf8WeekBars(params: {
  weeklyRows: OgfWeekEntry[];
  weekCoverages?: OgfWeekCoverage[];
  endDateIso: string;
  unit: string;
}): {
  lines: string[];
  hasAnyData: boolean;
} {
  const latestWeekStart = getIsoWeekStartAlmaty(params.endDateIso);
  const weekStarts: string[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    weekStarts.push(addDaysIso(latestWeekStart, -i * 7));
  }

  const qtyByWeek = new Map<string, number>();
  const covByWeek = new Map<string, { covered_days: number; is_complete: boolean }>();

  if (params.weekCoverages) {
    for (const cov of params.weekCoverages) {
      covByWeek.set(cov.week_start, {
        covered_days: cov.covered_days,
        is_complete: cov.is_complete,
      });
    }
  }

  for (const row of params.weeklyRows) {
    qtyByWeek.set(
      row.week_start,
      (qtyByWeek.get(row.week_start) ?? 0) + row.expense_qty,
    );
    if (!covByWeek.has(row.week_start)) {
      covByWeek.set(row.week_start, {
        covered_days: row.covered_days,
        is_complete: row.is_complete,
      });
    }
  }

  let maxQty = 0;
  let hasAnyData = false;
  for (const ws of weekStarts) {
    const qty = qtyByWeek.get(ws) ?? 0;
    const cov = covByWeek.get(ws);
    if (qty > 0 || (cov && cov.covered_days > 0)) {
      hasAnyData = true;
    }
    if (qty > maxQty) {
      maxQty = qty;
    }
  }

  const safeUnit = escapeTelegramHtml(params.unit);
  const BAR_WIDTH = 8;

  const lines = weekStarts.map((ws) => {
    const wEnd = addDaysIso(ws, 6);
    const label = `${formatIsoDateShortRu(ws)}–${formatIsoDateShortRu(wEnd)}`;
    const cov = covByWeek.get(ws);
    const hasReports = Boolean(cov && cov.covered_days > 0) || qtyByWeek.has(ws);

    if (!hasReports) {
      return `<code>${label}</code> · нет отчётов`;
    }

    const qty = Math.max(0, qtyByWeek.get(ws) ?? 0);
    let filled = 0;
    if (qty > 0 && maxQty > 0) {
      filled = Math.max(1, Math.min(BAR_WIDTH, Math.round((qty / maxQty) * BAR_WIDTH)));
    }
    const bar = filled > 0 ? '█'.repeat(filled) : '·';
    const partialNote =
      cov && !cov.is_complete ? ` (${cov.covered_days}/7 дн.)` : '';
    return `<code>${label}</code> ${bar} <b>${formatOgfQuantity(qty)} ${safeUnit}</b>${partialNote}`;
  });

  return { lines, hasAnyData };
}

/**
 * Форматирует заметки об аномалиях конкретной позиции для карточки «📊 Позиция».
 * Денежный скачок категорий не включается; суммы выводятся только при canSeeMoney с подписью «в учётных ценах».
 */
export function formatItemAnomaliesBlock(
  itemAnomalies: OgfAnomalyRow[],
  canSeeMoney: boolean,
): string[] {
  const filtered = itemAnomalies.filter((a) => a.anomaly_type !== 'money_jump');
  if (filtered.length === 0) {
    return [];
  }

  const lines = ['', '🚨 <b>Аномалии по позиции:</b>'];
  for (const a of filtered) {
    const safeUnit = escapeTelegramHtml(a.unit);
    switch (a.anomaly_type) {
      case 'real_growth': {
        const ratioStr = formatRatioBadge(a.ratio);
        const moneyNote =
          canSeeMoney && a.diff_sum > 0
            ? ` (+${formatOgfMoney(a.diff_sum)} в учётных ценах)`
            : '';
        lines.push(
          `• 📈 Расход вырос: было ~${formatOgfQuantity(a.baseline_qty)} → стало <b>${formatOgfQuantity(a.current_qty)} ${safeUnit}</b> (${ratioStr})${moneyNote}`,
        );
        break;
      }
      case 'new_or_revived': {
        const ratioStr = formatRatioBadge(a.ratio);
        const moneyNote =
          canSeeMoney && a.diff_sum > 0
            ? ` (+${formatOgfMoney(a.diff_sum)} в учётных ценах)`
            : '';
        lines.push(
          `• 🆕 Начали часто расходовать: было ~${formatOgfQuantity(a.baseline_qty)} → стало <b>${formatOgfQuantity(a.current_qty)} ${safeUnit}</b> (${ratioStr})${moneyNote}`,
        );
        break;
      }
      case 'stop': {
        lines.push(
          `• ⏸ Остановка расхода: было ~${formatOgfQuantity(a.baseline_qty)} ${safeUnit}/нед → <b>0</b> при остатке <b>${formatOgfQuantity(a.closing_qty)} ${safeUnit}</b>`,
        );
        break;
      }
      case 'stale': {
        const moneyNote = canSeeMoney
          ? ` (<b>${formatOgfMoney(a.closing_sum)}</b> в учётных ценах)`
          : '';
        lines.push(
          `• 📦 Залежи: нет расхода <b>${a.days_without_expense ?? 30} дн.</b>${moneyNote}`,
        );
        break;
      }
      case 'errors': {
        const reason = escapeTelegramHtml(a.error_reason ?? 'Ошибка учёта');
        const dateNote = a.report_date ? ` (${formatIsoDateRu(a.report_date)})` : '';
        lines.push(`• ⚠️ Ошибка учёта: ${reason}${dateNote}`);
        break;
      }
    }
  }
  return lines;
}

/**
 * Выбирает самые заметные аномалии (до limit штук) и возвращает их общее количество
 * с учётом прав на денежные показатели.
 */
export function rankAnomaliesForSummary(
  anomalies: OgfAnomalyRow[],
  canSeeMoney: boolean,
  limit = 3,
): { totalCount: number; top: OgfAnomalyRow[] } {
  const visible = anomalies.filter(
    (a) => canSeeMoney || a.anomaly_type !== 'money_jump',
  );

  // Оценка «заметности» для отбора топ-3 в ежедневную сводку
  const prominenceScore = (a: OgfAnomalyRow): number => {
    switch (a.anomaly_type) {
      case 'errors':
        return 10_000 + Math.abs(a.closing_qty);
      case 'money_jump':
        return 8_000 + (a.code === '__ALL__' ? 1000 : 0) + (a.ratio ?? 1) * 100;
      case 'real_growth':
        return 6_000 + (a.ratio ?? 1) * 100 + Math.min(a.diff_qty, 500);
      case 'new_or_revived':
        return 5_000 + (a.ratio ?? 1) * 80 + Math.min(a.diff_qty, 500);
      case 'stop':
        return 4_000 + Math.min(a.baseline_qty, 1000);
      case 'stale':
        return 2_000 + (canSeeMoney ? Math.min(a.closing_sum / 1000, 1000) : a.closing_qty);
    }
  };

  const ranked = [...visible].sort((a, b) => prominenceScore(b) - prominenceScore(a));
  return {
    totalCount: visible.length,
    top: ranked.slice(0, limit),
  };
}

/**
 * Форматирует компактный блок аномалий для ежедневной сводки ОГФ.
 */
export function formatSummaryAnomaliesLines(
  anomalies: OgfAnomalyRow[],
  canSeeMoney: boolean,
  nameMaxLen = 40,
): { totalCount: number; headerLine: string; itemLines: string[] } {
  const { totalCount, top } = rankAnomaliesForSummary(anomalies, canSeeMoney, 3);
  const headerLine = `🚨 Аномалий: <b>${totalCount}</b>`;
  if (totalCount === 0) {
    return { totalCount: 0, headerLine, itemLines: [] };
  }

  const itemLines = top.map((row) => {
    const safeName = escapeTelegramHtml(truncateLabel(row.name, nameMaxLen));
    const safeUnit = escapeTelegramHtml(row.unit);

    switch (row.anomaly_type) {
      case 'real_growth':
        return `• 📈 ${safeName}: ${formatRatioBadge(row.ratio)} (+${formatOgfQuantity(row.diff_qty)} ${safeUnit})`;
      case 'new_or_revived':
        return `• 🆕 ${safeName}: начали расходовать (+${formatOgfQuantity(row.diff_qty)} ${safeUnit})`;
      case 'stop':
        return `• ⏸ ${safeName}: остановка (ост. ${formatOgfQuantity(row.closing_qty)} ${safeUnit})`;
      case 'stale': {
        const moneyPart = canSeeMoney
          ? ` · ${formatOgfMoney(row.closing_sum)} в учётных ценах`
          : '';
        return `• 📦 ${safeName}: без расхода ${row.days_without_expense ?? 30} дн.${moneyPart}`;
      }
      case 'errors':
        return `• ⚠️ ${safeName}: ${escapeTelegramHtml(row.error_reason ?? 'ошибка учёта')}`;
      case 'money_jump': {
        const label =
          row.code === '__ALL__'
            ? 'Все позиции'
            : escapeTelegramHtml(truncateLabel(row.name, nameMaxLen));
        return `• 💰 ${label}: ${formatRatioBadge(row.ratio)} (${formatOgfMoney(row.current_sum)} в учётных ценах)`;
      }
    }
  });

  return { totalCount, headerLine, itemLines };
}
