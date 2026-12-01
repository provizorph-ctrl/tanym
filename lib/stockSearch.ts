import { InlineKeyboard } from 'grammy';
import type { SearchItemSummary, StockSeriesEntry } from './db';

export const SEARCH_PAGE_SIZE = 8;
export const DEFAULT_DIGEST_DAYS = 90;
const MAX_LIST_NAME_LEN = 80;
const MAX_CARD_SERIES = 25;
const MAX_TELEGRAM_MESSAGE_LEN = 4000;
const CLARIFY_QUERY_THRESHOLD = 30;

/**
 * Регулярное выражение для удаления ценового хвоста с копейками из конца строки серии
 * (например, «В4004, 01.05.27, ИНДИЯ , 19 800,00» -> «В4004, 01.05.27, ИНДИЯ»).
 */
const SERIES_DECIMAL_PRICE_TAIL_REGEX =
  /,\s*(?:ц\.?\s*)?\d[\d\s\u00A0\u202F]*[.,]\d{1,2}\s*$/iu;

/**
 * Регулярное выражение для распознавания сегмента даты (ДД.ММ.ГГ, ДД.ММ.ГГГГ или ГГГГ-ММ-ДД).
 */
const SERIES_DATE_SEGMENT_REGEX = /^(?:\d{2}\.\d{2}\.\d{2,4}|\d{4}-\d{2}-\d{2})$/;

/**
 * Регулярное выражение для распознавания числового сегмента цены без копеек.
 */
const SERIES_INT_PRICE_REGEX = /^(?:ц\.?\s*)?\d[\d\s\u00A0\u202F]*$/iu;

/**
 * Нормализует поисковый запрос: нижний регистр, «ё» -> «е»,
 * замена всех символов кроме букв (вкл. казахские) и цифр на пробел.
 */
export function normalizeSearchQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^0-9a-zа-яәіңғүұқөһ]+/g, ' ')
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
 * Форматирует строку серии для показа в карточке.
 * - При showPrices === true возвращает исходную строку целиком (со схлопнутыми пробелами).
 * - При showPrices === false разбирает строку вида «номер [маркир.], дд.мм.гг, СТРАНА, цена»:
 *   оставляет номер (с пометкой «маркир.») и страну через « · », убирая дату и цену.
 * - Если структура нестандартная, возвращает исходную строку без последнего сегмента с ценой.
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

  // Сначала отрезаем ценовой хвост с копейками («, 19 800,00» или «, 19800.00»),
  // так как запятая внутри цены не должна ломать разбиение по запятым.
  const withoutDecimalPrice = cleaned
    .replace(SERIES_DECIMAL_PRICE_TAIL_REGEX, '')
    .trim();

  const rawParts = withoutDecimalPrice
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (rawParts.length === 0) {
    return cleaned;
  }

  // Если был указан отдельный сегмент даты, проверяем и убираем ценовой хвост без копеек в самом конце
  const hasDateSegment = rawParts.some((part) =>
    SERIES_DATE_SEGMENT_REGEX.test(part),
  );

  let partsWithoutPrice = [...rawParts];
  if (
    withoutDecimalPrice === cleaned &&
    partsWithoutPrice.length >= 2 &&
    SERIES_INT_PRICE_REGEX.test(partsWithoutPrice[partsWithoutPrice.length - 1])
  ) {
    // Целое число считаем ценой, если есть сегмент даты (или минимум 3 части)
    if (hasDateSegment || partsWithoutPrice.length >= 3) {
      partsWithoutPrice = partsWithoutPrice.slice(0, -1);
    }
  }

  const fallbackWithoutPrice = partsWithoutPrice.join(', ') || withoutDecimalPrice || cleaned;

  // Убираем сегменты с датами (дата срока годности выводится отдельной строкой)
  const nonDateParts = partsWithoutPrice.filter(
    (part) => !SERIES_DATE_SEGMENT_REGEX.test(part),
  );

  // Если «маркир.» попало отдельным сегментом после запятой, присоединяем к номеру серии
  const mergedParts: string[] = [];
  for (const part of nonDateParts) {
    if (/^маркир\.?$/iu.test(part) && mergedParts.length > 0) {
      mergedParts[mergedParts.length - 1] = `${mergedParts[mergedParts.length - 1]} ${part}`;
    } else {
      mergedParts.push(part);
    }
  }

  if (mergedParts.length === 0) {
    return fallbackWithoutPrice;
  }

  if (mergedParts.length === 1) {
    return mergedParts[0];
  }

  if (mergedParts.length === 2) {
    return `${mergedParts[0]} · ${mergedParts[1]}`;
  }

  // Нестандартный формат с 3+ сегментами без цены — возвращаем очищенную исходную строку без цены
  return fallbackWithoutPrice;
}

/**
 * Возвращает значок срока годности (❌ / ⚠️ / пусто) по дате и порогу digest_days.
 */
function getExpiryBadge(
  expiryDate: string | null,
  todayAlmatyIso: string,
  digestDays: number,
): { icon: string; daysLeft: number | null } {
  if (!expiryDate) {
    return { icon: '', daysLeft: null };
  }
  const daysLeft = daysUntilExpiry(expiryDate, todayAlmatyIso);
  if (daysLeft < 0) {
    return { icon: '❌', daysLeft };
  }
  if (daysLeft <= digestDays) {
    return { icon: '⚠️', daysLeft };
  }
  return { icon: '', daysLeft };
}

