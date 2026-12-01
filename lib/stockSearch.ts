import { InlineKeyboard } from 'grammy';
import type { SearchItemSummary, StockSeriesEntry } from './db';

export const SEARCH_PAGE_SIZE = 8;
export const DEFAULT_DIGEST_DAYS = 90;
const MAX_BUTTON_NAME_LEN = 45;
const MAX_CARD_SERIES = 25;
const MAX_TELEGRAM_MESSAGE_LEN = 4000;

/**
 * Регулярное выражение для удаления ценового хвоста из строки серии
 * (например, «В4004, 01.05.27, ИНДИЯ , 19 800,00» -> «В4004, 01.05.27, ИНДИЯ»).
 */
const SERIES_PRICE_TAIL_REGEX =
  /,\s*(?:ц\.?\s*)?\d[\d\s\u00A0\u202F]*,\d{1,2}\s*$/iu;

/**
 * Нормализует поисковый запрос: нижний регистр, «ё» -> «е», схлопывание пробелов.
 */
export function normalizeSearchQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Обрезает строку до maxLen символов, добавляя многоточие при превышении.
 */
export function truncateLabel(value: string, maxLen: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Форматирует числовой остаток без лишних конечных нулей.
 */
export function formatQuantity(qty: number): string {
  if (!Number.isFinite(qty)) {
    return '0';
  }
  const rounded = Math.round(qty * 1_000_000) / 1_000_000;
  return String(rounded);
}

/**
 * Преобразует дату YYYY-MM-DD в формат ДД.ММ.ГГГГ.
 */
export function formatExpiryRu(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) {
    return isoDate;
  }
  return `${match[3]}.${match[2]}.${match[1]}`;
}

/**
 * Возвращает текущую календарную дату YYYY-MM-DD в часовом поясе Asia/Almaty.
 */
export function getAlmatyTodayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Almaty',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Вычисляет разницу в календарных днях между сроком годности и текущей датой (Asia/Almaty).
 * Отрицательное значение означает, что срок уже истёк.
 */
export function daysUntilExpiry(
  expiryIso: string,
  todayAlmatyIso: string,
): number {
  const expMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryIso.trim());
  const todayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayAlmatyIso.trim());
  if (!expMatch || !todayMatch) {
    return Number.POSITIVE_INFINITY;
  }

  const expUtc = Date.UTC(
    Number(expMatch[1]),
    Number(expMatch[2]) - 1,
    Number(expMatch[3]),
  );
  const todayUtc = Date.UTC(
    Number(todayMatch[1]),
    Number(todayMatch[2]) - 1,
    Number(todayMatch[3]),
  );

  return Math.round((expUtc - todayUtc) / 86_400_000);
}

/**
 * Форматирует строку серии для показа пользователю.
 * Если showPrices === false, отрезает последний сегмент с ценой.
 */
export function formatSeriesDisplay(
  rawSeries: string | null,
  showPrices: boolean,
): string {
  const cleaned = (rawSeries ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return 'без серии';
  }
  if (showPrices) {
    return cleaned;
  }
  const withoutPrice = cleaned.replace(SERIES_PRICE_TAIL_REGEX, '').trim();
  return withoutPrice || cleaned;
}

/**
 * Формирует текст и инлайн-клавиатуру для страницы результатов поиска.
 */
