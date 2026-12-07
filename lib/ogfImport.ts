import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { collapseWhitespace, parseLocalizedNumber } from './stockImport';
import { getAlmatyTodayIso, truncateLabel } from './stockSearch';

/**
 * Очищенная строка позиции «Материальной ведомости» ОГФ для сохранения в ogf_ledger.
 */
export interface OgfLedgerRowInput {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  price: number | null;
  opening_qty: number;
  opening_sum: number;
  receipt_qty: number;
  receipt_sum: number;
  expense_qty: number;
  expense_sum: number;
  closing_qty: number;
  closing_sum: number;
}

/**
 * Агрегированные итоги по 8 числовым колонкам ведомости ОГФ.
 */
export interface OgfTotalsSummary {
  opening_qty: number;
  opening_sum: number;
  receipt_qty: number;
  receipt_sum: number;
  expense_qty: number;
  expense_sum: number;
  closing_qty: number;
  closing_sum: number;
}

/**
 * Результат сверки суммы позиций со строкой «Итого» в файле.
 */
export interface OgfTotalsCheck {
  totalRowFound: boolean;
  matched: boolean;
  mismatches: string[];
  computedTotals: OgfTotalsSummary;
  fileTotals: OgfTotalsSummary | null;
}

/**
 * Результат разбора и проверки .xlsx файла «Материальная ведомость» ОГФ.
 */
export interface OgfImportReport {
  dateFrom: string;
  dateTo: string;
  warehouse: string;
  rows: OgfLedgerRowInput[];
  itemsCount: number;
  skippedNonItemCount: number;
  withExpenseCount: number;
  withReceiptCount: number;
  fractionalCount: number;
  formulaMismatchCount: number;
  totalsCheck: OgfTotalsCheck;
  categoriesFound?: string[];
}

/**
 * Ошибка валидации или формата файла «Материальная ведомость» ОГФ.
 */
export class OgfImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OgfImportError';
  }
}

/**
 * Дополнительные параметры разбора файла «Материальная ведомость» ОГФ.
 */
export interface ParseOgfXlsxOptions {
  /** Подпись к файлу в Telegram (используется как запасной источник периода). */
  caption?: string;
  /** Текущее время для проверки границ периода в часовом поясе Asia/Almaty (удобно для тестов). */
  now?: Date;
}

interface OgfColumnMap {
  name: number;
  account: number;
  code: number;
  unit: number;
  mnn: number;
  priceOpening: number;
  openingQty: number;
  openingSum: number;
  receiptQty: number;
  receiptSum: number;
  expenseQty: number;
  expenseSum: number;
  priceClosing: number;
  closingQty: number;
  closingSum: number;
}

// Запасные 1-based индексы колонок (соответствуют 0-индексам 1,4,5,6,8,9,10,11,12,13,14,15,16,17,18 из 1С)
const DEFAULT_OGF_COLUMNS: OgfColumnMap = {
  name: 2,
  account: 5,
  code: 6,
  unit: 7,
  mnn: 9,
  priceOpening: 10,
  openingQty: 11,
  openingSum: 12,
  receiptQty: 13,
  receiptSum: 14,
  expenseQty: 15,
  expenseSum: 16,
  priceClosing: 17,
  closingQty: 18,
  closingSum: 19,
};

const TOTALS_TOLERANCE = 0.5;
const BALANCE_TOLERANCE = 0.01;
const MAX_OGF_PERIOD_DAYS = 400;
const TOP_PERIOD_SCAN_ROWS = 12;
const MAX_DIAGNOSTIC_CELLS = 5;
const MAX_DIAGNOSTIC_CELL_LEN = 80;

/**
 * Нормализует пробелы (включая неразрывные и узкие пробелы) и удаляет невидимые символы.
 */
function normalizePeriodText(raw: string): string {
  return collapseWhitespace(
    raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F]/g, ' '),
  );
}

/**
 * Преобразует объект Date в строку формата ДД.ММ.ГГГГ (по UTC, как хранит ExcelJS).
 */
function formatExcelUtcDateRu(value: Date): string {
  return `${String(value.getUTCDate()).padStart(2, '0')}.${String(
    value.getUTCMonth() + 1,
  ).padStart(2, '0')}.${value.getUTCFullYear()}`;
}

/**
 * Извлекает текстовое представление ячейки ExcelJS (для объединённых ячеек читает главную ячейку).
 */
function extractCellText(cell: ExcelJS.Cell | undefined): string {
  if (!cell) {
    return '';
  }
  const targetCell = cell.isMerged && cell.master ? cell.master : cell;
  const value = targetCell.value;
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return normalizePeriodText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return normalizePeriodText(String(value));
  }
  if (value instanceof Date) {
    return formatExcelUtcDateRu(value);
  }
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return normalizePeriodText(
        value.richText.map((part) => part.text ?? '').join(''),
      );
    }
    if ('result' in value) {
      const res = value.result;
      if (res === null || res === undefined) {
        return '';
      }
      if (res instanceof Date) {
        return formatExcelUtcDateRu(res);
      }
      if (typeof res === 'object' && 'error' in res) {
        return '';
      }
      return normalizePeriodText(String(res));
    }
    if ('text' in value && typeof value.text === 'string') {
      return normalizePeriodText(value.text);
    }
  }
  return '';
}

/**
 * Извлекает текст строго из указанной колонки строки.
 * Если ячейка является ведомой частью горизонтального объединения (главная ячейка в другой колонке),
 * возвращает пустую строку, чтобы заголовок группы/итога из колонки A/B не попадал в «Код» и «Ед.изм.».
 */
function extractOwnColumnText(row: ExcelJS.Row, colNumber: number): string {
  const cell = row.getCell(colNumber);
  if (cell.isMerged && cell.master) {
    const masterCol = Number(cell.master.col);
    if (Number.isFinite(masterCol) && masterCol !== colNumber) {
      return '';
    }
  }
  return extractCellText(cell);
}

/**
 * Извлекает числовое значение ячейки ExcelJS (пустая ячейка трактуется как 0).
 */
function extractCellNumber(
  cell: ExcelJS.Cell | undefined,
): { ok: true; value: number; empty: boolean } | { ok: false } {
  if (!cell || cell.value === null || cell.value === undefined) {
    return { ok: true, value: 0, empty: true };
  }

  let raw: unknown = cell.value;
  if (typeof raw === 'object' && raw !== null) {
    if ('result' in raw) {
      raw = (raw as { result?: unknown }).result;
    } else if ('richText' in raw && Array.isArray((raw as { richText?: unknown[] }).richText)) {
      raw = (raw as { richText: Array<{ text?: string }> }).richText
        .map((p) => p.text ?? '')
        .join('');
    }
  }

  if (raw === null || raw === undefined) {
    return { ok: true, value: 0, empty: true };
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return { ok: true, value: 0, empty: true };
  }

  const parsed = parseLocalizedNumber(raw);
  if (!parsed.ok) {
    return { ok: false };
  }
  return { ok: true, value: parsed.value, empty: false };
}

/**
 * Собирает текст строки таблицы без дублирования объединённых ячеек.
 */
function getRowUniqueText(row: ExcelJS.Row, maxCol: number): string {
  const parts: string[] = [];
  const seenMasters = new Set<string>();

  for (let c = 1; c <= maxCol; c += 1) {
    const cell = row.getCell(c);
    const masterAddr = cell.isMerged && cell.master ? cell.master.address : cell.address;
    if (seenMasters.has(masterAddr)) {
      continue;
    }
    seenMasters.add(masterAddr);
    const text = extractCellText(cell);
    if (text) {
      parts.push(text);
    }
  }

  return collapseWhitespace(parts.join(' '));
}

/**
 * Словарь русских названий месяцев в именительном и родительном падежах.
 */
