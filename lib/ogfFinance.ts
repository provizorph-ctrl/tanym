import { InlineKeyboard } from 'grammy';
import { addDaysIso } from './digest';
import {
  computeOgfAnalysisMetaFromReports,
  DEFAULT_OGF_PARAMS,
  getIsoWeekStartAlmaty,
  type OgfAnalysisMeta,
  type OgfWeekCoverage,
  type OgfWeekEntry,
} from './ogfAnomalies';
import { countPeriodDaysInclusive, formatIsoDateRu } from './ogfImport';
import { formatOgfMoney } from './ogfSearch';
import { escapeTelegramHtml, truncateLabel } from './stockSearch';

const MAX_TELEGRAM_MESSAGE_LEN = 4096;
const MONEY_DIFF_EPSILON = 0.005;
const ABC_BOUNDARY_EPSILON = 1e-9;
const MAIN_VIEW_MAX_NAME_LEN = 40;
const MAIN_VIEW_MAX_LINES = 12;

/**
 * Допустимые фильтры категорий в разделах «📈 Динамика» и «💰 Деньги и ABC».
 */
export type OgfDynamicsCategoryFilter = 'all' | 'drugs' | 'imn' | 'dis';

/**
 * Канонические названия категорий ОГФ, возвращаемые единой функцией normalizeCategory.
 */
export type OgfCanonicalCategory =
  | 'Лекарства'
  | 'ИМН'
  | 'Дезсредства'
  | 'Прочее';

/**
 * Сводка по категории «Прочее» (для показа отдельной строкой при заметном весе).
 */
export interface OgfOtherCategoryStats {
  itemsCount: number;
  expenseSum: number;
  sharePct: number;
  isNoticeable: boolean;
}

/**
 * Допустимые быстрые пресеты периода для разделов «💰 Деньги и ABC» и «📄 Отчёт Excel».
 */
export type OgfPeriodPreset = '1w' | '4w' | '8w';

/**
 * Режим экрана «💰 Деньги и ABC»: краткая выжимка («Главное») или развёрнутый отчёт («Подробно»).
 */
export type OgfMoneyViewMode = 'main' | 'detail';

export const OGF_DYNAMICS_FILTER_LABELS: Record<OgfDynamicsCategoryFilter, string> = {
  all: 'Всего',
  drugs: 'Лекарства',
  imn: 'ИМН',
  dis: 'Дезсредства',
};

export const OGF_MONEY_CATEGORY_LABELS: Record<OgfDynamicsCategoryFilter, string> = {
  drugs: 'Лекарства',
  imn: 'ИМН',
  dis: 'Дезсредства',
  all: 'Всё',
};

export const OGF_DYNAMICS_FILTER_ORDER: readonly OgfDynamicsCategoryFilter[] = [
  'all',
  'drugs',
  'imn',
  'dis',
];

export const OGF_MONEY_CATEGORY_ORDER: readonly OgfDynamicsCategoryFilter[] = [
  'drugs',
  'imn',
  'dis',
  'all',
];

export const OGF_MONEY_DEFAULT_PRESET_BY_CATEGORY: Record<
  OgfDynamicsCategoryFilter,
  OgfPeriodPreset
> = {
  drugs: '4w',
  imn: '8w',
  dis: '8w',
  all: '4w',
};

export const OGF_PERIOD_PRESET_DAYS: Record<OgfPeriodPreset, number> = {
  '1w': 7,
  '4w': 28,
  '8w': 56,
};

export const OGF_PERIOD_PRESET_LABELS: Record<OgfPeriodPreset, string> = {
  '1w': 'Последняя неделя',
  '4w': '4 недели',
  '8w': '8 недель',
};

export const OGF_PERIOD_SHORT_LABELS: Record<OgfPeriodPreset, string> = {
  '1w': '1 нед',
  '4w': '4 нед',
  '8w': '8 нед',
};

/**
 * Справочная запись каталога ogf_items для подстраховки пустых category и mnn.
 */
export interface OgfCatalogItemMeta {
  code: string;
  category?: string | null;
  mnn?: string | null;
}

/**
 * Описание отчёта ОГФ для финансовой аналитики и выгрузки Excel.
 */
export interface OgfFinanceReportInput {
  id: number;
  date_from: string;
  date_to: string;
  warehouse?: string;
  uploaded_at?: string;
  items_count?: number;
}

/**
 * Строка позиции из ogf_ledger для расчёта денежной аналитики и Excel-листов.
 */
export interface OgfFinanceLedgerInput {
  report_id: number;
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  expense_qty: number;
  expense_sum: number;
  closing_qty?: number;
  closing_sum?: number;
}

/**
 * Одна неделя на графике «📈 Динамика».
 */
export interface OgfDynamicsWeekBar {
  weekStart: string;
  weekEnd: string;
  label: string;
  expenseSum: number;
  prevSum: number | null;
  changePct: number | null;
  isFromZero: boolean;
}

/**
 * Результат расчёта раздела «📈 Динамика» (последние 8 полных недель в учётных ценах).
 */
export interface OgfDynamicsResult {
  filter: OgfDynamicsCategoryFilter;
  filterLabel: string;
  totalCompleteWeeks: number;
  hasEnoughWeeks: boolean;
  weeks: OgfDynamicsWeekBar[];
  averageSum: number;
  maxWeek: OgfDynamicsWeekBar | null;
  minWeek: OgfDynamicsWeekBar | null;
}

/**
 * ABC-категория позиции по сумме расхода в деньгах.
 */
export type OgfAbcClass = 'A' | 'B' | 'C' | '—';

/**
 * Показатели одной позиции за выбранный и предыдущий периоды (без смешивания разных единиц).
 */
export interface OgfMoneyItemRow {
  code: string;
  name: string;
  mnn: string | null;
  category: string;
  unit: string;
  expenseQty: number;
  expenseSum: number;
  sharePct: number;
  cumulativeSharePct: number;
  abcClass: OgfAbcClass;
  prevExpenseQty: number;
  prevExpenseSum: number;
  diffSum: number;
  changePct: number | null;
}

/**
 * Сгруппированные показатели по ключу сравнения (нормализованный МНН или код при пустом МНН).
 */
export interface OgfMoneyKeyRow {
  key: string;
  baseName: string;
  displayName: string;
  names: string[];
  codes: string[];
  formsCount: number;
  category: string;
  expenseSum: number;
  sharePct: number;
  cumulativeSharePct: number;
  abcClass: OgfAbcClass;
  prevExpenseSum: number;
  diffSum: number;
  changePct: number | null;
  prevActiveWeeksCount: number;
  isOneOffPrevExpense: boolean;
}

/**
 * Разбивка расхода по категории товаров.
 */
export interface OgfMoneyCategoryRow {
  category: string;
  expenseSum: number;
  sharePct: number;
  prevExpenseSum: number;
  diffSum: number;
  changePct: number | null;
  itemsCount: number;
}

/**
 * Сводка одной группы ABC (A, B или C).
 */
export interface OgfAbcGroupSummary {
  group: 'A' | 'B' | 'C';
  itemsCount: number;
  itemSharePct: number;
  expenseSum: number;
  sumSharePct: number;
}

/**
 * Метаданные колонки недели (пн–вс) для листа «По неделям».
 */
export interface OgfPeriodWeekColumn {
  weekStart: string;
  weekEnd: string;
  label: string;
  coveredDays: number;
  isComplete: boolean;
}

/**
 * Полный результат денежного и ABC-анализа за период (используется и в боте, и в Excel).
 */
export interface OgfPeriodAnalytics {
  categoryFilter: OgfDynamicsCategoryFilter;
  categoryLabel: string;
  ogfMinSum: number;
  dateFrom: string;
  dateTo: string;
  periodDays: number;
  coveredDays: number;
  isIncomplete: boolean;
  crossedCurReportsCount: number;
  prevFrom: string;
  prevTo: string;
  prevCoveredDays: number;
  prevIsIncomplete: boolean;
  crossedPrevReportsCount: number;
  totalExpenseSum: number;
  prevTotalExpenseSum: number;
  totalDiffSum: number;
  totalChangePct: number | null;
  categories: OgfMoneyCategoryRow[];
  otherCategoryStats: OgfOtherCategoryStats;
  abcSummary: OgfAbcGroupSummary[];
  activeItemsCount: number;
  activeKeysCount: number;
  items: OgfMoneyItemRow[];
  mnnRows: OgfMoneyKeyRow[];
  topAItems: OgfMoneyKeyRow[];
  topGrowth: OgfMoneyKeyRow[];
  topDecline: OgfMoneyKeyRow[];
  stoppedItems: OgfMoneyKeyRow[];
  stoppedCount: number;
  weekColumns: OgfPeriodWeekColumn[];
  weeklyMoneyByCode: Record<string, Record<string, number>>;
  singleDayDates: string[];
  singleDayMoneyByCode: Record<string, Record<string, number>>;
  completeWeeksInPeriodCount: number;
}