/**
 * Формирует нумерованный список результатов поиска и компактную инлайн-клавиатуру:
 * - текст сообщения: заголовок + до 8 нумерованных строк вида «1. Название — 670 шт. · ⚠️ до 28.02.2027»
 * - первый ряд кнопок: компактные номера «1» … «8»
 * - второй ряд кнопок (при totalPages > 1): «⬅️ Назад» / «Стр. X/Y» / «Вперёд ➡️»
 */
export function formatSearchResultsView(params: {
  query: string;
  items: SearchItemSummary[];
  page: number;
  totalCount: number;
  isFuzzy?: boolean;
  digestDays?: number;
  pageSize?: number;
  now?: Date;
}): { text: string; replyMarkup: InlineKeyboard } {
  const pageSize = params.pageSize ?? SEARCH_PAGE_SIZE;
  const digestDays = params.digestDays ?? DEFAULT_DIGEST_DAYS;
  const todayAlmaty = getAlmatyTodayIso(params.now);
  const totalPages = Math.max(1, Math.ceil(params.totalCount / pageSize));
  const safePage = Math.max(1, Math.min(params.page, totalPages));
  const isFuzzy =
    params.isFuzzy ?? params.items.some((item) => Boolean(item.is_fuzzy));

  const lines: string[] = [];

  if (isFuzzy) {
    lines.push('Точных совпадений нет. Возможно, вы искали:');
  } else {
    lines.push(`Найдено ${params.totalCount} по запросу «${params.query}»`);
  }

  if (params.totalCount > CLARIFY_QUERY_THRESHOLD) {
    lines.push('Уточните запрос.');
  }

  lines.push('');

  const keyboard = new InlineKeyboard();

  params.items.forEach((item, index) => {
    const number = index + 1;
    const shortName = truncateLabel(item.nomenclature, MAX_LIST_NAME_LEN);
    const qtyStr = formatQuantity(item.total_quantity);

    let line = `${number}. ${shortName} — ${qtyStr} шт.`;
    if (item.nearest_expiry) {
      const { icon } = getExpiryBadge(
        item.nearest_expiry,
        todayAlmaty,
        digestDays,
      );
      const ruDate = formatExpiryRu(item.nearest_expiry);
      const prefix = icon ? `${icon} ` : '';
      line += ` · ${prefix}до ${ruDate}`;
    }
    lines.push(line);

    keyboard.text(String(number), `i:${item.item_key}`);
  });

  if (totalPages > 1) {
    keyboard.row();
    if (safePage > 1) {
      keyboard.text('⬅️ Назад', `p:${safePage - 1}`);
    }
    keyboard.text(`Стр. ${safePage}/${totalPages}`, 'noop');
    if (safePage < totalPages) {
      keyboard.text('Вперёд ➡️', `p:${safePage + 1}`);
    }
  }

  return { text: lines.join('\n'), replyMarkup: keyboard };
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
 * Форматирует карточку препарата по code (название, код, общий остаток, серии по возрастанию срока, дата обновления).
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
    `💊 ${params.nomenclature}`,
    `Код: ${params.code ?? 'не указан'} · Всего: ${formatQuantity(totalQuantity)} шт.`,
    'Серии (по возрастанию срока):',
  ];

  const footerLines = [
    '',
    `Данные на: ${params.lastSync?.trim() ? params.lastSync.trim() : 'нет данных'}`,
  ];

  const visibleLimit = Math.min(sorted.length, MAX_CARD_SERIES);
  const seriesBlocks: string[] = [];

  // Резервируем место под заголовок, футер и строку о скрытых сериях
  const reservedLength =
    headerLines.join('\n').length + footerLines.join('\n').length + 60;

  let currentLength = reservedLength;

  for (let i = 0; i < visibleLimit; i += 1) {
    const row = sorted[i];
    const seriesLabel = formatSeriesDisplay(row.series, showPrices);
    const { icon, daysLeft } = getExpiryBadge(
      row.expiry_date,
      todayAlmaty,
      digestDays,
    );
    const qtyText = `${formatQuantity(row.quantity)} шт.`;

    const titleLine = icon ? `${icon} ${seriesLabel}` : seriesLabel;
    let detailLine: string;

    if (!row.expiry_date || daysLeft === null) {
      detailLine = `   срок не указан · ${qtyText}`;
    } else {
      const ruDate = formatExpiryRu(row.expiry_date);
      if (daysLeft < 0) {
        detailLine = `   до ${ruDate} (просрочено ${Math.abs(daysLeft)} дн. назад) · ${qtyText}`;
      } else {
        detailLine = `   до ${ruDate} (через ${daysLeft} дн.) · ${qtyText}`;
      }
    }

    const block = `${titleLine}\n${detailLine}`;
    if (
      seriesBlocks.length > 0 &&
      currentLength + block.length + 1 > MAX_TELEGRAM_MESSAGE_LEN
    ) {
      break;
    }
    seriesBlocks.push(block);
    currentLength += block.length + 1;
  }

  const hiddenCount = sorted.length - seriesBlocks.length;
  if (hiddenCount > 0) {
    seriesBlocks.push(`… и ещё ${hiddenCount} сер. (скрыто)`);
  }

  const fullText = [...headerLines, ...seriesBlocks, ...footerLines].join('\n');

  let replyMarkup: InlineKeyboard | undefined;
  if (params.backToPage && params.backToPage >= 1) {
    replyMarkup = new InlineKeyboard().text(
      '⬅️ К результатам',
      `p:${params.backToPage}`,
    );
  }

  return { text: fullText, replyMarkup };
}