const RU_MONTHS: Record<string, number> = {
  январь: 1,
  января: 1,
  февраль: 2,
  февраля: 2,
  март: 3,
  марта: 3,
  апрель: 4,
  апреля: 4,
  май: 5,
  мая: 5,
  июнь: 6,
  июня: 6,
  июль: 7,
  июля: 7,
  август: 8,
  августа: 8,
  сентябрь: 9,
  сентября: 9,
  октябрь: 10,
  октября: 10,
  ноябрь: 11,
  ноября: 11,
  декабрь: 12,
  декабря: 12,
};

/**
 * Собирает YYYY-MM-DD с календарной проверкой (например, 31 ноября -> null).
 */
function buildValidIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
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
 * Возвращает последний календарный день указанного месяца и года.
 */
function getLastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Разбирает дату формата ДД.ММ.ГГГГ или ДД.ММ.ГГ в YYYY-MM-DD с проверкой календаря.
 */
function parseRuDateToIso(raw: string): string | null {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/.exec(raw.trim());
  if (!match) {
    return null;
  }

  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = Number(match[3]);
  if (match[3].length === 2) {
    year += 2000;
  }

  return buildValidIsoDate(year, month, day);
}

/**
 * Разбирает словесную или цифровую дату (например: «3 декабря 2026 г.», «03.12.2026 года»).
 */
function parseFlexibleDateTokenToIso(rawToken: string): string | null {
  const cleaned = normalizePeriodText(rawToken)
    .replace(/\s*(?:г\.?|года?)$/iu, '')
    .trim();

  if (!cleaned) {
    return null;
  }

  const numeric = parseRuDateToIso(cleaned);
  if (numeric) {
    return numeric;
  }

  const wordMatch = /^(\d{1,2})\s+([а-яё]+)\s+(\d{4})$/iu.exec(cleaned);
  if (!wordMatch) {
    return null;
  }

  const day = Number(wordMatch[1]);
  const month = RU_MONTHS[wordMatch[2].toLowerCase()];
  const year = Number(wordMatch[3]);
  if (!month) {
    return null;
  }

  return buildValidIsoDate(year, month, day);
}

/**
 * Преобразует YYYY-MM-DD в ДД.ММ.ГГГГ.
 */
export function formatIsoDateRu(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  return `${m[3]}.${m[2]}.${m[1]}`;
}

/**
 * Очищает строку категории вида «1311_Лексредства ГЗ (239/052/102)» -> «Лексредства ГЗ».
 */
export function cleanOgfCategory(raw: string): string | null {
  const collapsed = collapseWhitespace(raw);
  if (!collapsed) {
    return null;
  }
  const withoutPrefix = collapsed.replace(/^\d+[_\s-]+/, '');
  const withoutParens = withoutPrefix.replace(/(?:\s*\([^)]*\))+\s*$/u, '');
  const cleaned = collapseWhitespace(withoutParens);
  return cleaned || null;
}

/**
 * Нормализует название склада для нечувствительного к регистру, пробелам и кавычкам сравнения.
 */
function normalizeWarehouseLabel(raw: string): string {
  return collapseWhitespace(raw)
    .replace(/^["«“']+|["»”']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Названия месяцев (именительный и родительный падеж) без учёта регистра
const MONTH_WORDS_PATTERN =
  '(?:январ[ья]|феврал[ья]|март[а]?|апрел[ья]|ма[йя]|июн[яь]|июл[ья]|август[а]?|сентябр[ья]|октябр[ья]|ноябр[ья]|декабр[ья])';
// Необязательный суффикс «г.», «г», «года», «год»
const YEAR_SUFFIX_OPT = '(?:\\s*(?:г\\.?|года?)(?![а-яёa-z0-9]))?';
// Обязательный суффикс «г.» / «года» для одиночного года (чтобы не путать с кодами счетов вроде 1311)
const YEAR_SUFFIX_REQ = '\\s*(?:г\\.?|года?)(?![а-яёa-z0-9])';

// Атомы одной даты: цифровая (03.12.2026) или словесная (3 декабря 2026 г.)
const NUMERIC_DATE_UNGROUPED = `(?:(?<!\\d)\\d{1,2}\\.\\d{1,2}\\.(?:\\d{4}|\\d{2})(?!\\d)${YEAR_SUFFIX_OPT})`;
const WORD_DATE_UNGROUPED = `(?:(?<!\\d)\\d{1,2}\\s+${MONTH_WORDS_PATTERN}\\s+\\d{4}(?!\\d)${YEAR_SUFFIX_OPT})`;
const ANY_DATE_UNGROUPED = `(?:${WORD_DATE_UNGROUPED}|${NUMERIC_DATE_UNGROUPED})`;

// Разделители диапазона: «-», «–», «—» или слово «по»
const RANGE_SEP_PATTERN =
  '(?:\\s*[-–—−]\\s*|\\s*(?<![а-яёa-z])по(?:\\s+|(?=\\d)))';
// Для подписи (caption) дополнительно допускаем «и»
const CAPTION_RANGE_SEP_PATTERN =
  '(?:\\s*[-–—−]\\s*|\\s*(?<![а-яёa-z])(?:по|и)(?:\\s+|(?=\\d)))';

// Контекстный префикс в ячейках шапки листа («за ...», «период ...», либо «с ... по ...» для диапазонов)
const HEADER_PREFIX_PATTERN =
  '(?<![а-яёa-z0-9])(?:за(?:\\s+период)?(?:\\s+(?:с|на))?|период(?:\\s*(?::|с|=|-|–|—))?)(?![а-яёa-z0-9])\\s*';
const HEADER_RANGE_PREFIX_PATTERN =
  '(?<![а-яёa-z0-9])(?:за(?:\\s+период)?(?:\\s+с)?|период(?:\\s*(?::|с|=|-|–|—))?|с)(?![а-яёa-z0-9])\\s*';

// Уровень 1 (диапазон): две полные даты (словами или цифрами) либо компактный диапазон «с 1 по 3 декабря 2026 г.» / «1 декабря - 3 декабря 2026 г.»
const HEADER_RANGE_FULL_RE = new RegExp(
  `${HEADER_RANGE_PREFIX_PATTERN}(${ANY_DATE_UNGROUPED})${RANGE_SEP_PATTERN}(${ANY_DATE_UNGROUPED})`,
  'iu',
);
const HEADER_RANGE_COMPACT_MONTH_RE = new RegExp(
  `${HEADER_RANGE_PREFIX_PATTERN}(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})${RANGE_SEP_PATTERN}(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const HEADER_RANGE_SAME_MONTH_RE = new RegExp(
  `${HEADER_RANGE_PREFIX_PATTERN}(\\d{1,2})${RANGE_SEP_PATTERN}(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);

// Уровень 2 (одна дата): словами или цифрами
const HEADER_SINGLE_DATE_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}(${ANY_DATE_UNGROUPED})`,
  'iu',
);

// Уровень 3 (крупный период): месяц, квартал, полугодие, N месяцев, год
const HEADER_MONTH_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const HEADER_QUARTER_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}([1-4]|iv|iii|ii|i)(?:\\s*-?\\s*[йм])?\\s*(?:квартал|кв\\.?)(?![а-яёa-z0-9])\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const HEADER_HALF_YEAR_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}([12]|ii|i)(?:\\s*-?\\s*[ео])?\\s*полугоди[ея]\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const HEADER_N_MONTHS_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}(\\d{1,2})\\s+месяц(?:ев|а)?\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const HEADER_YEAR_RE = new RegExp(
  `${HEADER_PREFIX_PATTERN}(\\d{4})${YEAR_SUFFIX_REQ}`,
  'iu',
);

// Варианты для подписи (caption), где пользователь может не писать слово «за»
const CAPTION_RANGE_FULL_RE = new RegExp(
  `(${ANY_DATE_UNGROUPED})${CAPTION_RANGE_SEP_PATTERN}(${ANY_DATE_UNGROUPED})`,
  'iu',
);
const CAPTION_RANGE_COMPACT_MONTH_RE = new RegExp(
  `(?<!\\d)(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})${CAPTION_RANGE_SEP_PATTERN}(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_RANGE_SAME_MONTH_RE = new RegExp(
  `(?<!\\d)(\\d{1,2})${CAPTION_RANGE_SEP_PATTERN}(\\d{1,2})\\s+(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_SINGLE_DATE_RE = new RegExp(`(${ANY_DATE_UNGROUPED})`, 'iu');
const CAPTION_MONTH_RE = new RegExp(
  `(?<![а-яёa-z0-9])(${MONTH_WORDS_PATTERN})\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_QUARTER_RE = new RegExp(
  `(?<![а-яёa-z0-9])([1-4]|iv|iii|ii|i)(?:\\s*-?\\s*[йм])?\\s*(?:квартал|кв\\.?)(?![а-яёa-z0-9])\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_HALF_YEAR_RE = new RegExp(
  `(?<![а-яёa-z0-9])([12]|ii|i)(?:\\s*-?\\s*[ео])?\\s*полугоди[ея]\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_N_MONTHS_RE = new RegExp(
  `(?<!\\d)(\\d{1,2})\\s+месяц(?:ев|а)?\\s+(\\d{4})(?!\\d)${YEAR_SUFFIX_OPT}`,
  'iu',
);
const CAPTION_YEAR_RE = new RegExp(
  `(?<!\\d)(\\d{4})${YEAR_SUFFIX_REQ}`,
  'iu',
);

/**
 * Преобразует номер квартала/полугодия из арабских или римских цифр в число.
 */
function parseOrdinalToken(raw: string): number {
  const clean = raw.trim().toLowerCase();
  if (clean === 'i') return 1;
  if (clean === 'ii') return 2;
  if (clean === 'iii') return 3;
  if (clean === 'iv') return 4;
  return Number(clean);
}

/**
 * Считает количество календарных дней в периоде включительно.
 */
export function countPeriodDaysInclusive(dateFrom: string, dateTo: string): number {
  const f = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateFrom);
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateTo);
  if (!f || !t) {
    return 0;
  }
  const fromUtc = Date.UTC(Number(f[1]), Number(f[2]) - 1, Number(f[3]));
  const toUtc = Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]));
  return Math.floor((toUtc - fromUtc) / (24 * 60 * 60 * 1000)) + 1;
}