export function formatSearchResultsView(params: {
  query: string;
  items: SearchItemSummary[];
  page: number;
  totalCount: number;
  pageSize?: number;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? SEARCH_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(params.totalCount / pageSize));
  const safePage = Math.max(1, Math.min(params.page, totalPages));

  // Считаем повторы названий на текущей странице, чтобы при совпадении добавить 4 цифры кода
  const nameCounts = new Map<string, number>();
  for (const item of params.items) {
    const key = item.nomenclature.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const keyboard = new InlineKeyboard();

  for (const item of params.items) {
    const nameKey = item.nomenclature.trim().toLowerCase();
    const isDuplicateName = (nameCounts.get(nameKey) ?? 0) > 1;
    const shortName = truncateLabel(item.nomenclature, MAX_BUTTON_NAME_LEN);
    const codeSuffix =
      isDuplicateName && item.code ? ` (${item.code.slice(-4)})` : '';
    const buttonText = `${shortName}${codeSuffix} — ${formatQuantity(item.total_quantity)}`;
    keyboard.text(buttonText, `i:${item.item_key}`).row();
  }

  if (totalPages > 1) {
    if (safePage > 1) {
      keyboard.text('⬅️ Назад', `p:${safePage - 1}`);
    }
    if (safePage < totalPages) {
      keyboard.text('Вперёд ➡️', `p:${safePage + 1}`);
    }
  }

  const text = [
    `Результаты по запросу «${params.query}»:`,
    `Стр. ${safePage}/${totalPages}, найдено ${params.totalCount}`,
  ].join('\n');

  return { text, replyMarkup: keyboard };
}

/**
 * Сортирует серии по возрастанию срока годности (записи без срока — в конце).
 */
export function sortSeriesByExpiryAsc(
  rows: StockSeriesEntry[],
): StockSeriesEntry[] {
  return [...rows].sort((a, b) => {
    if (a.expiry_date && b.expiry_date) {
      const cmp = a.expiry_date.localeCompare(b.expiry_date);
      if (cmp !== 0) {
        return cmp;
      }
    } else if (a.expiry_date && !b.expiry_date) {
      return -1;
    } else if (!a.expiry_date && b.expiry_date) {
      return 1;
    }
    return (a.series ?? '').localeCompare(b.series ?? '', 'ru');
  });
}

/**
 * Форматирует карточку препарата по code (название, код, общий остаток, серии со статусом срока, дата синхронизации).
 */
export function formatItemCardView(params: {
  nomenclature: string;
  code: string | null;
  seriesRows: StockSeriesEntry[];
  lastSync: string | null;
  digestDays?: number;
  showPrices?: boolean;
  backToPage?: number | null;
  now?: Date;
}): { text: string; replyMarkup?: InlineKeyboard } {
  const digestDays = params.digestDays ?? DEFAULT_DIGEST_DAYS;
  const showPrices = Boolean(params.showPrices);
  const todayAlmaty = getAlmatyTodayIso(params.now);

  const sorted = sortSeriesByExpiryAsc(params.seriesRows);
  const totalQuantity = sorted.reduce((sum, row) => sum + row.quantity, 0);

  const headerLines = [
    params.nomenclature,
    `Код: ${params.code ?? 'не указан'}`,
    `Общий остаток: ${formatQuantity(totalQuantity)}`,
    '',
    'Серии:',
  ];

  const footerLines = [
    '',
    `Данные на: ${params.lastSync?.trim() ? params.lastSync.trim() : 'нет данных'}`,
  ];

  const visibleLimit = Math.min(sorted.length, MAX_CARD_SERIES);
  const seriesLines: string[] = [];

  // Резервируем место под заголовок, футер и возможную строку о скрытых сериях
  const reservedLength =
    headerLines.join('\n').length + footerLines.join('\n').length + 60;

  let currentLength = reservedLength;

  for (let i = 0; i < visibleLimit; i += 1) {
    const row = sorted[i];
    const seriesLabel = formatSeriesDisplay(row.series, showPrices);

    let expiryLabel: string;
    if (!row.expiry_date) {
      expiryLabel = 'срок не указан';
    } else {
      const daysLeft = daysUntilExpiry(row.expiry_date, todayAlmaty);
      const ruDate = formatExpiryRu(row.expiry_date);
      if (daysLeft < 0) {
        expiryLabel = `❌ ${ruDate}`;
      } else if (daysLeft <= digestDays) {
        expiryLabel = `⚠️ ${ruDate}`;
      } else {
        expiryLabel = ruDate;
      }
    }

    const line = `• ${seriesLabel} — ${expiryLabel} — ост. ${formatQuantity(row.quantity)}`;
    if (
      seriesLines.length > 0 &&
      currentLength + line.length + 1 > MAX_TELEGRAM_MESSAGE_LEN
    ) {
      break;
    }
    seriesLines.push(line);
    currentLength += line.length + 1;
  }

  const hiddenCount = sorted.length - seriesLines.length;
  if (hiddenCount > 0) {
    seriesLines.push(`… и ещё ${hiddenCount} сер. (скрыто)`);
  }

  const fullText = [...headerLines, ...seriesLines, ...footerLines].join('\n');

  let replyMarkup: InlineKeyboard | undefined;
  if (params.backToPage && params.backToPage >= 1) {
    replyMarkup = new InlineKeyboard().text(
      '⬅️ К результатам',
      `p:${params.backToPage}`,
    );
  }

  return { text: fullText, replyMarkup };
}