/**
 * Форматирует YYYY-MM-DD в короткую строку ДД.ММ.
 */
function formatIsoDateShortRu(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  return `${m[3]}.${m[2]}`;
}

/**
 * Перебирает все календарные даты YYYY-MM-DD от dateFrom до dateTo включительно.
 */
function expandDateRangeIso(dateFrom: string, dateTo: string): string[] {
  const out: string[] = [];
  let cursor = dateFrom;
  let guard = 0;
  while (cursor <= dateTo && guard < 500) {
    out.push(cursor);
    cursor = addDaysIso(cursor, 1);
    guard += 1;
  }
  return out;
}

/**
 * Собирает YYYY-MM-DD с проверкой корректности календаря.
 */
function buildValidIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Разбирает пользовательский ввод произвольного периода формата «ДД.ММ.ГГГГ - ДД.ММ.ГГГГ».
 */
export function parseCustomPeriodRu(
  rawText: string | undefined,
):
  | { ok: true; dateFrom: string; dateTo: string }
  | { ok: false; error: string } {
  const normalized = (rawText ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return {
      ok: false,
      error:
        'Укажите период в формате ДД.ММ.ГГГГ - ДД.ММ.ГГГГ (например: 01.11.2026 - 30.11.2026).',
    };
  }

  const cleaned = normalized.replace(/^с\s+/iu, '');
  const match =
    /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*г\.?)?\s*(?:[-–—−]|по)\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*г\.?)?$/iu.exec(
      cleaned,
    );

  if (!match) {
    return {
      ok: false,
      error:
        'Не удалось распознать период.\nВведите две даты в формате <code>ДД.ММ.ГГГГ - ДД.ММ.ГГГГ</code>, например: <code>01.11.2026 - 30.11.2026</code>.',
    };
  }

  const dateFrom = buildValidIsoDate(
    Number(match[3]),
    Number(match[2]),
    Number(match[1]),
  );
  const dateTo = buildValidIsoDate(
    Number(match[6]),
    Number(match[5]),
    Number(match[4]),
  );

  if (!dateFrom || !dateTo) {
    return {
      ok: false,
      error:
        'Одна из дат указана неверно (несуществующий день или месяц). Проверьте ввод и попробуйте снова.',
    };
  }

  if (dateFrom > dateTo) {
    return {
      ok: false,
      error: `Дата начала (${formatIsoDateRu(dateFrom)}) не может быть позже даты окончания (${formatIsoDateRu(dateTo)}).`,
    };
  }

  const days = countPeriodDaysInclusive(dateFrom, dateTo);
  if (days > 400) {
    return {
      ok: false,
      error: `Период (${days} дн.) слишком длинный. Выберите интервал не более 400 дней.`,
    };
  }

  return { ok: true, dateFrom, dateTo };
}

/**
 * Вычисляет границы выбранного пресета периода («Последняя неделя», «4 недели», «8 недель»)
 * с опорой на последнюю полную календарную неделю (или последнюю дату отчётов, если полных недель ещё нет).
 */
export function resolvePresetPeriodRange(params: {
  preset: OgfPeriodPreset;
  reports: OgfFinanceReportInput[];
  analysisMeta?: OgfAnalysisMeta;
}): { dateFrom: string; dateTo: string } | null {
  const days = OGF_PERIOD_PRESET_DAYS[params.preset];
  const meta =
    params.analysisMeta ?? computeOgfAnalysisMetaFromReports(params.reports);

  let maxDateTo = meta.max_date_to;
  if (!maxDateTo && params.reports.length > 0) {
    maxDateTo = params.reports[0].date_to;
    for (const r of params.reports) {
      if (r.date_to > maxDateTo) {
        maxDateTo = r.date_to;
      }
    }
  }

  const anchorEnd = meta.last_complete_week_end ?? maxDateTo;
  if (!anchorEnd) {
    return null;
  }

  return {
    dateFrom: addDaysIso(anchorEnd, -(days - 1)),
    dateTo: anchorEnd,
  };
}

/**
 * Единая функция нормализации категории ОГФ (зеркало SQL-функции public.normalize_category).
 * Приводит к нижнему регистру, заменяет ё на е, убирает скобки и сопоставляет:
 * - содержит «лекар» или «лексредств» -> «Лекарства»
 * - равно «имн», отдельное слово «имн» или содержит «изделия мед» -> «ИМН»
 * - содержит «дез» -> «Дезсредства»
 * - иначе -> «Прочее»
 */
export function normalizeCategory(
  category: string | null | undefined,
): OgfCanonicalCategory {
  const clean = (category ?? '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/[()]/g, ' ')
    .replace(/ё/gi, 'е')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) {
    return 'Прочее';
  }
  if (clean.includes('лекар') || clean.includes('лексредств')) {
    return 'Лекарства';
  }
  if (
    clean === 'имн' ||
    /(?:^|[^а-яa-z0-9])имн(?:$|[^а-яa-z0-9])/i.test(clean) ||
    clean.includes('изделия мед')
  ) {
    return 'ИМН';
  }
  if (clean.includes('дез')) {
    return 'Дезсредства';
  }
  return 'Прочее';
}

/**
 * Проверяет принадлежность категории выбранному фильтру динамики/денег через единую normalizeCategory.
 */
export function matchesOgfDynamicsCategory(
  category: string | null | undefined,
  filter: OgfDynamicsCategoryFilter,
): boolean {
  if (filter === 'all') {
    return true;
  }
  const normalized = normalizeCategory(category);
  switch (filter) {
    case 'drugs':
      return normalized === 'Лекарства';
    case 'imn':
      return normalized === 'ИМН';
    case 'dis':
      return normalized === 'Дезсредства';
  }
}

/**
 * Считает недельный расход в деньгах (в учётных ценах) за последние 8 полных недель по фильтру категории.
 */
export function computeOgfDynamics(params: {
  weeks: OgfWeekEntry[];
  weekCoverages?: OgfWeekCoverage[];
  filter: OgfDynamicsCategoryFilter;
}): OgfDynamicsResult {
  const completeWeekSet = new Set<string>();

  if (params.weekCoverages && params.weekCoverages.length > 0) {
    for (const cov of params.weekCoverages) {
      if (cov.is_complete) {
        completeWeekSet.add(cov.week_start);
      }
    }
  } else {
    for (const row of params.weeks) {
      if (row.is_complete) {
        completeWeekSet.add(row.week_start);
      }
    }
  }

  const completeStartsAsc = Array.from(completeWeekSet).sort((a, b) =>
    a.localeCompare(b),
  );
  const totalCompleteWeeks = completeStartsAsc.length;

  const sumByWeek = new Map<string, number>();
  for (const ws of completeStartsAsc) {
    sumByWeek.set(ws, 0);
  }
  for (const row of params.weeks) {
    if (!completeWeekSet.has(row.week_start)) {
      continue;
    }
    if (!matchesOgfDynamicsCategory(row.category, params.filter)) {
      continue;
    }
    sumByWeek.set(
      row.week_start,
      (sumByWeek.get(row.week_start) ?? 0) + (Number(row.expense_sum) || 0),
    );
  }

  const shownStarts = completeStartsAsc.slice(-8);
  const baselinePrevStart =
    completeStartsAsc.length > 8
      ? completeStartsAsc[completeStartsAsc.length - 9]
      : null;

  const bars: OgfDynamicsWeekBar[] = shownStarts.map((ws, idx) => {
    const wEnd = addDaysIso(ws, 6);
    const expenseSum = Math.max(0, sumByWeek.get(ws) ?? 0);
    const prevKey = idx === 0 ? baselinePrevStart : shownStarts[idx - 1];
    const prevSum = prevKey !== null ? Math.max(0, sumByWeek.get(prevKey) ?? 0) : null;

    let changePct: number | null = null;
    let isFromZero = false;

    if (prevSum !== null) {
      if (prevSum > 0) {
        changePct = Math.round(((expenseSum - prevSum) / prevSum) * 100);
      } else if (expenseSum === 0) {
        changePct = 0;
      } else {
        isFromZero = true;
      }
    }

    return {
      weekStart: ws,
      weekEnd: wEnd,
      label: `${formatIsoDateShortRu(ws)}–${formatIsoDateShortRu(wEnd)}`,
      expenseSum,
      prevSum,
      changePct,
      isFromZero,
    };
  });

  let averageSum = 0;
  let maxWeek: OgfDynamicsWeekBar | null = null;
  let minWeek: OgfDynamicsWeekBar | null = null;

  if (bars.length > 0) {
    const total = bars.reduce((acc, b) => acc + b.expenseSum, 0);
    averageSum = total / bars.length;

    maxWeek = bars[0];
    minWeek = bars[0];
    for (const bar of bars) {
      if (bar.expenseSum > maxWeek.expenseSum) {
        maxWeek = bar;
      }
      if (bar.expenseSum < minWeek.expenseSum) {
        minWeek = bar;
      }
    }
  }

  return {
    filter: params.filter,
    filterLabel: OGF_DYNAMICS_FILTER_LABELS[params.filter],
    totalCompleteWeeks,
    hasEnoughWeeks: totalCompleteWeeks >= 3,
    weeks: bars,
    averageSum,
    maxWeek,
    minWeek,
  };
}

