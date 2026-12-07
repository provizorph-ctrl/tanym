import { InlineKeyboard } from 'grammy';
import { formatIsoDateRu } from './ogfImport';
import { addDaysIso } from './digest';
import {
  buildOgf8WeekBars,
  formatItemAnomaliesBlock,
  type OgfAnomalyRow,
  type OgfWeekCoverage,
  type OgfWeekEntry,
} from './ogfAnomalies';
import { escapeTelegramHtml, truncateLabel } from './stockSearch';

export const OGF_SEARCH_PAGE_SIZE = 5;
export const OGF_TOP_PAGE_SIZE = 10;
export const OGF_LOW_DEFAULT_DAYS = 7;
export const OGF_LOW_MIN_DAYS = 1;
export const OGF_LOW_MAX_DAYS = 90;

const DEFAULT_OGF_LIST_NAME_LEN = 60;
const DEFAULT_OGF_TOP_NAME_LEN = 50;
const MIN_OGF_LIST_NAME_LEN = 12;
const MAX_TELEGRAM_MESSAGE_LEN = 4096;
const CLARIFY_QUERY_THRESHOLD = 30;
const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

/**
 * Позиция текущего остатка ОГФ для списка поиска.
 */
export interface OgfSearchItemSummary {
  code: string;
  name: string;
  unit: string;
  closing_qty: number;
  mnn: string | null;
  is_fuzzy: boolean;
  expense_qty: number;
  date_from: string | null;
  date_to: string | null;
}

/**
 * Страница результатов поиска ОГФ.
 */
export interface OgfSearchItemsPage {
  items: OgfSearchItemSummary[];
  totalCount: number;
  isFuzzy: boolean;
}

/**
 * Подробные данные позиции ОГФ для карточки (цены и суммы отсутствуют).
 */
export interface OgfCardEntry {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  expense_qty: number;
  closing_qty: number;
  date_from: string;
  date_to: string;
}

/**
 * Агрегированные данные расхода и остатка по позиции ОГФ из SQL-функции ogf_consumption.
 */
export interface OgfConsumptionItem {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  expense_qty: number;
  expense_sum: number;
  closing_qty: number;
  closing_sum: number;
  covered_days: number;
  avg_daily: number;
  supply_days: number | null;
  report_days: number;
  period_from: string | null;
  period_to: string | null;
}

/**
 * Строка дневной или периодной динамики по позиции из SQL-функции ogf_daily.
 */
export interface OgfDailyEntry {
  report_id: number;
  date_from: string;
  date_to: string;
  period_days: number;
  is_single_day: boolean;
  expense_qty: number;
  expense_sum: number;
  receipt_qty: number;
  receipt_sum: number;
  closing_qty: number;
  closing_sum: number;
  avg_daily: number;
  summary_line: string | null;
}

/**
 * Базовые реквизиты позиции для карточки статистики и Excel-выгрузки.
 */
export interface OgfStatsItemMeta {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  closing_qty: number;
  latest_date_to: string | null;
}

/**
 * Сводка расхода за конкретное окно (7, 30, 90 дней).
 */
export interface OgfWindowSummary {
  windowDays: 7 | 30 | 90;
  expense_qty: number;
  avg_daily: number;
  covered_days: number;
  supply_days: number | null;
}

export type OgfTopSortBy = 'q' | 's';

/**
 * Разбирает аргумент команды администратора /ogf_days N (целое число от 1 до 90).
 */
export function parseOgfLowDaysArg(text: string | undefined): number | null {
  if (!text) {
    return null;
  }
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 2) {
    return null;
  }
  if (!/^\d+$/.test(parts[1])) {
    return null;
  }
  const parsed = Number(parts[1]);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < OGF_LOW_MIN_DAYS ||
    parsed > OGF_LOW_MAX_DAYS
  ) {
    return null;
  }
  return parsed;
}

/**
 * Вычисляет число календарных дней в отчётном периоде (включительно, минимум 1).
 */
export function countOgfPeriodDays(
  dateFromIso: string | null,
  dateToIso: string | null,
): number {
  if (!dateFromIso || !dateToIso) {
    return 1;
  }
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateFromIso.trim());
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateToIso.trim());
  if (!m1 || !m2) {
    return 1;
  }

  const utc1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const utc2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  const diffDays = Math.round((utc2 - utc1) / 86_400_000) + 1;
  return Math.max(1, diffDays);
}

