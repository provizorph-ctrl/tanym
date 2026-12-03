import { InlineKeyboard } from 'grammy';
import { formatIsoDateRu } from './ogfImport';
import { escapeTelegramHtml, truncateLabel } from './stockSearch';

export const OGF_SEARCH_PAGE_SIZE = 5;
const DEFAULT_OGF_LIST_NAME_LEN = 60;
const MIN_OGF_LIST_NAME_LEN = 12;
const MAX_TELEGRAM_MESSAGE_LEN = 4096;
const CLARIFY_QUERY_THRESHOLD = 30;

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

/**
 * Форматирует число до 3 знаков после точки без лишних нулей и с пробелами тысяч
 * (например: 143.889, 26.51, 1 200).
 */
export function formatOgfQuantity(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 1000) / 1000;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const [intPart, fracPart] = normalized.toFixed(3).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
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
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return fracPart ? `${formattedInt}.${fracPart}` : formattedInt;
}

/**
 * Строит HTML-текст списка результатов поиска ОГФ и инлайн-клавиатуру:
 * - 5 позиций на странице, кнопки «1»–«5» + пагинация ogfp:<page>;
 * - вторая строка: «   📦 <b>143.889 табл</b> · расход ≈ 8.8/день».
 */
export function formatOgfSearchResultsView(params: {
  query: string;
  items: OgfSearchItemSummary[];
  page: number;
  totalCount: number;
  isFuzzy?: boolean;
  pageSize?: number;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? OGF_SEARCH_PAGE_SIZE;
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
    keyboard.text(String(index + 1), `ogfi:${item.code}`);
  });

  if (totalPages > 1) {
    keyboard.row();
    if (safePage > 1) {
      keyboard.text('⬅️ Назад', `ogfp:${safePage - 1}`);
    }
    keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
    if (safePage < totalPages) {
      keyboard.text('Вперёд ➡️', `ogfp:${safePage + 1}`);
    }
  }

  const renderMessage = (nameMaxLen: number, queryMaxLen: number): string => {
    const lines: string[] = [];

    if (isFuzzy) {
      lines.push('Точных совпадений в ОГФ нет. Возможно, вы искали:');
    } else {
      const displayQuery = escapeTelegramHtml(
        truncateLabel(params.query, queryMaxLen),
      );
      lines.push(`Найдено ${params.totalCount} (ОГФ) по запросу «${displayQuery}»`);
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
    const supplyStr = formatOgfDailyRate(supplyDays);
    supplyLine = `⏳ Запас: <b>≈ ${supplyStr} дн.</b>`;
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