/**
 * Форматирует сумму для моноширинного блока <pre> с обычным пробелом между разрядами.
 */
function formatPreMoneyAmount(value: number, useDecimals: boolean): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (!useDecimals) {
    return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }
  const rounded = Math.round(value * 100) / 100;
  const [intPart, fracPart] = rounded.toFixed(2).split('.');
  const trimmedFrac = fracPart ? fracPart.replace(/0+$/, '') : '';
  const fmtInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return trimmedFrac ? `${fmtInt}.${trimmedFrac}` : fmtInt;
}

/**
 * Создаёт клавиатуру фильтров категорий для экрана «📈 Динамика».
 */
export function buildOgfDynamicsKeyboard(
  activeFilter: OgfDynamicsCategoryFilter,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  OGF_DYNAMICS_FILTER_ORDER.forEach((key, idx) => {
    const baseLabel = OGF_DYNAMICS_FILTER_LABELS[key];
    const label = key === activeFilter ? `✓ ${baseLabel}` : baseLabel;
    keyboard.text(label, `ogfd:cat:${key}`);
    if (idx === 1) {
      keyboard.row();
    }
  });
  keyboard.row().text('⬅️ Меню ОГФ', 'ogf:menu:home');
  return keyboard;
}

/**
 * Форматирует экран раздела «📈 Динамика» с моноширинным блоком <pre> и сводкой под ним.
 */
export function formatOgfDynamicsView(result: OgfDynamicsResult): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const keyboard = buildOgfDynamicsKeyboard(result.filter);
  const lines = [
    `📈 <b>Динамика расхода ОГФ</b> · <b>${escapeTelegramHtml(result.filterLabel)}</b>`,
  ];

  if (!result.hasEnoughWeeks) {
    lines.push(
      '',
      `Загружено полных недель (пн–вс): <b>${result.totalCompleteWeeks}</b>.`,
      'Для анализа динамики необходимо минимум <b>3 полные недели</b>.',
      '',
      '<i>Примечание: все суммы расхода рассчитываются в учётных ценах.</i>',
    );
    return { text: lines.join('\n'), replyMarkup: keyboard };
  }

  const maxAmount = result.weeks.reduce(
    (m, w) => Math.max(m, w.expenseSum),
    0,
  );
  const useDecimals = maxAmount > 0 && maxAmount < 100;
  const formattedAmounts = result.weeks.map((w) =>
    formatPreMoneyAmount(w.expenseSum, useDecimals),
  );
  const amountPadWidth = formattedAmounts.reduce(
    (m, s) => Math.max(m, s.length),
    1,
  );

  const BAR_WIDTH = 8;
  const preLines = result.weeks.map((w, idx) => {
    let filled = 0;
    if (w.expenseSum > 0 && maxAmount > 0) {
      filled = Math.max(
        1,
        Math.min(BAR_WIDTH, Math.round((w.expenseSum / maxAmount) * BAR_WIDTH)),
      );
    }
    const bar = `${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)}`;
    const amountStr = formattedAmounts[idx].padStart(amountPadWidth, ' ');

    let pctStr = '';
    if (w.changePct !== null) {
      const sign = w.changePct > 0 ? '+' : '';
      pctStr = `  (${sign}${w.changePct}%)`;
    } else if (w.isFromZero) {
      pctStr = '  (с 0)';
    }

    return `${w.label}  ${bar}  ${amountStr}${pctStr}`;
  });

  const shownCount = result.weeks.length;
  lines.push(
    `Последние <b>${shownCount}</b> полных недель (в учётных ценах):`,
    '',
    `<pre>${escapeTelegramHtml(preLines.join('\n'))}</pre>`,
    '',
    `Среднее за ${shownCount} нед.: <b>${formatOgfMoney(result.averageSum)}</b> (в учётных ценах)`,
  );

  if (result.maxWeek) {
    lines.push(
      `Самая дорогая: <b>${escapeTelegramHtml(result.maxWeek.label)}</b> — <b>${formatOgfMoney(result.maxWeek.expenseSum)}</b> (в учётных ценах)`,
    );
  }
  if (result.minWeek) {
    lines.push(
      `Самая дешёвая: <b>${escapeTelegramHtml(result.minWeek.label)}</b> — <b>${formatOgfMoney(result.minWeek.expenseSum)}</b> (в учётных ценах)`,
    );
  }

  return { text: lines.join('\n'), replyMarkup: keyboard };
}

/**
 * Нормализует ключ сравнения периодов: нормализованный МНН (нижний регистр, обрезка и схлопывание пробелов),
 * а при пустом МНН — код позиции.
 */