/**
 * Проверяет корректность найденного периода:
 * - dateFrom не позже dateTo;
 * - обе даты не в будущем (по часовому поясу Asia/Almaty);
 * - длина периода не превышает 400 дней.
 */
function validatePeriodRange(
  dateFrom: string,
  dateTo: string,
  now: Date,
): { dateFrom: string; dateTo: string } {
  if (dateFrom > dateTo) {
    throw new OgfImportError(
      `Дата начала периода (${formatIsoDateRu(dateFrom)}) больше даты окончания (${formatIsoDateRu(dateTo)}).`,
    );
  }

  const todayAlmaty = getAlmatyTodayIso(now);
  if (dateFrom > todayAlmaty || dateTo > todayAlmaty) {
    throw new OgfImportError(
      `Период отчёта (${formatIsoDateRu(dateFrom)}–${formatIsoDateRu(dateTo)}) не может быть в будущем (сегодня по Asia/Almaty: ${formatIsoDateRu(todayAlmaty)}).`,
    );
  }

  const periodDays = countPeriodDaysInclusive(dateFrom, dateTo);
  if (periodDays > MAX_OGF_PERIOD_DAYS) {
    throw new OgfImportError(
      `Период отчёта (${periodDays} дн.) превышает допустимый максимум в ${MAX_OGF_PERIOD_DAYS} дней.`,
    );
  }

  return { dateFrom, dateTo };
}

/**
 * Приоритет 1: ищет диапазон дат (цифрами или словами, с «-»/«–»/«—» или «с … по …»).
 */
function matchRangePeriod(
  text: string,
  allowBarePrefix: boolean,
): { dateFrom: string; dateTo: string } | null {
  const fullRe = allowBarePrefix ? CAPTION_RANGE_FULL_RE : HEADER_RANGE_FULL_RE;
  const fullMatch = fullRe.exec(text);
  if (fullMatch) {
    const dateFrom = parseFlexibleDateTokenToIso(fullMatch[1]);
    const dateTo = parseFlexibleDateTokenToIso(fullMatch[2]);
    if (!dateFrom || !dateTo) {
      throw new OgfImportError(
        `Некорректная дата периода в тексте «${truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN)}».`,
      );
    }
    return { dateFrom, dateTo };
  }

  const compactMonthRe = allowBarePrefix
    ? CAPTION_RANGE_COMPACT_MONTH_RE
    : HEADER_RANGE_COMPACT_MONTH_RE;
  const compactMonthMatch = compactMonthRe.exec(text);
  if (compactMonthMatch) {
    const year = Number(compactMonthMatch[5]);
    const m1 = RU_MONTHS[compactMonthMatch[2].toLowerCase()];
    const m2 = RU_MONTHS[compactMonthMatch[4].toLowerCase()];
    const dateFrom = m1 ? buildValidIsoDate(year, m1, Number(compactMonthMatch[1])) : null;
    const dateTo = m2 ? buildValidIsoDate(year, m2, Number(compactMonthMatch[3])) : null;
    if (!dateFrom || !dateTo) {
      throw new OgfImportError(
        `Некорректная дата периода в тексте «${truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN)}».`,
      );
    }
    return { dateFrom, dateTo };
  }

  const sameMonthRe = allowBarePrefix
    ? CAPTION_RANGE_SAME_MONTH_RE
    : HEADER_RANGE_SAME_MONTH_RE;
  const sameMonthMatch = sameMonthRe.exec(text);
  if (sameMonthMatch) {
    const year = Number(sameMonthMatch[4]);
    const month = RU_MONTHS[sameMonthMatch[3].toLowerCase()];
    const dateFrom = month ? buildValidIsoDate(year, month, Number(sameMonthMatch[1])) : null;
    const dateTo = month ? buildValidIsoDate(year, month, Number(sameMonthMatch[2])) : null;
    if (!dateFrom || !dateTo) {
      throw new OgfImportError(
        `Некорректная дата периода в тексте «${truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN)}».`,
      );
    }
    return { dateFrom, dateTo };
  }

  return null;
}

/**
 * Приоритет 2: ищет одну дату (словами или цифрами).
 */
function matchSingleDatePeriod(
  text: string,
  allowBarePrefix: boolean,
): { dateFrom: string; dateTo: string } | null {
  const re = allowBarePrefix ? CAPTION_SINGLE_DATE_RE : HEADER_SINGLE_DATE_RE;
  const match = re.exec(text);
  if (!match) {
    return null;
  }

  const date = parseFlexibleDateTokenToIso(match[1]);
  if (!date) {
    throw new OgfImportError(
      `Некорректная дата периода в тексте «${truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN)}».`,
    );
  }
  return { dateFrom: date, dateTo: date };
}

/**
 * Приоритет 3: ищет месяц, квартал, полугодие, «N месяцев» или год целиком.
 */
