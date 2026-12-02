import { InlineKeyboard } from 'grammy';
import type { SearchItemSummary, StockSeriesEntry } from './db';

export const SEARCH_PAGE_SIZE = 5;
export const DEFAULT_DIGEST_DAYS = 90;
const DEFAULT_LIST_NAME_LEN = 60;
const MIN_LIST_NAME_LEN = 12;
const MAX_CARD_SERIES = 25;
const MAX_TELEGRAM_MESSAGE_LEN = 4096;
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
 * Экранирует спецсимволы HTML для безопасной отправки сообщений с parse_mode: 'HTML' в Telegram.
 */
export function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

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
 * Форматирует числовой остаток с пробелом в качестве разделителя тысяч (например, «19 450»)
 * и без лишних нулей после запятой.
 */
export function formatQuantity(qty: number): string {
  if (!Number.isFinite(qty)) {
    return '0';
  }
  const rounded = Math.round(qty * 1_000_000) / 1_000_000;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const [intPart, fracPart] = String(normalized).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return fracPart ? `${formattedInt},${fracPart}` : formattedInt;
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

  const fallbackWithoutPrice =
    partsWithoutPrice.join(', ') || withoutDecimalPrice || cleaned;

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
 * Формирует компактный статус срока годности для списка результатов под мобильный экран:
 * - просрочен: «❌ просрочен» (без даты)
 * - истекает в пределах digest_days: «⚠️ до ДД.ММ.ГГГГ»
 * - запас срока достаточный: «✅ до ДД.ММ.ГГГГ»
 * - дата отсутствует: «срок не указан»
 */
export function formatCompactExpiryStatus(
  expiryDate: string | null,
  todayAlmatyIso: string,
  digestDays: number,
): string {
  if (!expiryDate) {
    return 'срок не указан';
  }
  const daysLeft = daysUntilExpiry(expiryDate, todayAlmatyIso);
  if (daysLeft < 0) {
    return '❌ просрочен';
  }
  const ruDate = formatExpiryRu(expiryDate);
  if (daysLeft <= digestDays) {
    return `⚠️ до ${ruDate}`;
  }
  return `✅ до ${ruDate}`;
}

/**
 * Формирует полный статус срока годности для карточки препарата:
 * - просрочен: «❌ просрочен ДД.ММ.ГГГГ»
 * - истекает в пределах digest_days: «⚠️ истекает ДД.ММ.ГГГГ (через N дн.)»
 * - запас срока достаточный: «✅ годен до ДД.ММ.ГГГГ»
 * - дата отсутствует: «срок не указан»
 */
export function formatExpiryStatus(
  expiryDate: string | null,
  todayAlmatyIso: string,
  digestDays: number,
): string {
  if (!expiryDate) {
    return 'срок не указан';
  }
  const daysLeft = daysUntilExpiry(expiryDate, todayAlmatyIso);
  const ruDate = formatExpiryRu(expiryDate);
  if (daysLeft < 0) {
    return `❌ просрочен ${ruDate}`;
  }
  if (daysLeft <= digestDays) {
    return `⚠️ истекает ${ruDate} (через ${daysLeft} дн.)`;
  }
  return `✅ годен до ${ruDate}`;
}

/**
 * Формирует HTML-текст списка результатов поиска и компактную инлайн-клавиатуру:
 * - до 5 позиций на странице, для каждой 2 строки:
 *   «N. Название (до 60 символов)[ (код …NNNN)]»
 *   «   📦 <b>1 234 шт.</b> · компактный статус срока»
 * - первый ряд кнопок: компактные номера «1» … «5»
 * - второй ряд кнопок (при totalPages > 1): «⬅️ Назад» / «Стр. X/Y» / «Вперёд ➡️»
 * - автоматически укорачивает названия (и при необходимости запрос), чтобы сообщение не превышало 4096 символов.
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

  // Считаем повторы названий на текущей странице, чтобы при совпадении добавить (код …NNNN)
  const nameCounts = new Map<string, number>();
  for (const item of params.items) {
    const key = item.nomenclature.replace(/\s+/g, ' ').trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const keyboard = new InlineKeyboard();
  params.items.forEach((item, index) => {
    keyboard.text(String(index + 1), `i:${item.item_key}`);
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

  const renderMessage = (nameMaxLen: number, queryMaxLen: number): string => {
    const lines: string[] = [];

    if (isFuzzy) {
      lines.push('Точных совпадений нет. Возможно, вы искали:');
    } else {
      const displayQuery = escapeTelegramHtml(
        truncateLabel(params.query, queryMaxLen),
      );
      lines.push(`Найдено ${params.totalCount} по запросу «${displayQuery}»`);
    }

    if (params.totalCount > CLARIFY_QUERY_THRESHOLD) {
      lines.push('Уточните запрос.');
    }

    lines.push('');

    params.items.forEach((item, index) => {
      const number = index + 1;
      const nameKey = item.nomenclature
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const isDuplicateName = (nameCounts.get(nameKey) ?? 0) > 1;

      const shortName = escapeTelegramHtml(
        truncateLabel(item.nomenclature, nameMaxLen),
      );

      let codeSuffix = '';
      if (isDuplicateName && item.code) {
        const cleanCode = item.code.trim();
        const codeTail =
          cleanCode.length > 4 ? `…${cleanCode.slice(-4)}` : cleanCode;
        codeSuffix = ` (код ${escapeTelegramHtml(codeTail)})`;
      }

      const qtyStr = formatQuantity(item.total_quantity);
      const expiryStatus = formatCompactExpiryStatus(
        item.nearest_expiry,
        todayAlmaty,
        digestDays,
      );

      lines.push(`${number}. ${shortName}${codeSuffix}`);
      lines.push(`   📦 <b>${qtyStr} шт.</b> · ${expiryStatus}`);
    });

    return lines.join('\n');
  };

  let currentNameMax = DEFAULT_LIST_NAME_LEN;
  let currentQueryMax = 120;
  let text = renderMessage(currentNameMax, currentQueryMax);

  // Следим за лимитом Telegram 4096 символов: уменьшаем длину названий (а затем и запроса)
  while (
    text.length > MAX_TELEGRAM_MESSAGE_LEN &&
    currentNameMax > MIN_LIST_NAME_LEN
  ) {
    currentNameMax = Math.max(MIN_LIST_NAME_LEN, currentNameMax - 8);
    text = renderMessage(currentNameMax, currentQueryMax);
  }

  while (text.length > MAX_TELEGRAM_MESSAGE_LEN && currentQueryMax > 20) {
    currentQueryMax = Math.max(20, currentQueryMax - 20);
    text = renderMessage(currentNameMax, currentQueryMax);
  }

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
 * Форматирует HTML-карточку препарата по code (название, код, общий остаток жирным,
 * серии по возрастанию срока с жирным остатком и статусом срока, дата обновления).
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

  const safeNomenclature = escapeTelegramHtml(params.nomenclature);
  // Оборачиваем код в <code>…</code>, чтобы Telegram не превращал его в ссылку-телефон и его можно было скопировать нажатием
  const codeDisplay = params.code
    ? `<code>${escapeTelegramHtml(params.code)}</code>`
    : 'не указан';
  const safeLastSync = params.lastSync?.trim()
    ? escapeTelegramHtml(params.lastSync.trim())
    : 'нет данных';

  const headerLines = [
    `💊 <b>${safeNomenclature}</b>`,
    `Код: ${codeDisplay} · Всего: <b>${formatQuantity(totalQuantity)} шт.</b>`,
    'Серии (по возрастанию срока):',
  ];

  const footerLines = ['', `Данные на: ${safeLastSync}`];

  const visibleLimit = Math.min(sorted.length, MAX_CARD_SERIES);
  const seriesBlocks: string[] = [];

  // Резервируем место под заголовок, футер и строку о скрытых сериях с учётом лимита 4096 символов
  const hiddenSuffixReserve = '\n… и ещё 999 сер. (скрыто)'.length;
  const baseLength =
    headerLines.join('\n').length +
    footerLines.join('\n').length +
    hiddenSuffixReserve +
    2;

  let currentLength = baseLength;

  for (let i = 0; i < visibleLimit; i += 1) {
    const row = sorted[i];
    const seriesLabel = escapeTelegramHtml(
      formatSeriesDisplay(row.series, showPrices),
    );
    const expiryStatus = formatExpiryStatus(
      row.expiry_date,
      todayAlmaty,
      digestDays,
    );
    const qtyText = formatQuantity(row.quantity);

    const block = `• ${seriesLabel}\n   <b>${qtyText} шт.</b> · ${expiryStatus}`;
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