export function normalizeOgfComparisonKey(
  mnn: string | null | undefined,
  code: string,
): { mapKey: string; key: string; isMnnKey: boolean } {
  const normMnn = (mnn ?? '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const cleanCode = code.trim();
  if (normMnn.length > 0) {
    return { mapKey: `mnn:${normMnn}`, key: normMnn, isMnnKey: true };
  }
  return { mapKey: `code:${cleanCode}`, key: cleanCode, isMnnKey: false };
}

/**
 * Обрезает отображаемое название ключа до maxLen символов, сохраняя суффикс « (N форм)» при его наличии.
 */
export function formatOgfKeyDisplayLabel(
  row: Pick<OgfMoneyKeyRow, 'baseName' | 'displayName' | 'formsCount'>,
  maxLen: number,
): string {
  if (row.displayName.length <= maxLen) {
    return row.displayName;
  }
  if (row.formsCount > 1) {
    const suffix = ` (${row.formsCount} форм)`;
    if (maxLen > suffix.length + 3) {
      return `${truncateLabel(row.baseName, maxLen - suffix.length)}${suffix}`;
    }
  }
  return truncateLabel(row.displayName, maxLen);
}

/**
 * Вычисляет полный денежный, категорийный, ABC (по ключу МНН/код) и сравнительный анализ
 * за период [dateFrom..dateTo] и предшествующий равный период [prevFrom..prevTo].
 * Натуральные количества разных единиц измерения не суммируются между собой — сравнение ведётся в деньгах (в учётных ценах).
 */
export function computeOgfPeriodAnalytics(params: {
  dateFrom: string;
  dateTo: string;
  reports: OgfFinanceReportInput[];
  ledger: OgfFinanceLedgerInput[];
  categoryFilter?: OgfDynamicsCategoryFilter;
  itemsCatalog?:
    | OgfCatalogItemMeta[]
    | Map<string, Pick<OgfCatalogItemMeta, 'category' | 'mnn'>>;
  ogfMinSum?: number;
}): OgfPeriodAnalytics {
  const { dateFrom, dateTo, reports, ledger } = params;
  const categoryFilter: OgfDynamicsCategoryFilter = params.categoryFilter ?? 'all';
  const categoryLabel = OGF_MONEY_CATEGORY_LABELS[categoryFilter];
  const ogfMinSum =
    typeof params.ogfMinSum === 'number' &&
    Number.isFinite(params.ogfMinSum) &&
    params.ogfMinSum >= 0
      ? params.ogfMinSum
      : DEFAULT_OGF_PARAMS.ogf_min_sum;

  const catalogByCode = new Map<
    string,
    { category: string | null; mnn: string | null }
  >();
  if (params.itemsCatalog instanceof Map) {
    for (const [code, meta] of params.itemsCatalog.entries()) {
      catalogByCode.set(code, {
        category: meta.category?.trim() || null,
        mnn: meta.mnn?.trim() || null,
      });
    }
  } else if (Array.isArray(params.itemsCatalog)) {
    for (const meta of params.itemsCatalog) {
      const code = meta.code.trim();
      if (!code) {
        continue;
      }
      catalogByCode.set(code, {
        category: meta.category?.trim() || null,
        mnn: meta.mnn?.trim() || null,
      });
    }
  }

  const periodDays = Math.max(1, countPeriodDaysInclusive(dateFrom, dateTo));
  const prevTo = addDaysIso(dateFrom, -1);
  const prevFrom = addDaysIso(dateFrom, -periodDays);

  const curReportsById = new Map<number, OgfFinanceReportInput>();
  const prevReportsById = new Map<number, OgfFinanceReportInput>();
  const curCoveredDates = new Set<string>();
  const prevCoveredDates = new Set<string>();
  const prevCoveredWeeks = new Set<string>();
  let crossedCurReportsCount = 0;
  let crossedPrevReportsCount = 0;

  for (const rep of reports) {
    if (rep.date_from >= dateFrom && rep.date_to <= dateTo) {
      curReportsById.set(rep.id, rep);
      for (const d of expandDateRangeIso(rep.date_from, rep.date_to)) {
        curCoveredDates.add(d);
      }
    } else if (rep.date_from <= dateTo && rep.date_to >= dateFrom) {
      crossedCurReportsCount += 1;
    }

    if (rep.date_from >= prevFrom && rep.date_to <= prevTo) {
      prevReportsById.set(rep.id, rep);
      for (const d of expandDateRangeIso(rep.date_from, rep.date_to)) {
        prevCoveredDates.add(d);
        prevCoveredWeeks.add(getIsoWeekStartAlmaty(d));
      }
    } else if (rep.date_from <= prevTo && rep.date_to >= prevFrom) {
      crossedPrevReportsCount += 1;
    }
  }

  // Недели (пн–вс) для листа «По неделям» и однодневные отчёты для листа «По дням»
  const weekDaysMap = new Map<string, Set<string>>();
  const inWeekReportIds = new Map<number, string>();
  const singleDayDatesSet = new Set<string>();
  const singleDayReportDate = new Map<number, string>();

  for (const rep of curReportsById.values()) {
    const wFrom = getIsoWeekStartAlmaty(rep.date_from);
    const wTo = getIsoWeekStartAlmaty(rep.date_to);
    if (wFrom === wTo) {
      inWeekReportIds.set(rep.id, wFrom);
      const set = weekDaysMap.get(wFrom) ?? new Set<string>();
      for (const d of expandDateRangeIso(rep.date_from, rep.date_to)) {
        set.add(d);
      }
      weekDaysMap.set(wFrom, set);
    }

    if (rep.date_from === rep.date_to) {
      singleDayDatesSet.add(rep.date_from);
      singleDayReportDate.set(rep.id, rep.date_from);
    }
  }

  interface ItemAccumulator {
    code: string;
    name: string;
    mnn: string | null;
    category: string;
    unit: string;
    sortKey: string;
    isCurrentMeta: boolean;
    rowOccurrences: number;
    expenseQty: number;
    expenseSum: number;
    prevExpenseQty: number;
    prevExpenseSum: number;
    prevActiveWeeks: Set<string>;
  }

  const itemsMap = new Map<string, ItemAccumulator>();
  const weeklyMoneyByCode: Record<string, Record<string, number>> = {};
  const singleDayMoneyByCode: Record<string, Record<string, number>> = {};

  for (const row of ledger) {
    const curRep = curReportsById.get(row.report_id);
    const prevRep = prevReportsById.get(row.report_id);
    if (!curRep && !prevRep) {
      continue;
    }

    // Категория берётся из строки ogf_ledger, а если пусто — из каталога ogf_items
    const catalogMeta = catalogByCode.get(row.code);
    const rawResolvedCategory =
      row.category?.trim() || catalogMeta?.category || '';
    if (!matchesOgfDynamicsCategory(rawResolvedCategory, categoryFilter)) {
      continue;
    }

    const rep = (curRep ?? prevRep)!;
    const sortKey = `${rep.date_to}|${rep.date_from}|${String(rep.id).padStart(10, '0')}`;
    const cleanCat = normalizeCategory(rawResolvedCategory);
    const resolvedMnn = row.mnn?.trim() || catalogMeta?.mnn || null;

    let acc = itemsMap.get(row.code);
    if (!acc) {
      acc = {
        code: row.code,
        name: row.name,
        mnn: resolvedMnn,
        category: cleanCat,
        unit: row.unit,
        sortKey,
        isCurrentMeta: Boolean(curRep),
        rowOccurrences: 1,
        expenseQty: 0,
        expenseSum: 0,
        prevExpenseQty: 0,
        prevExpenseSum: 0,
        prevActiveWeeks: new Set<string>(),
      };
      itemsMap.set(row.code, acc);
    } else {
      acc.rowOccurrences += 1;
      if (
        (Boolean(curRep) && !acc.isCurrentMeta) ||
        (Boolean(curRep) === acc.isCurrentMeta && sortKey > acc.sortKey)
      ) {
        acc.name = row.name;
        if (resolvedMnn) {
          acc.mnn = resolvedMnn;
        }
        if (rawResolvedCategory || acc.category === 'Прочее') {
          acc.category = cleanCat;
        }
        acc.unit = row.unit;
        acc.sortKey = sortKey;
        acc.isCurrentMeta = Boolean(curRep);
      } else if (!acc.mnn && resolvedMnn) {
        acc.mnn = resolvedMnn;
      }
    }

    const expQty = Number(row.expense_qty) || 0;
    const expSum = Number(row.expense_sum) || 0;

    if (curRep) {
      acc.expenseQty += expQty;
      acc.expenseSum += expSum;

      const wStart = inWeekReportIds.get(row.report_id);
      if (wStart) {
        if (!weeklyMoneyByCode[row.code]) {
          weeklyMoneyByCode[row.code] = {};
        }
        weeklyMoneyByCode[row.code][wStart] =
          (weeklyMoneyByCode[row.code][wStart] ?? 0) + expSum;
      }

      const dayIso = singleDayReportDate.get(row.report_id);
      if (dayIso) {
        if (!singleDayMoneyByCode[row.code]) {
          singleDayMoneyByCode[row.code] = {};
        }
        singleDayMoneyByCode[row.code][dayIso] =
          (singleDayMoneyByCode[row.code][dayIso] ?? 0) + expSum;
      }
    }

    if (prevRep) {
      acc.prevExpenseQty += expQty;
      acc.prevExpenseSum += expSum;
      if (expSum > MONEY_DIFF_EPSILON) {
        for (const d of expandDateRangeIso(prevRep.date_from, prevRep.date_to)) {
          acc.prevActiveWeeks.add(getIsoWeekStartAlmaty(d));
        }
      }
    }
  }

  let totalExpenseSum = 0;
  let prevTotalExpenseSum = 0;
  const allAccs = Array.from(itemsMap.values());
  for (const acc of allAccs) {
    totalExpenseSum += acc.expenseSum;
    prevTotalExpenseSum += acc.prevExpenseSum;
  }

  const totalDiffSum = totalExpenseSum - prevTotalExpenseSum;
  const totalChangePct =
    prevTotalExpenseSum > 0
      ? Math.round((totalDiffSum / prevTotalExpenseSum) * 1000) / 10
      : null;

  // Группируем активные позиции по ключу сравнения (нормализованный МНН или код)
  interface MnnKeyAccumulator {
    key: string;
    accs: ItemAccumulator[];
    expenseSum: number;
    prevExpenseSum: number;
    prevActiveWeeks: Set<string>;
  }

  const mnnAccMap = new Map<string, MnnKeyAccumulator>();
  for (const acc of allAccs) {
    if (
      acc.expenseSum <= 0 &&
      acc.expenseQty === 0 &&
      acc.prevExpenseSum === 0 &&
      acc.prevExpenseQty === 0
    ) {
      continue;
    }
    const { mapKey, key } = normalizeOgfComparisonKey(acc.mnn, acc.code);
    let grp = mnnAccMap.get(mapKey);
    if (!grp) {
      grp = {
        key,
        accs: [],
        expenseSum: 0,
        prevExpenseSum: 0,
        prevActiveWeeks: new Set<string>(),
      };
      mnnAccMap.set(mapKey, grp);
    }
    grp.accs.push(acc);
    grp.expenseSum += acc.expenseSum;
    grp.prevExpenseSum += acc.prevExpenseSum;
    for (const ws of acc.prevActiveWeeks) {
      grp.prevActiveWeeks.add(ws);
    }
  }

  const hasPrevData = prevCoveredDates.size > 0;
  const prevWeeksCount = prevCoveredWeeks.size;

  const buildMnnKeyMeta = (grp: MnnKeyAccumulator) => {
    const nameStats = new Map<
      string,
      { codeCount: number; rowCount: number; sum: number }
    >();
    const catStats = new Map<string, number>();
    const uniqueNames = new Set<string>();
    const codes: string[] = [];

    for (const acc of grp.accs) {
      codes.push(acc.code);
      const cleanName = acc.name.trim() || acc.code;
      uniqueNames.add(cleanName);

      const ns = nameStats.get(cleanName) ?? { codeCount: 0, rowCount: 0, sum: 0 };
      ns.codeCount += 1;
      ns.rowCount += acc.rowOccurrences;
      ns.sum += acc.expenseSum + acc.prevExpenseSum;
      nameStats.set(cleanName, ns);

      catStats.set(
        acc.category,
        (catStats.get(acc.category) ?? 0) + acc.expenseSum + acc.prevExpenseSum + 1,
      );
    }

    const sortedNames = Array.from(nameStats.entries()).sort((a, b) => {
      if (b[1].codeCount !== a[1].codeCount) {
        return b[1].codeCount - a[1].codeCount;
      }
      if (b[1].rowCount !== a[1].rowCount) {
        return b[1].rowCount - a[1].rowCount;
      }
      if (b[1].sum !== a[1].sum) {
        return b[1].sum - a[1].sum;
      }
      return a[0].localeCompare(b[0], 'ru');
    });

    const baseName = sortedNames[0]?.[0] ?? grp.key;
    const formsCount = codes.length;
    const displayName = formsCount > 1 ? `${baseName} (${formsCount} форм)` : baseName;
    const topCategory =
      Array.from(catStats.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ??
      'Прочее';

    return {
      baseName,
      displayName,
      names: Array.from(uniqueNames).sort((a, b) => a.localeCompare(b, 'ru')),
      codes: codes.sort((a, b) => a.localeCompare(b, 'ru')),
      formsCount,
      category: topCategory,
    };
  };

  const allKeyMeta = new Map<MnnKeyAccumulator, ReturnType<typeof buildMnnKeyMeta>>();
  for (const grp of mnnAccMap.values()) {
    allKeyMeta.set(grp, buildMnnKeyMeta(grp));
  }

  const positiveKeyGroups = Array.from(mnnAccMap.values())
    .filter((g) => g.expenseSum > 0)
    .sort((a, b) => {
      if (b.expenseSum !== a.expenseSum) {
        return b.expenseSum - a.expenseSum;
      }
      return (allKeyMeta.get(a)?.displayName ?? a.key).localeCompare(
        allKeyMeta.get(b)?.displayName ?? b.key,
        'ru',
      );
    });

  const nonPositiveKeyGroups = Array.from(mnnAccMap.values())
    .filter((g) => g.expenseSum <= 0)
    .sort((a, b) => {
      if (b.prevExpenseSum !== a.prevExpenseSum) {
        return b.prevExpenseSum - a.prevExpenseSum;
      }
      return (allKeyMeta.get(a)?.displayName ?? a.key).localeCompare(
        allKeyMeta.get(b)?.displayName ?? b.key,
        'ru',
      );
    });

  const mnnRows: OgfMoneyKeyRow[] = [];
  const abcByMapKey = new Map<string, OgfAbcClass>();
  let runningKeySum = 0;

  for (const grp of positiveKeyGroups) {
    const meta = allKeyMeta.get(grp)!;
    const prevCumRatio = totalExpenseSum > 0 ? runningKeySum / totalExpenseSum : 1;
    runningKeySum += grp.expenseSum;
    const sharePct =
      totalExpenseSum > 0 ? (grp.expenseSum / totalExpenseSum) * 100 : 0;
    const cumulativeRatio =
      totalExpenseSum > 0 ? runningKeySum / totalExpenseSum : 1;
    const cumulativeSharePct = cumulativeRatio * 100;

    let abcClass: OgfAbcClass = 'C';
    if (prevCumRatio === 0 || cumulativeRatio <= 0.8 + ABC_BOUNDARY_EPSILON) {
      abcClass = 'A';
    } else if (cumulativeRatio <= 0.95 + ABC_BOUNDARY_EPSILON) {
      abcClass = 'B';
    }

    const diffSum = grp.expenseSum - grp.prevExpenseSum;
    const changePct =
      grp.prevExpenseSum > 0
        ? Math.round((diffSum / grp.prevExpenseSum) * 1000) / 10
        : null;

    const prevActiveWeeksCount = grp.prevActiveWeeks.size;
    const isOneOffPrevExpense =
      hasPrevData &&
      prevWeeksCount >= 2 &&
      grp.prevExpenseSum > MONEY_DIFF_EPSILON &&
      prevActiveWeeksCount === 1;

    abcByMapKey.set(
      normalizeOgfComparisonKey(grp.accs[0]?.mnn, grp.accs[0]?.code ?? grp.key).mapKey,
      abcClass,
    );

    mnnRows.push({
      key: grp.key,
      baseName: meta.baseName,
      displayName: meta.displayName,
      names: meta.names,
      codes: meta.codes,
      formsCount: meta.formsCount,
      category: meta.category,
      expenseSum: grp.expenseSum,
      sharePct,
      cumulativeSharePct,
      abcClass,
      prevExpenseSum: grp.prevExpenseSum,
      diffSum,
      changePct,
      prevActiveWeeksCount,
      isOneOffPrevExpense,
    });
  }

  for (const grp of nonPositiveKeyGroups) {
    const meta = allKeyMeta.get(grp)!;
    const diffSum = grp.expenseSum - grp.prevExpenseSum;
    const changePct =
      grp.prevExpenseSum > 0
        ? Math.round((diffSum / grp.prevExpenseSum) * 1000) / 10
        : null;
    const prevActiveWeeksCount = grp.prevActiveWeeks.size;
    const isOneOffPrevExpense =
      hasPrevData &&
      prevWeeksCount >= 2 &&
      grp.prevExpenseSum > MONEY_DIFF_EPSILON &&
      prevActiveWeeksCount === 1;

    abcByMapKey.set(
      normalizeOgfComparisonKey(grp.accs[0]?.mnn, grp.accs[0]?.code ?? grp.key).mapKey,
      '—',
    );

    mnnRows.push({
      key: grp.key,
      baseName: meta.baseName,
      displayName: meta.displayName,
      names: meta.names,
      codes: meta.codes,
      formsCount: meta.formsCount,
      category: meta.category,
      expenseSum: grp.expenseSum,
      sharePct: 0,
      cumulativeSharePct: positiveKeyGroups.length > 0 ? 100 : 0,
      abcClass: '—',
      prevExpenseSum: grp.prevExpenseSum,
      diffSum,
      changePct,
      prevActiveWeeksCount,
      isOneOffPrevExpense,
    });
  }

  // Детализированные строки по кодам (для листов Excel «По позициям», «По неделям», «По дням»)
  const positiveAccs = allAccs
    .filter((a) => a.expenseSum > 0)
    .sort((a, b) => {
      if (b.expenseSum !== a.expenseSum) {
        return b.expenseSum - a.expenseSum;
      }
      return a.name.localeCompare(b.name, 'ru');
    });

  const zeroOrNegAccs = allAccs
    .filter((a) => a.expenseSum <= 0 && (a.expenseQty !== 0 || a.prevExpenseSum !== 0))
    .sort((a, b) => {
      if (b.prevExpenseSum !== a.prevExpenseSum) {
        return b.prevExpenseSum - a.prevExpenseSum;
      }
      return a.name.localeCompare(b.name, 'ru');
    });

  const items: OgfMoneyItemRow[] = [];
  let runningSum = 0;

  for (const acc of positiveAccs) {
    runningSum += acc.expenseSum;
    const sharePct =
      totalExpenseSum > 0 ? (acc.expenseSum / totalExpenseSum) * 100 : 0;
    const cumulativeSharePct =
      (totalExpenseSum > 0 ? runningSum / totalExpenseSum : 1) * 100;
    const { mapKey } = normalizeOgfComparisonKey(acc.mnn, acc.code);
    const abcClass = abcByMapKey.get(mapKey) ?? 'C';

    const diffSum = acc.expenseSum - acc.prevExpenseSum;
    const changePct =
      acc.prevExpenseSum > 0
        ? Math.round((diffSum / acc.prevExpenseSum) * 1000) / 10
        : null;

    items.push({
      code: acc.code,
      name: acc.name,
      mnn: acc.mnn,
      category: acc.category,
      unit: acc.unit,
      expenseQty: acc.expenseQty,
      expenseSum: acc.expenseSum,
      sharePct,
      cumulativeSharePct,
      abcClass,
      prevExpenseQty: acc.prevExpenseQty,
      prevExpenseSum: acc.prevExpenseSum,
      diffSum,
      changePct,
    });
  }

  for (const acc of zeroOrNegAccs) {
    const diffSum = acc.expenseSum - acc.prevExpenseSum;
    const changePct =
      acc.prevExpenseSum > 0
        ? Math.round((diffSum / acc.prevExpenseSum) * 1000) / 10
        : null;

    items.push({
      code: acc.code,
      name: acc.name,
      mnn: acc.mnn,
      category: acc.category,
      unit: acc.unit,
      expenseQty: acc.expenseQty,
      expenseSum: acc.expenseSum,
      sharePct: 0,
      cumulativeSharePct: positiveAccs.length > 0 ? 100 : 0,
      abcClass: '—',
      prevExpenseQty: acc.prevExpenseQty,
      prevExpenseSum: acc.prevExpenseSum,
      diffSum,
      changePct,
    });
  }

  // ABC сводка по 3 группам (по ключам МНН/код с расходом > 0)
  const activeItemsCount = positiveAccs.length;
  const activeKeysCount = positiveKeyGroups.length;
  const abcGroups: Array<'A' | 'B' | 'C'> = ['A', 'B', 'C'];
  const abcSummary: OgfAbcGroupSummary[] = abcGroups.map((group) => {
    const grpRows = mnnRows.filter((k) => k.abcClass === group);
    const expenseSum = grpRows.reduce((acc, k) => acc + k.expenseSum, 0);
    return {
      group,
      itemsCount: grpRows.length,
      itemSharePct:
        activeKeysCount > 0 ? (grpRows.length / activeKeysCount) * 100 : 0,
      expenseSum,
      sumSharePct:
        totalExpenseSum > 0 ? (expenseSum / totalExpenseSum) * 100 : 0,
    };
  });

  // Разбивка по категориям (по суммам в деньгах, без смешивания единиц)
  const catMap = new Map<
    string,
    { expenseSum: number; prevExpenseSum: number; itemsCount: number }
  >();
  for (const item of items) {
    const prev = catMap.get(item.category) ?? {
      expenseSum: 0,
      prevExpenseSum: 0,
      itemsCount: 0,
    };
    prev.expenseSum += item.expenseSum;
    prev.prevExpenseSum += item.prevExpenseSum;
    if (item.expenseSum > 0) {
      prev.itemsCount += 1;
    }
    catMap.set(item.category, prev);
  }

  const categories: OgfMoneyCategoryRow[] = Array.from(catMap.entries())
    .filter(([, val]) => val.expenseSum > 0 || val.prevExpenseSum > 0)
    .map(([category, val]) => {
      const diffSum = val.expenseSum - val.prevExpenseSum;
      const changePct =
        val.prevExpenseSum > 0
          ? Math.round((diffSum / val.prevExpenseSum) * 1000) / 10
          : null;
      return {
        category,
        expenseSum: val.expenseSum,
        sharePct:
          totalExpenseSum > 0 ? (val.expenseSum / totalExpenseSum) * 100 : 0,
        prevExpenseSum: val.prevExpenseSum,
        diffSum,
        changePct,
        itemsCount: val.itemsCount,
      };
    })
    .sort((a, b) => {
      if (b.expenseSum !== a.expenseSum) {
        return b.expenseSum - a.expenseSum;
      }
      return a.category.localeCompare(b.category, 'ru');
    });

  const otherRow = categories.find((c) => c.category === 'Прочее');
  const otherItemsCount = otherRow?.itemsCount ?? 0;
  const otherExpenseSum = otherRow?.expenseSum ?? 0;
  const otherSharePct = otherRow?.sharePct ?? 0;
  const otherCategoryStats: OgfOtherCategoryStats = {
    itemsCount: otherItemsCount,
    expenseSum: otherExpenseSum,
    sharePct: otherSharePct,
    isNoticeable:
      categoryFilter === 'all' &&
      otherItemsCount > 0 &&
      otherExpenseSum > MONEY_DIFF_EPSILON &&
      (otherSharePct >= 5 ||
        (otherExpenseSum >= ogfMinSum && otherSharePct >= 1)),
  };

  const topAItems = mnnRows.filter((k) => k.abcClass === 'A').slice(0, 10);

  const topGrowth = hasPrevData
    ? mnnRows
        .filter((k) => k.diffSum > MONEY_DIFF_EPSILON)
        .sort(
          (a, b) =>
            b.diffSum - a.diffSum ||
            a.displayName.localeCompare(b.displayName, 'ru'),
        )
        .slice(0, 5)
    : [];

  // Топ снижения: текущий расход > 0, снижение минимум на 20% И падение в деньгах >= ogf_min_sum
  const topDecline = hasPrevData
    ? mnnRows
        .filter((k) => {
          if (
            k.expenseSum <= MONEY_DIFF_EPSILON ||
            k.prevExpenseSum <= MONEY_DIFF_EPSILON
          ) {
            return false;
          }
          const absDrop = k.prevExpenseSum - k.expenseSum;
          const dropRatio = absDrop / k.prevExpenseSum;
          return (
            dropRatio >= 0.2 - 1e-9 &&
            absDrop >= ogfMinSum - MONEY_DIFF_EPSILON
          );
        })
        .sort(
          (a, b) =>
            a.diffSum - b.diffSum ||
            a.displayName.localeCompare(b.displayName, 'ru'),
        )
        .slice(0, 5)
    : [];

  // Расход прекратился: в текущем периоде расход = 0, в прошлом периоде > 0
  const stoppedItems = hasPrevData
    ? mnnRows
        .filter(
          (k) =>
            k.expenseSum <= MONEY_DIFF_EPSILON &&
            k.prevExpenseSum > MONEY_DIFF_EPSILON,
        )
        .sort(
          (a, b) =>
            b.prevExpenseSum - a.prevExpenseSum ||
            a.displayName.localeCompare(b.displayName, 'ru'),
        )
    : [];

  const weekColumns: OgfPeriodWeekColumn[] = Array.from(weekDaysMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([weekStart, daysSet]) => {
      const weekEnd = addDaysIso(weekStart, 6);
      return {
        weekStart,
        weekEnd,
        label: `${formatIsoDateShortRu(weekStart)}–${formatIsoDateShortRu(weekEnd)}`,
        coveredDays: daysSet.size,
        isComplete: daysSet.size === 7,
      };
    });

  const singleDayDates = Array.from(singleDayDatesSet).sort((a, b) =>
    a.localeCompare(b),
  );

  return {
    categoryFilter,
    categoryLabel,
    ogfMinSum,
    dateFrom,
    dateTo,
    periodDays,
    coveredDays: curCoveredDates.size,
    isIncomplete: curCoveredDates.size < periodDays,
    crossedCurReportsCount,
    prevFrom,
    prevTo,
    prevCoveredDays: prevCoveredDates.size,
    prevIsIncomplete: prevCoveredDates.size < periodDays,
    crossedPrevReportsCount,
    totalExpenseSum,
    prevTotalExpenseSum,
    totalDiffSum,
    totalChangePct,
    categories,
    otherCategoryStats,
    abcSummary,
    activeItemsCount,
    activeKeysCount,
    items,
    mnnRows,
    topAItems,
    topGrowth,
    topDecline,
    stoppedItems,
    stoppedCount: stoppedItems.length,
    weekColumns,
    weeklyMoneyByCode,
    singleDayDates,
    singleDayMoneyByCode,
    completeWeeksInPeriodCount: weekColumns.filter((w) => w.isComplete).length,
  };
}

/**
 * Форматирует процент с 1 знаком после точки (или целым, если ровно).
 */
function formatPct(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return Number.isInteger(clean) ? String(clean) : clean.toFixed(1);
}

/**
 * Форматирует изменение в % со знаком +/-.
 */
function formatSignedPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return 'н/д';
  }
  const rounded = Math.round(value * 10) / 10;
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  const sign = clean > 0 ? '+' : '';
  return `${sign}${Number.isInteger(clean) ? String(clean) : clean.toFixed(1)}%`;
}