function matchSummaryPeriod(
  text: string,
  allowBarePrefix: boolean,
): { dateFrom: string; dateTo: string } | null {
  // 3.1 Месяц: «за Декабрь 2026 г.» -> 01.12.2026–31.12.2026
  const monthRe = allowBarePrefix ? CAPTION_MONTH_RE : HEADER_MONTH_RE;
  const monthMatch = monthRe.exec(text);
  if (monthMatch) {
    const month = RU_MONTHS[monthMatch[1].toLowerCase()];
    const year = Number(monthMatch[2]);
    if (month && year >= 1900 && year <= 2100) {
      const dateFrom = buildValidIsoDate(year, month, 1);
      const dateTo = buildValidIsoDate(year, month, getLastDayOfMonth(year, month));
      if (dateFrom && dateTo) {
        return { dateFrom, dateTo };
      }
    }
  }

  // 3.2 Квартал: «за 4 квартал 2026 г.» -> 01.10.2026–31.12.2026
  const quarterRe = allowBarePrefix ? CAPTION_QUARTER_RE : HEADER_QUARTER_RE;
  const quarterMatch = quarterRe.exec(text);
  if (quarterMatch) {
    const quarter = parseOrdinalToken(quarterMatch[1]);
    const year = Number(quarterMatch[2]);
    if (quarter >= 1 && quarter <= 4 && year >= 1900 && year <= 2100) {
      const startMonth = (quarter - 1) * 3 + 1;
      const endMonth = startMonth + 2;
      const dateFrom = buildValidIsoDate(year, startMonth, 1);
      const dateTo = buildValidIsoDate(year, endMonth, getLastDayOfMonth(year, endMonth));
      if (dateFrom && dateTo) {
        return { dateFrom, dateTo };
      }
    }
  }

  // 3.3 Полугодие: «за 2 полугодие 2026 г.» -> 01.07.2026–31.12.2026
  const halfRe = allowBarePrefix ? CAPTION_HALF_YEAR_RE : HEADER_HALF_YEAR_RE;
  const halfMatch = halfRe.exec(text);
  if (halfMatch) {
    const half = parseOrdinalToken(halfMatch[1]);
    const year = Number(halfMatch[2]);
    if ((half === 1 || half === 2) && year >= 1900 && year <= 2100) {
      const startMonth = half === 1 ? 1 : 7;
      const endMonth = half === 1 ? 6 : 12;
      const dateFrom = buildValidIsoDate(year, startMonth, 1);
      const dateTo = buildValidIsoDate(year, endMonth, getLastDayOfMonth(year, endMonth));
      if (dateFrom && dateTo) {
        return { dateFrom, dateTo };
      }
    }
  }

  // 3.4 N месяцев с начала года: «за 9 месяцев 2026 г.» -> 01.01.2026–30.09.2026
  const nMonthsRe = allowBarePrefix ? CAPTION_N_MONTHS_RE : HEADER_N_MONTHS_RE;
  const nMonthsMatch = nMonthsRe.exec(text);
  if (nMonthsMatch) {
    const monthsCount = Number(nMonthsMatch[1]);
    const year = Number(nMonthsMatch[2]);
    if (monthsCount >= 1 && monthsCount <= 12 && year >= 1900 && year <= 2100) {
      const dateFrom = buildValidIsoDate(year, 1, 1);
      const dateTo = buildValidIsoDate(year, monthsCount, getLastDayOfMonth(year, monthsCount));
      if (dateFrom && dateTo) {
        return { dateFrom, dateTo };
      }
    }
  }

  // 3.5 Год целиком: «за 2026 г.» -> 01.01.2026–31.12.2026
  const yearRe = allowBarePrefix ? CAPTION_YEAR_RE : HEADER_YEAR_RE;
  const yearMatch = yearRe.exec(text);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    if (year >= 1900 && year <= 2100) {
      const dateFrom = buildValidIsoDate(year, 1, 1);
      const dateTo = buildValidIsoDate(year, 12, 31);
      if (dateFrom && dateTo) {
        return { dateFrom, dateTo };
      }
    }
  }

  return null;
}

/**
 * Разбирает период отчёта из одной строки текста с соблюдением приоритета:
 * 1) диапазон, 2) одна дата, 3) месяц / квартал / полугодие / N месяцев / год.
 */
export function parseOgfPeriodFromText(
  rawText: string,
  allowBarePrefix = false,
): { dateFrom: string; dateTo: string } | null {
  const text = normalizePeriodText(rawText);
  if (!text) {
    return null;
  }

  return (
    matchRangePeriod(text, allowBarePrefix) ??
    matchSingleDatePeriod(text, allowBarePrefix) ??
    matchSummaryPeriod(text, allowBarePrefix)
  );
}

/**
 * Собирает уникальные непустые ячейки (с учётом главных ячеек объединённых областей)
 * и тексты строк из первых N строк листа.
 */
function collectTopWorksheetTexts(
  worksheet: ExcelJS.Worksheet,
  maxCol: number,
  maxRows: number,
): {
  rows: Array<{ rowNumber: number; cellTexts: string[]; rowText: string }>;
  firstFiveCells: string[];
} {
  const topLimit = Math.min(worksheet.rowCount, maxRows);
  const seenSheetMasters = new Set<string>();
  const firstFiveCells: string[] = [];
  const rows: Array<{ rowNumber: number; cellTexts: string[]; rowText: string }> = [];

  for (let r = 1; r <= topLimit; r += 1) {
    const row = worksheet.getRow(r);
    const seenRowMasters = new Set<string>();
    const colEntries: Array<{ col: number; text: string }> = [];

    // Сначала читаем все реально заполненные ячейки строки (включая колонки правее maxCol)
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const targetCell = cell.isMerged && cell.master ? cell.master : cell;
      const masterAddr = targetCell.address;
      if (seenRowMasters.has(masterAddr)) {
        return;
      }
      seenRowMasters.add(masterAddr);

      const text = extractCellText(targetCell);
      if (!text) {
        return;
      }

      colEntries.push({ col: colNumber, text });

      if (!seenSheetMasters.has(masterAddr)) {
        seenSheetMasters.add(masterAddr);
        if (firstFiveCells.length < MAX_DIAGNOSTIC_CELLS) {
          firstFiveCells.push(truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN));
        }
      }
    });

    // Дополнительно проверяем столбцы 1..maxCol на случай объединённых ячеек, чья главная ячейка выше
    for (let c = 1; c <= maxCol; c += 1) {
      const cell = row.getCell(c);
      const targetCell = cell.isMerged && cell.master ? cell.master : cell;
      const masterAddr = targetCell.address;
      if (seenRowMasters.has(masterAddr)) {
        continue;
      }
      seenRowMasters.add(masterAddr);

      const text = extractCellText(targetCell);
      if (!text) {
        continue;
      }

      colEntries.push({ col: c, text });

      if (!seenSheetMasters.has(masterAddr)) {
        seenSheetMasters.add(masterAddr);
        if (firstFiveCells.length < MAX_DIAGNOSTIC_CELLS) {
          firstFiveCells.push(truncateLabel(text, MAX_DIAGNOSTIC_CELL_LEN));
        }
      }
    }

    colEntries.sort((a, b) => a.col - b.col);
    const cellTexts = colEntries.map((entry) => entry.text);
    const rowText = normalizePeriodText(cellTexts.join(' '));
    rows.push({ rowNumber: r, cellTexts, rowText });
  }

  return { rows, firstFiveCells };
}

/**
 * Запускает один проход поиска периода заданным матчером по всем ячейкам (и склеенным строкам) шапки.
 */
function findInTopRows(
  rows: Array<{ rowNumber: number; cellTexts: string[]; rowText: string }>,
  matcher: (text: string) => { dateFrom: string; dateTo: string } | null,
): { dateFrom: string; dateTo: string } | null {
  for (const rowEntry of rows) {
    for (const cellText of rowEntry.cellTexts) {
      const parsed = matcher(cellText);
      if (parsed) {
        return parsed;
      }
    }
    if (rowEntry.rowText) {
      const parsedFromRow = matcher(rowEntry.rowText);
      if (parsedFromRow) {
        return parsedFromRow;
      }
    }
  }
  return null;
}

/**
 * Ищет период отчёта в первых 12 строках листа по строгому приоритету:
 * 1) диапазон дат (цифрами или словами, включая «с … по …»);
 * 2) одна дата (словами или цифрами);
 * 3) крупный период (месяц, квартал, полугодие, N месяцев, год);
 * 4) запасной разбор подписи (caption) к файлу.
 */
