import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { collapseWhitespace, parseLocalizedNumber } from './stockImport';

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
  withExpenseCount: number;
  withReceiptCount: number;
  fractionalCount: number;
  formulaMismatchCount: number;
  totalsCheck: OgfTotalsCheck;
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

/**
 * Извлекает текстовое представление ячейки ExcelJS (поддерживает richText, формулы и даты).
 */
function extractCellText(cell: ExcelJS.Cell | undefined): string {
  if (!cell) {
    return '';
  }
  const value = cell.value;
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return collapseWhitespace(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return collapseWhitespace(String(value));
  }
  if (value instanceof Date) {
    return collapseWhitespace(
      `${String(value.getUTCDate()).padStart(2, '0')}.${String(
        value.getUTCMonth() + 1,
      ).padStart(2, '0')}.${value.getUTCFullYear()}`,
    );
  }
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return collapseWhitespace(
        value.richText.map((part) => part.text ?? '').join(''),
      );
    }
    if ('result' in value) {
      const res = value.result;
      if (res === null || res === undefined) {
        return '';
      }
      if (typeof res === 'object' && 'error' in res) {
        return '';
      }
      return collapseWhitespace(String(res));
    }
    if ('text' in value && typeof value.text === 'string') {
      return collapseWhitespace(value.text);
    }
  }
  return '';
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
  const withoutParens = withoutPrefix.replace(/\s*\([^)]*\)/g, '');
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

/**
 * Ищет период отчёта (приоритетно в A2, затем в верхних строках листа).
 */
function extractReportPeriod(
  worksheet: ExcelJS.Worksheet,
  maxCol: number,
): { dateFrom: string; dateTo: string } {
  const candidates: string[] = [];
  const a2Text = extractCellText(worksheet.getCell('A2'));
  if (a2Text) {
    candidates.push(a2Text);
  }

  const topLimit = Math.min(worksheet.rowCount, 12);
  for (let r = 1; r <= topLimit; r += 1) {
    const rowText = getRowUniqueText(worksheet.getRow(r), maxCol);
    if (rowText) {
      candidates.push(rowText);
    }
  }

  const periodWithTitleRe =
    /Материальная\s+ведомость.*?\b(\d{1,2}\.\d{1,2}\.\d{2,4})\s*[-–—]\s*(\d{1,2}\.\d{1,2}\.\d{2,4})/iu;
  const fallbackPeriodRe =
    /\b(\d{1,2}\.\d{1,2}\.\d{2,4})\s*[-–—]\s*(\d{1,2}\.\d{1,2}\.\d{2,4})\b/u;

  for (const text of candidates) {
    const match = periodWithTitleRe.exec(text) ?? (text.includes('Материальная ведомость') ? fallbackPeriodRe.exec(text) : null);
    if (match) {
      const dateFrom = parseRuDateToIso(match[1]);
      const dateTo = parseRuDateToIso(match[2]);
      if (!dateFrom || !dateTo) {
        throw new OgfImportError(
          `Некорректная дата периода в заголовке «${text}».`,
        );
      }
      if (dateFrom > dateTo) {
        throw new OgfImportError(
          `Дата начала периода (${match[1]}) больше даты окончания (${match[2]}).`,
        );
      }
      return { dateFrom, dateTo };
    }
  }

  throw new OgfImportError(
    'Не найден период отчёта в файле (ожидается строка вида «Материальная ведомость за ДД.ММ.ГГГГ - ДД.ММ.ГГГГ» в ячейке A2).',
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
        detected.name = c;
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
  const { dateFrom, dateTo } = extractReportPeriod(worksheet, maxCol);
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
  let fileTotals: OgfTotalsSummary | null = null;

  for (let r = subHeaderRowIndex + 1; r <= worksheet.rowCount; r += 1) {
    const row = worksheet.getRow(r);
    const nameText = extractCellText(row.getCell(columns.name));
    const codeText = extractCellText(row.getCell(columns.code));
    const unitText = extractCellText(row.getCell(columns.unit));
    const col1Text = extractCellText(row.getCell(1));

    const openingQtyRes = extractCellNumber(row.getCell(columns.openingQty));
    const openingSumRes = extractCellNumber(row.getCell(columns.openingSum));
    const receiptQtyRes = extractCellNumber(row.getCell(columns.receiptQty));
    const receiptSumRes = extractCellNumber(row.getCell(columns.receiptSum));
    const expenseQtyRes = extractCellNumber(row.getCell(columns.expenseQty));
    const expenseSumRes = extractCellNumber(row.getCell(columns.expenseSum));
    const closingQtyRes = extractCellNumber(row.getCell(columns.closingQty));
    const closingSumRes = extractCellNumber(row.getCell(columns.closingSum));

    // Проверяем строку «Итого» (обычно в первой или второй колонке, без кода и ед.изм.)
    const labelForTotal = (col1Text || nameText).toLowerCase();
    if (/^итого(?:\s|$)/u.test(labelForTotal) && !codeText && !unitText) {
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
      continue;
    }

    // Строка позиции: обязательно заполнены «Код» и «Ед.изм.» (и название)
    if (codeText && unitText && nameText) {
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

      const mnnRaw = extractCellText(row.getCell(columns.mnn));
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

    // Не позиция: проверяем, не строка ли это категории (вида «1311_Лексредства ГЗ (239/052/102)»)
    if (!codeText && !unitText && nameText) {
      const normalizedName = normalizeWarehouseLabel(nameText);
      if (
        normalizedName === normalizedExpectedWarehouse ||
        /^\d+$/.test(nameText) ||
        /^склад(?:\s|$)/iu.test(nameText)
      ) {
        continue;
      }

      const parsedCategory = cleanOgfCategory(nameText);
      if (parsedCategory) {
        currentCategory = parsedCategory;
      }
    }
  }

  const rows = Array.from(dedupedRows.values());
  if (rows.length === 0) {
    throw new OgfImportError(
      'В файле не найдено ни одной позиции (строки с заполненными «Код» и «Ед.изм.»).',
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
      const diff = Math.abs(computedTotals[key] - fileTotals[key]);
      if (diff > TOTALS_TOLERANCE) {
        mismatches.push(
          `${label} (разница ${diff.toFixed(2)})`,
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
    withExpenseCount,
    withReceiptCount,
    fractionalCount,
    formulaMismatchCount,
    totalsCheck,
  };
}

/**
 * Формирует отчёт для администратора по итогам загрузки «Материальной ведомости» ОГФ.
 */
export function formatOgfUploadReport(
  report: OgfImportReport,
  dbResult: { replaced: boolean; overlapped_periods?: string },
): string {
  const periodStr =
    report.dateFrom === report.dateTo
      ? formatIsoDateRu(report.dateFrom)
      : `${formatIsoDateRu(report.dateFrom)} – ${formatIsoDateRu(report.dateTo)}`;

  let totalsLine: string;
  if (!report.totalsCheck.totalRowFound) {
    totalsLine = '⚠️ строка «Итого» в файле не найдена';
  } else if (report.totalsCheck.matched) {
    totalsLine = '✅ сошлись (допуск 0.5)';
  } else {
    totalsLine = `❌ не сошлись (${report.totalsCheck.mismatches.slice(0, 3).join(', ')})`;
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