/**
 * Преобразует YYYY-MM-DD в компактный токен YYYYMMDD для callback_data.
 */
export function toCompactIsoDateToken(isoDate: string): string {
  return isoDate.replace(/-/g, '');
}

/**
 * Разбирает компактный токен YYYYMMDD обратно в YYYY-MM-DD.
 */
export function fromCompactIsoDateToken(token: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(token.trim());
  if (!m) {
    return null;
  }
  return buildValidIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/**
 * Создаёт стартовую клавиатуру выбора категории для раздела «💰 Деньги и ABC».
 */
export function buildOgfMoneyCategoryPickerKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('💊 Лекарства', 'ogfm:c:drugs')
    .text('🩹 ИМН', 'ogfm:c:imn')
    .row()
    .text('🧴 Дезсредства', 'ogfm:c:dis')
    .text('📦 Всё', 'ogfm:c:all')
    .row()
    .text('⬅️ Меню ОГФ', 'ogf:menu:home');
}

/**
 * Стартовый экран выбора категории для «💰 Деньги и ABC».
 */
export function formatOgfMoneyCategoryPickerView(): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  return {
    text: [
      '💰 <b>Деньги и ABC-анализ ОГФ</b>',
      'Выберите категорию для анализа (все суммы <b>в учётных ценах</b>):',
      '• Для <b>Лекарств</b> по умолчанию открывается 4 недели, для <b>ИМН</b> и <b>Дезсредств</b> — 8 недель.',
    ].join('\n'),
    replyMarkup: buildOgfMoneyCategoryPickerKeyboard(),
  };
}