function extractReportPeriod(
  worksheet: ExcelJS.Worksheet,
  maxCol: number,
  options: ParseOgfXlsxOptions,
): { dateFrom: string; dateTo: string } {
  const now = options.now ?? new Date();
  const { rows, firstFiveCells } = collectTopWorksheetTexts(
    worksheet,
    maxCol,
    TOP_PERIOD_SCAN_ROWS,
  );

  // Шаг 1: диапазон дат в первых 12 строках
  const rangeRes = findInTopRows(rows, (text) => matchRangePeriod(text, false));
  if (rangeRes) {
    return validatePeriodRange(rangeRes.dateFrom, rangeRes.dateTo, now);
  }

  // Шаг 2: одна дата в первых 12 строках
  const singleRes = findInTopRows(rows, (text) => matchSingleDatePeriod(text, false));
  if (singleRes) {
    return validatePeriodRange(singleRes.dateFrom, singleRes.dateTo, now);
  }

  // Шаг 3: месяц / квартал / полугодие / N месяцев / год в первых 12 строках
  const summaryRes = findInTopRows(rows, (text) => matchSummaryPeriod(text, false));
  if (summaryRes) {
    return validatePeriodRange(summaryRes.dateFrom, summaryRes.dateTo, now);
  }

  // Шаг 4: запасной разбор периода из подписи (caption) к файлу
  if (options.caption) {
    const captionRes = parseOgfPeriodFromText(options.caption, true);
    if (captionRes) {
      return validatePeriodRange(captionRes.dateFrom, captionRes.dateTo, now);
    }
  }

  // Шаг 5: период не найден — возвращаем админу первые 5 непустых ячеек и подсказку про подпись
  const cellsPreview =
    firstFiveCells.length > 0
      ? firstFiveCells.map((text, idx) => `${idx + 1}. «${text}»`).join('\n')
      : '— непустые ячейки в первых 12 строках не найдены';

  throw new OgfImportError(
    `Не нашёл период в файле.\nПервые непустые ячейки в шапке листа:\n${cellsPreview}\nПодсказка: отправьте этот файл с датой «ДД.ММ.ГГГГ» или диапазоном «ДД.ММ.ГГГГ - ДД.ММ.ГГГГ» в подписи к сообщению.`,
  );
}

/**
 * Ищет строку отбора склада вида «Склад Равно "Отделение ОГФ"» в верхней части листа.
 */
function extractWarehouseFromFilter(
  worksheet: ExcelJS.Worksheet,
  headerRowIndex: number,
  maxCol: number,
): string | null {
  const limit = Math.min(headerRowIndex - 1, 15);
  const filterRe = /Склад\s+Равно\s+["«“']?([^"»”'\n]+)["»”']?/iu;

  for (let r = 1; r <= limit; r += 1) {
    const rowText = getRowUniqueText(worksheet.getRow(r), maxCol);
    if (!rowText) {
      continue;
    }
    const match = filterRe.exec(rowText);
    if (match) {
      const extracted = collapseWhitespace(match[1])
        .replace(/^["«“']+|["»”']+$/g, '')
        .trim();
      if (extracted) {
        return extracted;
      }
    }
  }

  return null;
}

/**
 * Определяет строку заголовка таблицы и карту колонок по подписям с запасом на стандартные 0-индексы 1С.
 */
function detectOgfTableStructure(
  worksheet: ExcelJS.Worksheet,
  maxCol: number,
): {
  headerRowIndex: number;
  subHeaderRowIndex: number;
  columns: OgfColumnMap;
} {
  const scanLimit = Math.min(worksheet.rowCount, 30);

  for (let r = 1; r < scanLimit; r += 1) {
    const row = worksheet.getRow(r);
    const nextRow = worksheet.getRow(r + 1);
    const rowText = getRowUniqueText(row, maxCol).toLowerCase();

    const hasMainMarkers =
      rowText.includes('начальный остаток') &&
      rowText.includes('конечный остаток') &&
      (rowText.includes('приход') || rowText.includes('расход'));

    if (!hasMainMarkers) {
      continue;
    }

    const detected: Partial<OgfColumnMap> = {};
    const priceCols: number[] = [];

    for (let c = 1; c <= maxCol; c += 1) {
      const top = extractCellText(row.getCell(c)).toLowerCase().replace(/ё/g, 'е');
      const sub = extractCellText(nextRow.getCell(c)).toLowerCase().replace(/ё/g, 'е');

      if (!detected.name && top.includes('номенклатура')) {
        // Если «Номенклатура» в шапке объединена начиная с колонки A (отступ иерархии) и покрывает колонку B,
        // реальное наименование позиций в строках таблицы находится в колонке B (индекс 2), а не в колонке A.
        const col1Master = row.getCell(1).isMerged && row.getCell(1).master
          ? row.getCell(1).master.address
          : row.getCell(1).address;
        const col2Cell = row.getCell(2);
        const col2Master = col2Cell.isMerged && col2Cell.master ? col2Cell.master.address : col2Cell.address;
        if (c === 1 && col2Cell.isMerged && col1Master === col2Master) {
          detected.name = 2;
        } else {
          detected.name = c;
        }
      } else if (!detected.account && top.includes('счет учета')) {
        detected.account = c;
      } else if (!detected.code && (top === 'код' || (top.includes('код') && !top.includes('штрихкод')))) {
        detected.code = c;
      } else if (!detected.unit && top.includes('ед') && top.includes('изм')) {
        detected.unit = c;
      } else if (!detected.mnn && (top.includes('классификатор') || top === 'мнн')) {
        detected.mnn = c;
      }

      if (top.includes('учетная цена') || sub.includes('учетная цена')) {
        if (!top.includes('начальный') && !top.includes('конечный') && !top.includes('приход') && !top.includes('расход')) {
          priceCols.push(c);
        }
      }

      if (top.includes('начальный остаток')) {
        if (sub.includes('колич')) detected.openingQty = c;
        else if (sub.includes('сумм')) detected.openingSum = c;
      } else if (top.includes('приход')) {
        if (sub.includes('колич')) detected.receiptQty = c;
        else if (sub.includes('сумм')) detected.receiptSum = c;
      } else if (top.includes('расход')) {
        if (sub.includes('колич')) detected.expenseQty = c;
        else if (sub.includes('сумм')) detected.expenseSum = c;
      } else if (top.includes('конечный остаток')) {
        if (sub.includes('колич')) detected.closingQty = c;
        else if (sub.includes('сумм')) detected.closingSum = c;
      }
    }

    if (priceCols.length >= 1) {
      detected.priceOpening = priceCols[0];
    }
    if (priceCols.length >= 2) {
      detected.priceClosing = priceCols[priceCols.length - 1];
    }

    const columns: OgfColumnMap = {
      name: detected.name ?? DEFAULT_OGF_COLUMNS.name,
      account: detected.account ?? DEFAULT_OGF_COLUMNS.account,
      code: detected.code ?? DEFAULT_OGF_COLUMNS.code,
      unit: detected.unit ?? DEFAULT_OGF_COLUMNS.unit,
      mnn: detected.mnn ?? DEFAULT_OGF_COLUMNS.mnn,
      priceOpening: detected.priceOpening ?? DEFAULT_OGF_COLUMNS.priceOpening,
      openingQty: detected.openingQty ?? DEFAULT_OGF_COLUMNS.openingQty,
      openingSum: detected.openingSum ?? DEFAULT_OGF_COLUMNS.openingSum,
      receiptQty: detected.receiptQty ?? DEFAULT_OGF_COLUMNS.receiptQty,
      receiptSum: detected.receiptSum ?? DEFAULT_OGF_COLUMNS.receiptSum,
      expenseQty: detected.expenseQty ?? DEFAULT_OGF_COLUMNS.expenseQty,
      expenseSum: detected.expenseSum ?? DEFAULT_OGF_COLUMNS.expenseSum,
      priceClosing: detected.priceClosing ?? DEFAULT_OGF_COLUMNS.priceClosing,
      closingQty: detected.closingQty ?? DEFAULT_OGF_COLUMNS.closingQty,
      closingSum: detected.closingSum ?? DEFAULT_OGF_COLUMNS.closingSum,
    };

    const nextRowText = getRowUniqueText(nextRow, maxCol).toLowerCase();
    const hasSubHeaderRow =
      nextRowText.includes('количество') || nextRowText.includes('сумма');

    return {
      headerRowIndex: r,
      subHeaderRowIndex: hasSubHeaderRow ? r + 1 : r,
      columns,
    };
  }

  throw new OgfImportError(
    'Не найдена шапка таблицы «Материальная ведомость» с колонками «Начальный остаток», «Итого приход», «Итого расход», «Конечный остаток».',
  );
}

const IGNORED_OOXML_ENTRY_RE =
  /^xl\/(?:drawings|media|charts|embeddings|tables|threadedcomments|richdata|ctrlprops|activex|customxml)\/|^xl\/comments\d*\.xml$|^docprops\//i;

/**
 * Проверяет сигнатуру файла, чтобы отделить бинарный .xls и HTML/XML от реального .xlsx (ZIP).
 */
function assertSupportedXlsxSignature(buffer: Buffer): void {
  if (
    buffer.length >= 4 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  ) {
    throw new OgfImportError(
      'Файл сохранён в старом бинарном формате .xls (Excel 97–2003). Пересохраните его в 1С или Excel в формате .xlsx и загрузите снова.',
    );
  }
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new OgfImportError(
      'Файл не является корректным .xlsx-архивом (возможно, это .xls, XML или HTML-таблица). Сохраните файл в формате .xlsx и загрузите снова.',
    );
  }
}

/**
 * Нормализует имена стандартных частей OOXML, чувствительные к регистру в ExcelJS.
 */
function normalizeOoxmlEntryPath(rawPath: string): string {
  const clean = rawPath.replace(/^\/+/, '');
  if (/^xl\/workbook\.xml$/i.test(clean)) return 'xl/workbook.xml';
  if (/^xl\/_rels\/workbook\.xml\.rels$/i.test(clean)) return 'xl/_rels/workbook.xml.rels';
  if (/^xl\/sharedstrings\.xml$/i.test(clean)) return 'xl/sharedStrings.xml';
  if (/^xl\/styles\.xml$/i.test(clean)) return 'xl/styles.xml';
  const sheetMatch = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(clean);
  if (sheetMatch) return `xl/worksheets/sheet${sheetMatch[1]}.xml`;
  const sheetRelMatch = /^xl\/worksheets\/_rels\/sheet(\d+)\.xml\.rels$/i.exec(clean);
  if (sheetRelMatch) return `xl/worksheets/_rels/sheet${sheetRelMatch[1]}.xml.rels`;
  return clean;
}

/**
 * Удаляет из XML листа ссылки на drawings/VML/комментарии/таблицы/гиперссылки,
 * которые не нужны для импорта остатков, но вызывают падения ExcelJS (например, `anchors`) на файлах 1С.
 */
function sanitizeWorksheetXml(xml: string): string {
  return xml
    .replace(/<(?:[a-zA-Z0-9_-]+:)?drawing\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?drawing>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?legacyDrawing\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?legacyDrawing>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?legacyDrawingHF\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?legacyDrawingHF>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?picture\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?picture>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?tableParts\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?tableParts>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?hyperlinks\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?hyperlinks>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?oleObjects\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?oleObjects>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?controls\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?controls>)/gi, '')
    .replace(/<(?:[a-zA-Z0-9_-]+:)?conditionalFormatting\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?conditionalFormatting>)/gi, '');
}