// Неразрывный пробел для разделителя тысяч, чтобы числа на мобильном экране не переносились по строкам
const NBSP = '\u00A0';

/**
 * Форматирует число до 3 знаков после точки без лишних нулей и с неразрывными пробелами тысяч
 * (например: 143.889, 26.51, 1\u00A0200).
 */
export function formatOgfQuantity(value: number): string {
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
 * Форматирует среднесуточный расход для компактного отображения (например, 8.8 или 0.25).
 */
export function formatOgfDailyRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) {
    return '0';
  }
  const precision = rate >= 1 ? 10 : rate >= 0.01 ? 100 : 1000;
  const rounded = Math.round(rate * precision) / precision;
  const [intPart, fracPart] = String(rounded).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return fracPart ? `${formattedInt}.${fracPart}` : formattedInt;
}

/**
 * Форматирует денежную сумму с неразрывным пробелом тысяч (для администраторов в топе расходов).
 */
export function formatOgfMoney(value: number): string {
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

/**
 * Форматирует оценку запаса в днях: при запасе меньше 1 дня выводит «хватит меньше чем на 1 дн.».
 */
export function formatOgfSupplyPhrase(supplyDays: number): string {
  if (!Number.isFinite(supplyDays) || supplyDays < 1) {
    return 'хватит меньше чем на 1 дн.';
  }
  return `хватит на ${formatOgfDailyRate(supplyDays)} дн.`;
}

/**
 * Преобразует YYYY-MM-DD в короткую дату ДД.ММ.
 */
function formatIsoDateShortRu(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  return `${m[3]}.${m[2]}`;
}

/**
 * Строит HTML-текст списка результатов поиска ОГФ и инлайн-клавиатуру:
 * - 5 позиций на странице, кнопки «1»–«5» + пагинация;
 * - вторая строка: «   📦 <b>143.889 табл</b> · расход ≈ 8.8/день».
 */
export function formatOgfSearchResultsView(params: {
  query: string;
  items: OgfSearchItemSummary[];
  page: number;
  totalCount: number;
  isFuzzy?: boolean;
  pageSize?: number;
  callbackPrefix?: {
    page: string;
    item: string;
    titleTag?: string;
  };
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? OGF_SEARCH_PAGE_SIZE;
  const pagePrefix = params.callbackPrefix?.page ?? 'ogfp';
  const itemPrefix = params.callbackPrefix?.item ?? 'ogfi';
  const titleTag = params.callbackPrefix?.titleTag ?? 'ОГФ';
  const totalPages = Math.max(1, Math.ceil(params.totalCount / pageSize));
  const safePage = Math.max(1, Math.min(params.page, totalPages));
  const isFuzzy =
    params.isFuzzy ?? params.items.some((item) => Boolean(item.is_fuzzy));

  const nameCounts = new Map<string, number>();
  for (const item of params.items) {
    const key = item.name.replace(/\s+/g, ' ').trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const keyboard = new InlineKeyboard();
  params.items.forEach((item, index) => {
    keyboard.text(String(index + 1), `${itemPrefix}:${item.code}`);
  });

  if (totalPages > 1) {
    keyboard.row();
    if (safePage > 1) {
      keyboard.text('⬅️ Назад', `${pagePrefix}:${safePage - 1}`);
    }
    keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
    if (safePage < totalPages) {
      keyboard.text('Вперёд ➡️', `${pagePrefix}:${safePage + 1}`);
    }
  }

  const renderMessage = (nameMaxLen: number, queryMaxLen: number): string => {
    const lines: string[] = [];

    if (isFuzzy) {
      lines.push(`Точных совпадений (${escapeTelegramHtml(titleTag)}) нет. Возможно, вы искали:`);
    } else {
      const displayQuery = escapeTelegramHtml(
        truncateLabel(params.query, queryMaxLen),
      );
      lines.push(`Найдено ${params.totalCount} (${escapeTelegramHtml(titleTag)}) по запросу «${displayQuery}»`);
    }

    if (params.totalCount > CLARIFY_QUERY_THRESHOLD) {
      lines.push('Уточните запрос.');
    }

    lines.push('');

    params.items.forEach((item, index) => {
      const number = index + 1;
      const nameKey = item.name.replace(/\s+/g, ' ').trim().toLowerCase();
      const isDuplicateName = (nameCounts.get(nameKey) ?? 0) > 1;

      const shortName = escapeTelegramHtml(
        truncateLabel(item.name, nameMaxLen),
      );

      let codeSuffix = '';
      if (isDuplicateName && item.code) {
        const cleanCode = item.code.trim();
        const codeTail =
          cleanCode.length > 4 ? `…${cleanCode.slice(-4)}` : cleanCode;
        codeSuffix = ` (код ${escapeTelegramHtml(codeTail)})`;
      }

      const qtyStr = formatOgfQuantity(item.closing_qty);
      const unitStr = escapeTelegramHtml(item.unit);
      const periodDays = countOgfPeriodDays(item.date_from, item.date_to);
      const dailyExpense = item.expense_qty > 0 ? item.expense_qty / periodDays : 0;
      const expensePart =
        dailyExpense > 0
          ? `расход ≈ ${formatOgfDailyRate(dailyExpense)}/день`
          : 'расход 0/день';

      lines.push(`${number}. ${shortName}${codeSuffix}`);
      lines.push(`   📦 <b>${qtyStr} ${unitStr}</b> · ${expensePart}`);
    });

    return lines.join('\n');
  };

  let currentNameMax = DEFAULT_OGF_LIST_NAME_LEN;
  let currentQueryMax = 120;
  let text = renderMessage(currentNameMax, currentQueryMax);

  while (
    text.length > MAX_TELEGRAM_MESSAGE_LEN &&
    currentNameMax > MIN_OGF_LIST_NAME_LEN
  ) {
    currentNameMax = Math.max(MIN_OGF_LIST_NAME_LEN, currentNameMax - 8);
    text = renderMessage(currentNameMax, currentQueryMax);
  }

  while (text.length > MAX_TELEGRAM_MESSAGE_LEN && currentQueryMax > 20) {
    currentQueryMax = Math.max(20, currentQueryMax - 20);
    text = renderMessage(currentNameMax, currentQueryMax);
  }

  return { text, replyMarkup: keyboard };
}

/**
 * Форматирует HTML-карточку позиции склада ОГФ (без цен и сумм).
 */
export function formatOgfCardView(params: {
  entry: OgfCardEntry;
  backToPage?: number | null;
}): { text: string; replyMarkup?: InlineKeyboard } {
  const { entry } = params;
  const safeName = escapeTelegramHtml(entry.name);
  const safeCode = `<code>${escapeTelegramHtml(entry.code)}</code>`;
  const safeMnn = entry.mnn?.trim()
    ? escapeTelegramHtml(entry.mnn.trim())
    : 'не указано';
  const safeCategory = entry.category?.trim()
    ? escapeTelegramHtml(entry.category.trim())
    : 'не указана';
  const safeUnit = escapeTelegramHtml(entry.unit);

  const periodDays = countOgfPeriodDays(entry.date_from, entry.date_to);
  const avgDaily = entry.expense_qty > 0 ? entry.expense_qty / periodDays : 0;

  const closingStr = formatOgfQuantity(entry.closing_qty);
  const expenseStr = formatOgfQuantity(entry.expense_qty);
  const dailyStr = formatOgfDailyRate(avgDaily);

  let supplyLine: string;
  if (avgDaily > 0) {
    const supplyDays = entry.closing_qty / avgDaily;
    supplyLine =
      supplyDays < 1
        ? '⏳ Запас: <b>хватит меньше чем на 1 дн.</b>'
        : `⏳ Запас: <b>≈ ${formatOgfDailyRate(supplyDays)} дн.</b>`;
  } else {
    supplyLine = '⏳ Запас: без расхода за период';
  }

  const dateFromRu = formatIsoDateRu(entry.date_from);
  const dateToRu = formatIsoDateRu(entry.date_to);

  const lines = [
    `🏥 <b>${safeName}</b>`,
    `Код: ${safeCode}`,
    `МНН: ${safeMnn}`,
    `Категория: ${safeCategory}`,
    '',
    `📦 Остаток: <b>${closingStr} ${safeUnit}</b>`,
    `📉 Расход за период: <b>${expenseStr} ${safeUnit}</b> (≈ ${dailyStr}/день)`,
    supplyLine,
    '',
    `Данные на: ${dateToRu} (период ${dateFromRu}–${dateToRu})`,
  ];

  let replyMarkup: InlineKeyboard | undefined;
  if (params.backToPage && params.backToPage >= 1) {
    replyMarkup = new InlineKeyboard().text(
      '⬅️ К результатам',
      `ogfp:${params.backToPage}`,
    );
  }

  return {
    text: lines.join('\n'),
    replyMarkup,
  };
}

/**
 * Шаг 1 раздела «📈 Топ расходов»: выбор периода кнопками.
 */
export function formatOgfTopPeriodView(): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const keyboard = new InlineKeyboard()
    .text('7 дней', 'ogft:d:7')
    .text('30 дней', 'ogft:d:30')
    .row()
    .text('90 дней', 'ogft:d:90')
    .text('Все загруженные', 'ogft:d:0')
    .row()
    .text('⬅️ Меню ОГФ', 'ogf:menu:home');

  return {
    text: '📈 <b>Топ расходов ОГФ</b>\nВыберите период для расчёта:',
    replyMarkup: keyboard,
  };
}

/**
 * Человекочитаемая подпись выбранного периода (0 = все загруженные).
 */
export function formatOgfWindowLabel(days: number): string {
  if (days <= 0) {
    return 'все загруженные';
  }
  return `${days} дн.`;
}

/**
 * Шаг 2 раздела «📈 Топ расходов»: выбор категории из ogf_ledger.category.
 */
export function formatOgfTopCategoryView(params: {
  days: number;
  categories: string[];
}): {
  text: string;
  replyMarkup: InlineKeyboard;
} {
  const keyboard = new InlineKeyboard().text(
    'Все категории',
    `ogft:r:${params.days}:0:q:1`,
  );

  params.categories.forEach((category, idx) => {
    const label = truncateLabel(category, 26);
    if (idx % 2 === 0) {
      keyboard.row();
    }
    keyboard.text(label, `ogft:r:${params.days}:${idx + 1}:q:1`);
  });

  keyboard.row().text('⬅️ Выбор периода', 'ogf:menu:top');

  return {
    text: `📈 <b>Топ расходов ОГФ</b> (${formatOgfWindowLabel(params.days)})\nВыберите категорию:`,
    replyMarkup: keyboard,
  };
}

/**
 * Форматирует строку вида «   <b>115.75 амп</b> за период · ≈ 38.6/день · хватит на 4.8 дн.»
 * для топа расходов и списка «Скоро закончится».
 */
function formatConsumptionMetricsLine(
  item: OgfConsumptionItem,
  options?: { includeSum?: boolean },
): string {
  const qtyStr = formatOgfQuantity(item.expense_qty);
  const unitStr = escapeTelegramHtml(item.unit);
  const dailyStr = formatOgfDailyRate(item.avg_daily);
  const supplyStr =
    item.supply_days !== null
      ? formatOgfSupplyPhrase(item.supply_days)
      : 'без расхода';

  let line = `   <b>${qtyStr} ${unitStr}</b> за период · ≈ ${dailyStr}/день · ${supplyStr}`;
  if (options?.includeSum) {
    line += ` · сумма <b>${formatOgfMoney(item.expense_sum)}</b>`;
  }
  return line;
}

/**
 * Форматирует страницу списка «📈 Топ расходов» (по 10 позиций) под мобильный экран.
 */
export function formatOgfTopResultsView(params: {
  days: number;
  categoryIndex: number;
  categoryLabel: string | null;
  items: OgfConsumptionItem[];
  page: number;
  sortBy: OgfTopSortBy;
  isAdmin: boolean;
  pageSize?: number;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? OGF_TOP_PAGE_SIZE;
  const effectiveSort: OgfTopSortBy =
    params.isAdmin && params.sortBy === 's' ? 's' : 'q';

  // Фильтруем позиции с расходом > 0 и сортируем строго по выбранному признаку
  const filtered = params.items.filter((item) => item.expense_qty > 0);
  const sorted = [...filtered].sort((a, b) => {
    if (effectiveSort === 's') {
      if (b.expense_sum !== a.expense_sum) {
        return b.expense_sum - a.expense_sum;
      }
      if (b.expense_qty !== a.expense_qty) {
        return b.expense_qty - a.expense_qty;
      }
    } else if (b.expense_qty !== a.expense_qty) {
      return b.expense_qty - a.expense_qty;
    }
    return a.name.localeCompare(b.name, 'ru');
  });

  const totalCount = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.max(1, Math.min(params.page, totalPages));
  const startIndex = (safePage - 1) * pageSize;
  const pageItems = sorted.slice(startIndex, startIndex + pageSize);

  const reportDays = params.items[0]?.report_days ?? 0;
  const catText = params.categoryLabel
    ? escapeTelegramHtml(params.categoryLabel)
    : 'Все';
  const windowText = formatOgfWindowLabel(params.days);

  const keyboard = new InlineKeyboard();
  if (totalPages > 1) {
    if (safePage > 1) {
      keyboard.text(
        '⬅️ Назад',
        `ogft:r:${params.days}:${params.categoryIndex}:${effectiveSort}:${safePage - 1}`,
      );
    }
    keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
    if (safePage < totalPages) {
      keyboard.text(
        'Вперёд ➡️',
        `ogft:r:${params.days}:${params.categoryIndex}:${effectiveSort}:${safePage + 1}`,
      );
    }
    keyboard.row();
  }

  if (params.isAdmin && totalCount > 0) {
    if (effectiveSort === 'q') {
      keyboard.text(
        '💰 Сортировать по сумме',
        `ogft:r:${params.days}:${params.categoryIndex}:s:1`,
      );
    } else {
      keyboard.text(
        '📦 Сортировать по количеству',
        `ogft:r:${params.days}:${params.categoryIndex}:q:1`,
      );
    }
    keyboard.row();
  }

  if (params.items.length > 0) {
    keyboard.text(
      '📥 Excel за период',
      `ogft:xls:${params.days}:${params.categoryIndex}:${effectiveSort}`,
    );
    keyboard.row();
  }

  keyboard
    .text('🔄 Период / категория', 'ogf:menu:top')
    .text('⬅️ Меню ОГФ', 'ogf:menu:home');

  const renderMessage = (nameMaxLen: number): string => {
    const lines: string[] = [
      `📈 <b>Топ расходов ОГФ</b> (${windowText} · ${catText})`,
    ];

    if (params.days > 0 && reportDays > 0 && reportDays < params.days) {
      lines.push(`Данные за ${reportDays} дн. из выбранных ${params.days}`);
    }

    if (effectiveSort === 's') {
      lines.push('Сортировка: по сумме расхода');
    }

    if (pageItems.length === 0) {
      lines.push('', 'За выбранный период расход не зафиксирован.');
      return lines.join('\n');
    }

    lines.push('');
    pageItems.forEach((item, idx) => {
      const rank = startIndex + idx + 1;
      const shortName = escapeTelegramHtml(
        truncateLabel(item.name, nameMaxLen),
      );
      lines.push(`${rank}. ${shortName}`);
      lines.push(
        formatConsumptionMetricsLine(item, {
          includeSum: params.isAdmin,
        }),
      );
    });

    return lines.join('\n');
  };

  let currentNameMax = DEFAULT_OGF_TOP_NAME_LEN;
  let text = renderMessage(currentNameMax);
  while (
    text.length > MAX_TELEGRAM_MESSAGE_LEN &&
    currentNameMax > MIN_OGF_LIST_NAME_LEN
  ) {
    currentNameMax = Math.max(MIN_OGF_LIST_NAME_LEN, currentNameMax - 8);
    text = renderMessage(currentNameMax);
  }

  return { text, replyMarkup: keyboard };
}

/**
 * Отбирает и сортирует позиции для раздела «📉 Скоро закончится» (окно 30 дней, расход >= 1, запас <= lowDays).
 */
export function filterAndSortOgfLowStock(
  items: OgfConsumptionItem[],
  lowDays: number,
): OgfConsumptionItem[] {
  return items
    .filter(
      (item) =>
        item.expense_qty >= 1 &&
        item.supply_days !== null &&
        item.supply_days <= lowDays,
    )
    .sort((a, b) => {
      const sa = a.supply_days ?? Number.POSITIVE_INFINITY;
      const sb = b.supply_days ?? Number.POSITIVE_INFINITY;
      if (sa !== sb) {
        return sa - sb;
      }
      if (b.expense_qty !== a.expense_qty) {
        return b.expense_qty - a.expense_qty;
      }
      return a.name.localeCompare(b.name, 'ru');
    });
}

/**
 * Форматирует страницу списка «📉 Скоро закончится» под мобильный экран (без цен и сумм).
 */
export function formatOgfLowStockView(params: {
  items: OgfConsumptionItem[];
  lowDays: number;
  page: number;
  pageSize?: number;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? OGF_TOP_PAGE_SIZE;
  const matched = filterAndSortOgfLowStock(params.items, params.lowDays);
  const reportDays = params.items[0]?.report_days ?? 0;

  const totalCount = matched.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.max(1, Math.min(params.page, totalPages));
  const startIndex = (safePage - 1) * pageSize;
  const pageItems = matched.slice(startIndex, startIndex + pageSize);

  const keyboard = new InlineKeyboard();
  if (totalPages > 1) {
    if (safePage > 1) {
      keyboard.text('⬅️ Назад', `ogfl:${safePage - 1}`);
    }
    keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
    if (safePage < totalPages) {
      keyboard.text('Вперёд ➡️', `ogfl:${safePage + 1}`);
    }
    keyboard.row();
  }
  keyboard.text('⬅️ Меню ОГФ', 'ogf:menu:home');

  const renderMessage = (nameMaxLen: number): string => {
    const lines: string[] = [
      `📉 <b>Скоро закончится (ОГФ)</b> — запас ≤ ${params.lowDays} дн. (по 30 дн.)`,
    ];

    if (reportDays > 0 && reportDays < 30) {
      lines.push(`Данные за ${reportDays} дн. из выбранных 30`);
    }

    if (pageItems.length === 0) {
      lines.push(
        '',
        `Позиций с запасом до ${params.lowDays} дн. (и расходом от 1 ед.) не найдено.`,
      );
      return lines.join('\n');
    }

    lines.push('');
    pageItems.forEach((item, idx) => {
      const rank = startIndex + idx + 1;
      const shortName = escapeTelegramHtml(
        truncateLabel(item.name, nameMaxLen),
      );
      lines.push(`${rank}. ${shortName}`);
      lines.push(formatConsumptionMetricsLine(item, { includeSum: false }));
    });

    return lines.join('\n');
  };

  let currentNameMax = DEFAULT_OGF_TOP_NAME_LEN;
  let text = renderMessage(currentNameMax);
  while (
    text.length > MAX_TELEGRAM_MESSAGE_LEN &&
    currentNameMax > MIN_OGF_LIST_NAME_LEN
  ) {
    currentNameMax = Math.max(MIN_OGF_LIST_NAME_LEN, currentNameMax - 8);
    text = renderMessage(currentNameMax);
  }

  return { text, replyMarkup: keyboard };
}

/**
 * Строит 14-дневный спарклайн (▁▂▃▄▅▆▇█, пропуски как «·») только по однодневным отчётам
 * и собирает текстовые строки для многодневных отчётов.
 */
export function buildOgfSparkline(params: {
  dailyRows: OgfDailyEntry[];
  endDateIso: string;
}): {
  sparkline: string;
  missingDays: number;
  multiDayLines: string[];
} {
  const singleDayExpense = new Map<string, number>();
  const multiDayLines: string[] = [];

  for (const row of params.dailyRows) {
    if (row.is_single_day) {
      const prev = singleDayExpense.get(row.date_from) ?? 0;
      singleDayExpense.set(row.date_from, prev + row.expense_qty);
    } else {
      const line =
        row.summary_line?.trim() ||
        `за период ${formatIsoDateShortRu(row.date_from)}–${formatIsoDateShortRu(row.date_to)}: всего ${formatOgfQuantity(row.expense_qty)}, в среднем ${formatOgfDailyRate(row.avg_daily)}/день`;
      multiDayLines.push(line);
    }
  }

  const daysRange: Array<number | null> = [];
  let maxExpense = 0;
  let missingDays = 0;

  for (let offset = -13; offset <= 0; offset += 1) {
    const dayIso = addDaysIso(params.endDateIso, offset);
    if (singleDayExpense.has(dayIso)) {
      const val = Math.max(0, singleDayExpense.get(dayIso) ?? 0);
      daysRange.push(val);
      if (val > maxExpense) {
        maxExpense = val;
      }
    } else {
      daysRange.push(null);
      missingDays += 1;
    }
  }

  const chars = daysRange.map((val) => {
    if (val === null) {
      return '·';
    }
    if (val <= 0 || maxExpense <= 0) {
      return SPARK_CHARS[0];
    }
    const level = Math.min(7, Math.max(1, Math.ceil((val / maxExpense) * 7)));
    return SPARK_CHARS[level];
  });

  return {
    sparkline: chars.join(''),
    missingDays,
    multiDayLines,
  };
}

/**
 * Форматирует карточку позиции ОГФ (статистика 7/30/90 дн., спарклайн 14 дн., график 8 недель и аномалии).
 */
export function formatOgfStatsCardView(params: {
  meta: OgfStatsItemMeta;
  windows: OgfWindowSummary[];
  dailyRows: OgfDailyEntry[];
  endDateIso: string;
  backToPage?: number | null;
  weeklyRows?: OgfWeekEntry[];
  weekCoverages?: OgfWeekCoverage[];
  itemAnomalies?: OgfAnomalyRow[];
  canSeeMoney?: boolean;
}): { text: string; replyMarkup: InlineKeyboard } {
  const { meta, windows } = params;
  const safeName = escapeTelegramHtml(meta.name);
  const safeCode = `<code>${escapeTelegramHtml(meta.code)}</code>`;
  const safeMnn = meta.mnn?.trim()
    ? escapeTelegramHtml(meta.mnn.trim())
    : 'не указано';
  const safeCategory = meta.category?.trim()
    ? escapeTelegramHtml(meta.category.trim())
    : 'не указана';
  const safeUnit = escapeTelegramHtml(meta.unit);
  const closingStr = formatOgfQuantity(meta.closing_qty);

  const lines = [
    `📊 <b>${safeName}</b>`,
    `Код: ${safeCode}`,
    `МНН: ${safeMnn}`,
    `Категория: ${safeCategory}`,
    `📦 Остаток: <b>${closingStr} ${safeUnit}</b>`,
    '',
    '<b>Расход по периодам:</b>',
  ];

  for (const w of windows) {
    if (w.covered_days <= 0) {
      lines.push(`• За ${w.windowDays} дн.: нет отчётов`);
    } else {
      const expStr = formatOgfQuantity(w.expense_qty);
      const avgStr = formatOgfDailyRate(w.avg_daily);
      lines.push(
        `• За ${w.windowDays} дн.: <b>${expStr} ${safeUnit}</b> · ≈ ${avgStr}/день (${w.covered_days} дн.)`,
      );
    }
  }

  // Запас в днях рассчитываем приоритетно по окну 30 дн., иначе 90 дн. или 7 дн.
  const win30 = windows.find((w) => w.windowDays === 30);
  const win90 = windows.find((w) => w.windowDays === 90);
  const win7 = windows.find((w) => w.windowDays === 7);
  const primarySupply =
    win30?.supply_days ?? win90?.supply_days ?? win7?.supply_days ?? null;

  lines.push('');
  if (primarySupply !== null) {
    lines.push(
      primarySupply < 1
        ? '⏳ Запас: <b>хватит меньше чем на 1 дн.</b>'
        : `⏳ Запас: <b>≈ ${formatOgfDailyRate(primarySupply)} дн.</b>`,
    );
  } else {
    lines.push('⏳ Запас: без расхода за период');
  }

  const spark = buildOgfSparkline({
    dailyRows: params.dailyRows,
    endDateIso: params.endDateIso,
  });

  lines.push(
    '',
    `📈 Расход за 14 дн.: <code>${spark.sparkline}</code>`,
    `Дни без отчёта: ${spark.missingDays}`,
  );

  for (const multiLine of spark.multiDayLines) {
    lines.push(`• ${escapeTelegramHtml(multiLine)}`);
  }

  if (params.weeklyRows !== undefined) {
    const weekBars = buildOgf8WeekBars({
      weeklyRows: params.weeklyRows,
      weekCoverages: params.weekCoverages,
      endDateIso: params.endDateIso,
      unit: meta.unit,
    });
    lines.push('', '📅 <b>Расход за 8 недель:</b>', ...weekBars.lines);
  }

  if (params.itemAnomalies && params.itemAnomalies.length > 0) {
    const anomalyLines = formatItemAnomaliesBlock(
      params.itemAnomalies,
      Boolean(params.canSeeMoney),
    );
    lines.push(...anomalyLines);
  }

  const keyboard = new InlineKeyboard().text(
    '📊 Excel',
    `ogfsx:${meta.code}`,
  );

  if (params.backToPage && params.backToPage >= 1) {
    keyboard.row().text('⬅️ К результатам', `ogfsp:${params.backToPage}`);
  }

  return {
    text: lines.join('\n'),
    replyMarkup: keyboard,
  };
}