/**
 * Создаёт клавиатуру выбора периода (используется для «📄 Отчёт Excel» и совместимости пресетов).
 */
export function buildOgfPeriodPickerKeyboard(
  prefix: 'ogfm' | 'ogfe',
): InlineKeyboard {
  return new InlineKeyboard()
    .text(OGF_PERIOD_PRESET_LABELS['1w'], `${prefix}:p:1w`)
    .text(OGF_PERIOD_PRESET_LABELS['4w'], `${prefix}:p:4w`)
    .row()
    .text(OGF_PERIOD_PRESET_LABELS['8w'], `${prefix}:p:8w`)
    .text('📅 Произвольный', `${prefix}:p:custom`)
    .row()
    .text('⬅️ Меню ОГФ', 'ogf:menu:home');
}

/**
 * Создаёт клавиатуру для экранов «Главное» и «Подробно» раздела «💰 Деньги и ABC».
 */
export function buildOgfMoneyViewKeyboard(opts: {
  viewMode: OgfMoneyViewMode;
  categoryFilter: OgfDynamicsCategoryFilter;
  activePreset: OgfPeriodPreset | null;
  dateFrom: string;
  dateTo: string;
}): InlineKeyboard {
  const modeCode = opts.viewMode === 'main' ? 'm' : 'd';
  const toggleTargetCode = opts.viewMode === 'main' ? 'd' : 'm';
  const periodToken =
    opts.activePreset ??
    `${toCompactIsoDateToken(opts.dateFrom)}:${toCompactIsoDateToken(opts.dateTo)}`;

  const keyboard = new InlineKeyboard();
  if (opts.viewMode === 'main') {
    keyboard.text(
      '📋 Подробно',
      `ogfm:m:${toggleTargetCode}:${opts.categoryFilter}:${periodToken}`,
    );
  } else {
    keyboard.text(
      '📌 Главное',
      `ogfm:m:${toggleTargetCode}:${opts.categoryFilter}:${periodToken}`,
    );
  }
  keyboard.row();

  const presets: OgfPeriodPreset[] = ['1w', '4w', '8w'];
  for (const preset of presets) {
    const baseLabel = OGF_PERIOD_SHORT_LABELS[preset];
    const label = opts.activePreset === preset ? `✓ ${baseLabel}` : baseLabel;
    keyboard.text(
      label,
      `ogfm:m:${modeCode}:${opts.categoryFilter}:${preset}`,
    );
  }

  keyboard
    .row()
    .text('📅 Свой период', `ogfm:p:${opts.categoryFilter}:custom`)
    .text('🏷 Категория', 'ogf:menu:money')
    .row()
    .text('⬅️ Меню ОГФ', 'ogf:menu:home');

  return keyboard;
}