/**
 * Удаляет из .rels листа связи с удалёнными объектами (drawing, vmlDrawing, comments, table, image и т.п.).
 */
function sanitizeWorksheetRelsXml(xml: string): string {
  return xml.replace(
    /<Relationship\b[^>]*(?:\/>|>[\s\S]*?<\/Relationship>)/gi,
    (tag) => {
      if (
        /(?:drawing|vmlDrawing|comments|threadedComment|table|image|media|hyperlink|oleObject|control|chart|customXml)/i.test(
          tag,
        )
      ) {
        return '';
      }
      return tag;
    },
  );
}

/**
 * Пересобирает .xlsx-архив без графики, примечаний и именованных диапазонов печати,
 * сохраняя ячейки, формулы, объединённые области, sharedStrings и стили.
 */
async function sanitizeXlsxBufferForExcelJs(buffer: Buffer): Promise<Buffer> {
  const sourceZip = await JSZip.loadAsync(buffer);
  const cleanedZip = new JSZip();

  const entries = Object.entries(sourceZip.files);
  for (const [rawPath, entry] of entries) {
    if (entry.dir) {
      continue;
    }

    const normalizedPath = normalizeOoxmlEntryPath(rawPath);
    if (IGNORED_OOXML_ENTRY_RE.test(normalizedPath)) {
      continue;
    }

    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(normalizedPath)) {
      const xml = await entry.async('string');
      cleanedZip.file(normalizedPath, sanitizeWorksheetXml(xml));
      continue;
    }

    if (/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/i.test(normalizedPath)) {
      const xml = await entry.async('string');
      cleanedZip.file(normalizedPath, sanitizeWorksheetRelsXml(xml));
      continue;
    }

    if (normalizedPath === 'xl/workbook.xml') {
      const xml = await entry.async('string');
      const cleanedWorkbookXml = xml.replace(
        /<(?:[a-zA-Z0-9_-]+:)?definedNames\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?definedNames>)/gi,
        '',
      );
      cleanedZip.file(normalizedPath, cleanedWorkbookXml);
      continue;
    }

    if (normalizedPath === 'xl/_rels/workbook.xml.rels') {
      const xml = await entry.async('string');
      const normalizedRelsXml = xml
        .replace(/worksheets\/sheet(\d+)\.xml/gi, 'worksheets/sheet$1.xml')
        .replace(/sharedstrings\.xml/gi, 'sharedStrings.xml')
        .replace(/styles\.xml/gi, 'styles.xml');
      cleanedZip.file(normalizedPath, normalizedRelsXml);
      continue;
    }

    const rawBytes = await entry.async('nodebuffer');
    cleanedZip.file(normalizedPath, rawBytes);
  }

  return cleanedZip.generateAsync({ type: 'nodebuffer' });
}

/**
 * Загружает книгу Excel с безопасным запасным разбором для 1С-.xlsx (рисунки без префикса xdr, регистр путей и др.).
 */
async function loadOgfWorkbook(buffer: Buffer): Promise<ExcelJS.Workbook> {
  assertSupportedXlsxSignature(buffer);

  let primaryError: unknown = null;
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    if (workbook.worksheets.length > 0) {
      return workbook;
    }
  } catch (error) {
    primaryError = error;
  }

  try {
    const sanitizedBuffer = await sanitizeXlsxBufferForExcelJs(buffer);
    const fallbackWorkbook = new ExcelJS.Workbook();
    await fallbackWorkbook.xlsx.load(sanitizedBuffer as unknown as ArrayBuffer);
    return fallbackWorkbook;
  } catch (fallbackError) {
    const effectiveError = fallbackError ?? primaryError;
    const reason =
      effectiveError instanceof Error
        ? effectiveError.message
        : String(effectiveError);
    throw new OgfImportError(
      `Не удалось прочитать Excel-файл (.xlsx): ${reason}`,
    );
  }
}

/**
 * Разбирает и проверяет .xlsx файл «Материальная ведомость» из 1С для склада ОГФ.
 */