/**
 * Стартовый экран выбора периода для «💰 Деньги и ABC» (совместимость).
 */
export function formatOgfMoneyPeriodPickerView(): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  return formatOgfMoneyCategoryPickerView();
}

/**
 * Стартовый экран выбора периода для «📄 Отчёт Excel».
 */
export function formatOgfExcelPeriodPickerView(): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  return {
    text: [
      '📄 <b>Отчёт Excel ОГФ</b>',
      'Выберите период для формирования 7-листового .xlsx отчёта (суммы <b>в учётных ценах</b>):',
    ].join('\n'),
    replyMarkup: buildOgfPeriodPickerKeyboard('ogfe'),
  };
}

/**
 * Короткая выжимка «Главное» для раздела «💰 Деньги и ABC»
 * (строго не более 12 строк, названия позиций не длиннее 40 символов).
 */
export function formatOgfMoneyMainView(
  analytics: OgfPeriodAnalytics,
  anomaliesCount: number,
  options?: {
    activePreset?: OgfPeriodPreset | null;
  },
): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const keyboard = buildOgfMoneyViewKeyboard({
    viewMode: 'main',
    categoryFilter: analytics.categoryFilter,
    activePreset: options?.activePreset ?? null,
    dateFrom: analytics.dateFrom,
    dateTo: analytics.dateTo,
  });

  const periodLabel = `${formatIsoDateRu(analytics.dateFrom)}–${formatIsoDateRu(analytics.dateTo)}`;
  const covNote = analytics.isIncomplete
    ? ` · ${analytics.coveredDays}/${analytics.periodDays} дн.`
    : '';
  const headerLine = `💰 <b>Деньги и ABC · ${escapeTelegramHtml(analytics.categoryLabel)}</b> · ${periodLabel}${covNote}`;

  if (analytics.coveredDays === 0) {
    return {
      text: [
        headerLine,
        'За выбранный период нет отчётов, полностью попадающих в эти даты (в учётных ценах).',
        `🚨 Аномалий: <b>${Math.max(0, Math.trunc(anomaliesCount))}</b>`,
      ].join('\n'),
      replyMarkup: keyboard,
    };
  }

  const changeStr =
    analytics.prevCoveredDays === 0
      ? 'нет базы'
      : formatSignedPct(analytics.totalChangePct);
  const totalLine = `Расход за период: <b>${formatOgfMoney(analytics.totalExpenseSum)}</b> (в учётных ценах), изменение к прошлому периоду: <b>${changeStr}</b>`;

  const grpA = analytics.abcSummary.find((g) => g.group === 'A');
  const grpACount = grpA?.itemsCount ?? 0;
  const grpAShare = grpA ? formatPct(grpA.sumSharePct) : '0';
  const loadLine =
    grpACount > 0
      ? `Основная нагрузка: <b>${grpACount}</b> позиций (группа A) дают <b>${grpAShare}%</b> расхода`
      : 'Основная нагрузка: группа A не сформирована (нет расхода)';

  const lines: string[] = [headerLine, totalLine, loadLine];

  const showOtherLine = analytics.otherCategoryStats.isNoticeable;
  if (showOtherLine) {
    lines.push(
      `Прочее: <b>${analytics.otherCategoryStats.itemsCount}</b> поз., сумма <b>${formatOgfMoney(analytics.otherCategoryStats.expenseSum)}</b> (в учётных ценах)`,
    );
  }

  let maxGrowthBullets = 3;
  let maxDeclineBullets = 3;
  if (showOtherLine && analytics.prevCoveredDays > 0) {
    const potentialLines =
      lines.length +
      1 +
      Math.min(3, analytics.topGrowth.length) +
      1 +
      Math.min(3, analytics.topDecline.length) +
      1;
    if (potentialLines > MAIN_VIEW_MAX_LINES) {
      if (analytics.topDecline.length >= 3) {
        maxDeclineBullets = 2;
      } else if (analytics.topGrowth.length >= 3) {
        maxGrowthBullets = 2;
      }
    }
  }

  const growthTop = analytics.topGrowth.slice(0, maxGrowthBullets);
  if (analytics.prevCoveredDays === 0) {
    lines.push('📈 <b>Растёт:</b> нет данных за прошлый период');
  } else if (growthTop.length === 0) {
    lines.push('📈 <b>Растёт:</b> нет');
  } else {
    lines.push('📈 <b>Растёт:</b>');
    for (const item of growthTop) {
      const label = escapeTelegramHtml(
        formatOgfKeyDisplayLabel(item, MAIN_VIEW_MAX_NAME_LEN),
      );
      const pct =
        item.changePct !== null ? `, ${formatSignedPct(item.changePct)}` : ', с 0';
      lines.push(`• ${label} (+${formatOgfMoney(item.diffSum)}${pct})`);
    }
  }

  const declineTop = analytics.topDecline.slice(0, maxDeclineBullets);
  if (analytics.prevCoveredDays === 0) {
    lines.push('📉 <b>Падает:</b> нет данных за прошлый период');
  } else if (declineTop.length === 0) {
    lines.push('📉 <b>Падает:</b> нет');
  } else {
    lines.push('📉 <b>Падает:</b>');
    for (const item of declineTop) {
      const label = escapeTelegramHtml(
        formatOgfKeyDisplayLabel(item, MAIN_VIEW_MAX_NAME_LEN),
      );
      const pct =
        item.changePct !== null ? `, ${formatSignedPct(item.changePct)}` : '';
      const oneOff = item.isOneOffPrevExpense ? ' · разовый расход' : '';
      lines.push(
        `• ${label} (−${formatOgfMoney(Math.abs(item.diffSum))}${pct}${oneOff})`,
      );
    }
  }

  const safeAnomalies = Math.max(0, Math.trunc(anomaliesCount));
  lines.push(
    `⏸ Расход прекратился: <b>${analytics.stoppedCount}</b> позиций · 🚨 Аномалий: <b>${safeAnomalies}</b>`,
  );

  // Страховка жёсткого лимита <= 12 строк
  return {
    text: lines.slice(0, MAIN_VIEW_MAX_LINES).join('\n'),
    replyMarkup: keyboard,
  };
}