export async function parseOgfXlsxFile(
  buffer: Buffer,
  expectedWarehouse: string = 'Отделение ОГФ',
  options: ParseOgfXlsxOptions = {},
): Promise<OgfImportReport> {
  if (!buffer || buffer.length === 0) {
    throw new OgfImportError('Файл пуст.');
  }

  const workbook = await loadOgfWorkbook(buffer);

  const worksheet = workbook.worksheets[0];
  if (!worksheet || worksheet.rowCount === 0) {
    throw new OgfImportError('В файле Excel отсутствует рабочий лист с данными.');
  }

  const maxCol = Math.max(worksheet.columnCount, 20);
  const { dateFrom, dateTo } = extractReportPeriod(worksheet, maxCol, options);
  const { headerRowIndex, subHeaderRowIndex, columns } =
    detectOgfTableStructure(worksheet, maxCol);

  const foundWarehouse = extractWarehouseFromFilter(
    worksheet,
    headerRowIndex,
    maxCol,
  );
  if (!foundWarehouse) {
    throw new OgfImportError(
      `Не найдена строка отбора склада (ожидается «Склад Равно "${expectedWarehouse}"»).`,
    );
  }

  if (
    normalizeWarehouseLabel(foundWarehouse) !==
    normalizeWarehouseLabel(expectedWarehouse)
  ) {
    throw new OgfImportError(
      `Склад в файле («${foundWarehouse}») не совпадает с настроенным складом ОГФ («${expectedWarehouse}»).`,
    );
  }

  const dedupedRows = new Map<string, OgfLedgerRowInput>();
  const normalizedExpectedWarehouse = normalizeWarehouseLabel(foundWarehouse);
  let currentCategory: string | null = null;
  const categoriesFound: string[] = [];
  const categoriesFoundSet = new Set<string>();
  let fileTotals: OgfTotalsSummary | null = null;
  let hasExactColATotal = false;
  let skippedNonItemCount = 0;

  // Проверяем, относится ли подпись (в колонке A, B или Номенклатуре) к служебным/групповым строкам
  const isBlockedRowLabel = (label: string): boolean => {
    if (!label) {
      return false;
    }
    const lower = label.toLowerCase();
    if (lower === 'итого' || /^итого(?:\s|$)/u.test(lower)) {
      return true;
    }
    if (normalizeWarehouseLabel(label) === normalizedExpectedWarehouse) {
      return true;
    }
    if (label.startsWith('_') || /^1311_/u.test(label) || /^\d+_/u.test(label)) {
      return true;
    }
    return false;
  };

  for (let r = subHeaderRowIndex + 1; r <= worksheet.rowCount; r += 1) {
    const row = worksheet.getRow(r);
    // Читаем именно собственные значения колонок без «протекания» объединённых ячеек из A/B
    const colAText = extractOwnColumnText(row, 1);
    const colBText = extractOwnColumnText(row, 2);
    const nameText = extractOwnColumnText(row, columns.name);
    const codeText = extractOwnColumnText(row, columns.code);
    const unitText = extractOwnColumnText(row, columns.unit);
    const mnnRaw = extractOwnColumnText(row, columns.mnn);

    const openingQtyRes = extractCellNumber(row.getCell(columns.openingQty));
    const openingSumRes = extractCellNumber(row.getCell(columns.openingSum));
    const receiptQtyRes = extractCellNumber(row.getCell(columns.receiptQty));
    const receiptSumRes = extractCellNumber(row.getCell(columns.receiptSum));
    const expenseQtyRes = extractCellNumber(row.getCell(columns.expenseQty));
    const expenseSumRes = extractCellNumber(row.getCell(columns.expenseSum));
    const closingQtyRes = extractCellNumber(row.getCell(columns.closingQty));
    const closingSumRes = extractCellNumber(row.getCell(columns.closingSum));

    const hasAnyNumber = [
      openingQtyRes,
      openingSumRes,
      receiptQtyRes,
      receiptSumRes,
      expenseQtyRes,
      expenseSumRes,
      closingQtyRes,
      closingSumRes,
    ].some((res) => !res.ok || !res.empty);

    // Полностью пустые строки-разделители пропускаем без увеличения счётчика нетоварных строк
    if (
      !colAText &&
      !colBText &&
      !nameText &&
      !codeText &&
      !unitText &&
      !mnnRaw &&
      !hasAnyNumber
    ) {
      continue;
    }

    // Проверяем строку «Итого» (приоритетно колонка A): читаем как эталон для сверки, но никогда не сохраняем
    const isColATotalExact = /^итого$/iu.test(colAText);
    const isTotalRow =
      /^итого(?:\s|$)/iu.test(colAText) ||
      (!colAText && /^итого(?:\s|$)/iu.test(colBText)) ||
      (!colAText && !colBText && /^итого(?:\s|$)/iu.test(nameText));

    if (isTotalRow) {
      if (isColATotalExact || !hasExactColATotal) {
        fileTotals = {
          opening_qty: openingQtyRes.ok ? openingQtyRes.value : 0,
          opening_sum: openingSumRes.ok ? openingSumRes.value : 0,
          receipt_qty: receiptQtyRes.ok ? receiptQtyRes.value : 0,
          receipt_sum: receiptSumRes.ok ? receiptSumRes.value : 0,
          expense_qty: expenseQtyRes.ok ? expenseQtyRes.value : 0,
          expense_sum: expenseSumRes.ok ? expenseSumRes.value : 0,
          closing_qty: closingQtyRes.ok ? closingQtyRes.value : 0,
          closing_sum: closingSumRes.ok ? closingSumRes.value : 0,
        };
        if (isColATotalExact) {
          hasExactColATotal = true;
        }
      }
      skippedNonItemCount += 1;
      continue;
    }

    // Позицией считается только строка с непустыми «Код» и «Ед.изм.», названием из колонки номенклатуры,
    // числовым кодом (только цифры, как «00000048975») и без признаков групповой/складской строки
    const isNumericCode = /^\d+$/.test(codeText);
    const hasBlockedLabel =
      isBlockedRowLabel(colAText) ||
      isBlockedRowLabel(colBText) ||
      isBlockedRowLabel(nameText);

    if (codeText && unitText && nameText && isNumericCode && !hasBlockedLabel) {
      if (
        !openingQtyRes.ok ||
        !openingSumRes.ok ||
        !receiptQtyRes.ok ||
        !receiptSumRes.ok ||
        !expenseQtyRes.ok ||
        !expenseSumRes.ok ||
        !closingQtyRes.ok ||
        !closingSumRes.ok
      ) {
        throw new OgfImportError(
          `Некорректное числовое значение в строке ${r} (код ${codeText}).`,
        );
      }

      const priceClosingRes = extractCellNumber(row.getCell(columns.priceClosing));
      const priceOpeningRes = extractCellNumber(row.getCell(columns.priceOpening));

      let price: number | null = null;
      if (priceClosingRes.ok && !priceClosingRes.empty && priceClosingRes.value > 0) {
        price = priceClosingRes.value;
      } else if (priceOpeningRes.ok && !priceOpeningRes.empty && priceOpeningRes.value > 0) {
        price = priceOpeningRes.value;
      }

      const existing = dedupedRows.get(codeText);
      if (existing) {
        existing.opening_qty += openingQtyRes.value;
        existing.opening_sum += openingSumRes.value;
        existing.receipt_qty += receiptQtyRes.value;
        existing.receipt_sum += receiptSumRes.value;
        existing.expense_qty += expenseQtyRes.value;
        existing.expense_sum += expenseSumRes.value;
        existing.closing_qty += closingQtyRes.value;
        existing.closing_sum += closingSumRes.value;
        if (!existing.mnn && mnnRaw) {
          existing.mnn = mnnRaw;
        }
        if (!existing.category && currentCategory) {
          existing.category = currentCategory;
        }
        if (existing.price === null && price !== null) {
          existing.price = price;
        }
      } else {
        dedupedRows.set(codeText, {
          code: codeText,
          name: nameText,
          unit: unitText,
          category: currentCategory,
          mnn: mnnRaw || null,
          price,
          opening_qty: openingQtyRes.value,
          opening_sum: openingSumRes.value,
          receipt_qty: receiptQtyRes.value,
          receipt_sum: receiptSumRes.value,
          expense_qty: expenseQtyRes.value,
          expense_sum: expenseSumRes.value,
          closing_qty: closingQtyRes.value,
          closing_sum: closingSumRes.value,
        });
      }
      continue;
    }

    // Нетоварная строка (группа, склад, категория, строка без кода/ед.изм. и т.п.) — пропускаем
    skippedNonItemCount += 1;

    // Если это заголовок категории вида «1311_Лексредства ГЗ (239/052/102)» (в Номенклатуре, A, B или соседней левой колонке),
    // запоминаем currentCategory. Прочие нетоварные строки (склад, _Склады медсестер, Итого, подгруппы) currentCategory не перетирают.
    if (!codeText && !unitText) {
      const candidateCols: string[] = [nameText, colBText, colAText];
      for (let c = 1; c < columns.code; c += 1) {
        if (c === columns.name || c === 1 || c === 2 || c === columns.account) {
          continue;
        }
        candidateCols.push(extractOwnColumnText(row, c));
      }

      const seenCandidates = new Set<string>();
      for (const candidate of candidateCols) {
        if (!candidate || seenCandidates.has(candidate)) {
          continue;
        }
        seenCandidates.add(candidate);

        const normalizedCandidate = normalizeWarehouseLabel(candidate);
        const isIgnoredForCategory =
          normalizedCandidate === normalizedExpectedWarehouse ||
          /^\d+$/.test(candidate) ||
          /^(?:склад|итого)(?:\s|$)/iu.test(candidate) ||
          candidate.startsWith('_');

        if (isIgnoredForCategory || !/^\d+_\s*\S/u.test(candidate)) {
          continue;
        }

        const parsedCategory = cleanOgfCategory(candidate);
        if (parsedCategory && !/^\d+$/.test(parsedCategory)) {
          currentCategory = parsedCategory;
          if (!categoriesFoundSet.has(parsedCategory)) {
            categoriesFoundSet.add(parsedCategory);
            categoriesFound.push(parsedCategory);
          }
          break;
        }
      }
    }
  }

  const rows = Array.from(dedupedRows.values());
  if (rows.length === 0) {
    throw new OgfImportError(
      'В файле не найдено ни одной позиции (строки с заполненными цифровым «Код» и «Ед.изм.»).',
    );
  }

  // Вычисляем итоги по позициям, счётчики движений и сверку балансовой формулы
  const computedTotals: OgfTotalsSummary = {
    opening_qty: 0,
    opening_sum: 0,
    receipt_qty: 0,
    receipt_sum: 0,
    expense_qty: 0,
    expense_sum: 0,
    closing_qty: 0,
    closing_sum: 0,
  };

  let withExpenseCount = 0;
  let withReceiptCount = 0;
  let fractionalCount = 0;
  let formulaMismatchCount = 0;

  for (const row of rows) {
    computedTotals.opening_qty += row.opening_qty;
    computedTotals.opening_sum += row.opening_sum;
    computedTotals.receipt_qty += row.receipt_qty;
    computedTotals.receipt_sum += row.receipt_sum;
    computedTotals.expense_qty += row.expense_qty;
    computedTotals.expense_sum += row.expense_sum;
    computedTotals.closing_qty += row.closing_qty;
    computedTotals.closing_sum += row.closing_sum;

    if (row.expense_qty > 0) {
      withExpenseCount += 1;
    }
    if (row.receipt_qty > 0) {
      withReceiptCount += 1;
    }

    const hasFractional = [
      row.opening_qty,
      row.receipt_qty,
      row.expense_qty,
      row.closing_qty,
    ].some((qty) => Math.abs(qty - Math.round(qty)) > 1e-6);
    if (hasFractional) {
      fractionalCount += 1;
    }

    const expectedClosing =
      row.opening_qty + row.receipt_qty - row.expense_qty;
    if (Math.abs(expectedClosing - row.closing_qty) > BALANCE_TOLERANCE) {
      formulaMismatchCount += 1;
    }
  }

  // Сверка сумм позиций со строкой «Итого» (допуск 0.5)
  const mismatches: string[] = [];
  if (fileTotals) {
    const checks: Array<[keyof OgfTotalsSummary, string]> = [
      ['opening_qty', 'Нач. кол-во'],
      ['opening_sum', 'Нач. сумма'],
      ['receipt_qty', 'Приход кол-во'],
      ['receipt_sum', 'Приход сумма'],
      ['expense_qty', 'Расход кол-во'],
      ['expense_sum', 'Расход сумма'],
      ['closing_qty', 'Кон. кол-во'],
      ['closing_sum', 'Кон. сумма'],
    ];

    for (const [key, label] of checks) {
      const diff = computedTotals[key] - fileTotals[key];
      const absDiff = Math.abs(diff);
      if (absDiff > TOTALS_TOLERANCE) {
        const sign = diff >= 0 ? '+' : '−';
        mismatches.push(
          `${label} (на ${sign}${absDiff.toFixed(2)})`,
        );
      }
    }
  }

  const totalsCheck: OgfTotalsCheck = {
    totalRowFound: Boolean(fileTotals),
    matched: Boolean(fileTotals) && mismatches.length === 0,
    mismatches,
    computedTotals,
    fileTotals,
  };

  return {
    dateFrom,
    dateTo,
    warehouse: foundWarehouse,
    rows,
    itemsCount: rows.length,
    skippedNonItemCount,
    withExpenseCount,
    withReceiptCount,
    fractionalCount,
    formulaMismatchCount,
    totalsCheck,
    categoriesFound,
  };
}