/**
 * Форматирует развёрнутый отчёт «💰 Деньги и ABC» («Подробно») под ограничение 4096 символов Telegram.
 */
export function formatOgfMoneyReportView(
  analytics: OgfPeriodAnalytics,
  options?: {
    activePreset?: OgfPeriodPreset | null;
  },
): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const keyboard = buildOgfMoneyViewKeyboard({
    viewMode: 'detail',
    categoryFilter: analytics.categoryFilter,
    activePreset: options?.activePreset ?? null,
    dateFrom: analytics.dateFrom,
    dateTo: analytics.dateTo,
  });
  const periodLabel = `${formatIsoDateRu(analytics.dateFrom)}–${formatIsoDateRu(analytics.dateTo)}`;
  const prevPeriodLabel = `${formatIsoDateRu(analytics.prevFrom)}–${formatIsoDateRu(analytics.prevTo)}`;

  const renderMessage = (
    nameMaxLen: number,
    topALimit: number,
    moversLimit: number,
  ): string => {
    const lines: string[] = [
      `💰 <b>Деньги и ABC (ОГФ)</b> · <b>${escapeTelegramHtml(analytics.categoryLabel)}</b> · ${periodLabel} (${analytics.periodDays} дн.)`,
    ];

    if (analytics.isIncomplete) {
      lines.push(
        `⚠️ Данные за ${analytics.coveredDays} дн. из ${analytics.periodDays}`,
      );
    }
    if (analytics.crossedCurReportsCount > 0) {
      lines.push(
        `<i>Отчётов, пересекающих границу периода (исключены): ${analytics.crossedCurReportsCount}</i>`,
      );
    }

    if (analytics.coveredDays === 0) {
      lines.push(
        '',
        'За выбранный период нет отчётов, полностью попадающих в эти даты.',
        'Все суммы указываются <b>в учётных ценах</b>.',
      );
      return lines.join('\n');
    }

    lines.push(
      '',
      `💵 Расход за период: <b>${formatOgfMoney(analytics.totalExpenseSum)}</b> (в учётных ценах)`,
    );

    if (analytics.prevCoveredDays === 0) {
      lines.push(
        `Предыдущий период (${prevPeriodLabel}): нет данных (в учётных ценах)`,
      );
    } else {
      const prevCovNote = analytics.prevIsIncomplete
        ? ` · данные за ${analytics.prevCoveredDays} дн. из ${analytics.periodDays}`
        : '';
      const pctText =
        analytics.totalChangePct !== null
          ? ` (<b>${formatSignedPct(analytics.totalChangePct)}</b>)`
          : '';
      lines.push(
        `Предыдущий период (${prevPeriodLabel}): <b>${formatOgfMoney(analytics.prevTotalExpenseSum)}</b> (в учётных ценах)${pctText}${prevCovNote}`,
      );
    }

    if (analytics.categoryFilter === 'all' && analytics.categories.length > 0) {
      lines.push('', '<b>По категориям (в учётных ценах):</b>');
      for (const cat of analytics.categories) {
        if (cat.expenseSum <= 0) {
          continue;
        }
        if (cat.category === 'Прочее' && analytics.otherCategoryStats.isNoticeable) {
          lines.push(
            `• Прочее: <b>${cat.itemsCount}</b> поз., сумма <b>${formatOgfMoney(cat.expenseSum)}</b> (в учётных ценах, ${formatPct(cat.sharePct)}%)`,
          );
        } else {
          lines.push(
            `• ${escapeTelegramHtml(truncateLabel(cat.category, nameMaxLen))}: <b>${formatOgfMoney(cat.expenseSum)}</b> (${formatPct(cat.sharePct)}%)`,
          );
        }
      }
    }

    lines.push('', '<b>ABC-анализ по МНН/коду (в учётных ценах):</b>');
    for (const grp of analytics.abcSummary) {
      const boundNote =
        grp.group === 'A'
          ? 'до 80%'
          : grp.group === 'B'
            ? '80–95%'
            : 'остальные';
      lines.push(
        `• Группа <b>${grp.group}</b> (${boundNote}): <b>${grp.itemsCount}</b> поз. (${formatPct(grp.itemSharePct)}%) · <b>${formatOgfMoney(grp.expenseSum)}</b> (${formatPct(grp.sumSharePct)}%)`,
      );
    }

    const shownTopA = analytics.topAItems.slice(0, topALimit);
    if (shownTopA.length > 0) {
      lines.push('', `<b>Топ-${shownTopA.length} группы A (в учётных ценах):</b>`);
      shownTopA.forEach((item, idx) => {
        lines.push(
          `${idx + 1}. ${escapeTelegramHtml(formatOgfKeyDisplayLabel(item, nameMaxLen))} — <b>${formatOgfMoney(item.expenseSum)}</b> (${formatPct(item.sharePct)}%, накопл. ${formatPct(item.cumulativeSharePct)}%)`,
        );
      });
    }

    if (analytics.prevCoveredDays > 0) {
      const growthSlice = analytics.topGrowth.slice(0, moversLimit);
      if (growthSlice.length > 0) {
        lines.push('', '📈 <b>Топ роста в деньгах (в учётных ценах):</b>');
        growthSlice.forEach((item, idx) => {
          const pctPart =
            item.changePct !== null
              ? `, ${formatSignedPct(item.changePct)}`
              : ', с 0';
          lines.push(
            `${idx + 1}. ${escapeTelegramHtml(formatOgfKeyDisplayLabel(item, nameMaxLen))} — <b>+${formatOgfMoney(item.diffSum)}</b> (${formatOgfMoney(item.prevExpenseSum)} → ${formatOgfMoney(item.expenseSum)}${pctPart})`,
          );
        });
      }

      const declineSlice = analytics.topDecline.slice(0, moversLimit);
      if (declineSlice.length > 0) {
        lines.push('', '📉 <b>Топ снижения в деньгах (в учётных ценах):</b>');
        declineSlice.forEach((item, idx) => {
          const pctPart =
            item.changePct !== null ? `, ${formatSignedPct(item.changePct)}` : '';
          const oneOffNote = item.isOneOffPrevExpense ? ' · <i>разовый расход</i>' : '';
          lines.push(
            `${idx + 1}. ${escapeTelegramHtml(formatOgfKeyDisplayLabel(item, nameMaxLen))} — <b>−${formatOgfMoney(Math.abs(item.diffSum))}</b> (${formatOgfMoney(item.prevExpenseSum)} → ${formatOgfMoney(item.expenseSum)}${pctPart})${oneOffNote}`,
          );
        });
      }

      const stoppedSlice = analytics.stoppedItems.slice(0, Math.min(5, moversLimit));
      if (stoppedSlice.length > 0) {
        lines.push(
          '',
          `⏸ <b>Расход прекратился</b> (всего: ${analytics.stoppedCount}) — <i>возможно, разовая закупка, см. 8 недель</i>:`,
        );
        stoppedSlice.forEach((item, idx) => {
          const oneOffNote = item.isOneOffPrevExpense ? ' · <i>разовый расход</i>' : '';
          lines.push(
            `${idx + 1}. ${escapeTelegramHtml(formatOgfKeyDisplayLabel(item, nameMaxLen))} — было <b>${formatOgfMoney(item.prevExpenseSum)}</b> → 0 (в учётных ценах)${oneOffNote}`,
          );
        });
      }
    }

    return lines.join('\n');
  };

  let nameMax = 44;
  let topALimit = 10;
  let moversLimit = 5;
  let text = renderMessage(nameMax, topALimit, moversLimit);

  while (text.length > MAX_TELEGRAM_MESSAGE_LEN && nameMax > 18) {
    nameMax = Math.max(18, nameMax - 6);
    text = renderMessage(nameMax, topALimit, moversLimit);
  }
  while (
    text.length > MAX_TELEGRAM_MESSAGE_LEN &&
    (topALimit > 5 || moversLimit > 3)
  ) {
    if (topALimit > 5) topALimit -= 1;
    if (moversLimit > 3) moversLimit -= 1;
    text = renderMessage(nameMax, topALimit, moversLimit);
  }

  return { text, replyMarkup: keyboard };
}