/**
 * Формирует отчёт для администратора по итогам загрузки «Материальной ведомости» ОГФ.
 */
export function formatOgfUploadReport(
  report: OgfImportReport,
  dbResult: {
    replaced: boolean;
    overlapped_periods?: string;
    uncategorized_count?: number;
  },
): string {
  const periodDays = countPeriodDaysInclusive(report.dateFrom, report.dateTo);
  const periodStr = `${formatIsoDateRu(report.dateFrom)}–${formatIsoDateRu(report.dateTo)} (${periodDays} дн.)`;
  const uncategorizedCount =
    typeof dbResult.uncategorized_count === 'number' &&
    Number.isFinite(dbResult.uncategorized_count)
      ? Math.max(0, Math.trunc(dbResult.uncategorized_count))
      : report.rows.filter((row) => !row.category || !row.category.trim()).length;

  const categoriesList = Array.isArray(report.categoriesFound)
    ? report.categoriesFound
    : Array.from(
        new Set(
          report.rows
            .map((row) => row.category?.trim() ?? '')
            .filter((cat) => cat.length > 0),
        ),
      );
  const shownCategories = categoriesList.slice(0, 10);
  const restCategoriesCount = Math.max(0, categoriesList.length - shownCategories.length);
  const categoriesSummaryLine =
    categoriesList.length === 0
      ? '• Категорий найдено: 0'
      : `• Категорий найдено: ${categoriesList.length} (${shownCategories.join(', ')}${restCategoriesCount > 0 ? `, …и ещё ${restCategoriesCount}` : ''})`;

  let totalsLine: string;
  if (!report.totalsCheck.totalRowFound) {
    totalsLine = '⚠️ строка «Итого» в файле не найдена';
  } else if (report.totalsCheck.matched) {
    totalsLine = '✅ сошлись (допуск 0.5)';
  } else {
    totalsLine = `❌ не сошлись (${report.totalsCheck.mismatches.join('; ')})`;
  }

  const statusHeading = dbResult.replaced
    ? 'Отчёт ОГФ успешно обновлён (заменён за тот же период).'
    : 'Отчёт ОГФ успешно загружен.';

  const lines = [
    statusHeading,
    '',
    `• Период: ${periodStr}`,
    `• Склад: ${report.warehouse}`,
    `• Позиций: ${report.itemsCount}`,
    categoriesSummaryLine,
    `• Позиций без категории: ${uncategorizedCount}`,
    `• Пропущено нетоварных строк: ${report.skippedNonItemCount}`,
    `• С расходом: ${report.withExpenseCount}`,
    `• С приходом: ${report.withReceiptCount}`,
    `• Итоги: ${totalsLine}`,
    `• Расхождения формулы (нач. + прих. − расх. = кон.): ${report.formulaMismatchCount}`,
    `• Позиций с дробными количествами: ${report.fractionalCount}`,
  ];

  if (dbResult.overlapped_periods) {
    lines.push(
      '',
      `⚠️ Загружено с force поверх пересечения с периодами: ${dbResult.overlapped_periods}`,
    );
  }

  return lines.join('\n');
}
