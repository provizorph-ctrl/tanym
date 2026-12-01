import { parse as parseCsvSync } from 'csv-parse/sync';

/**
 * Очищенная строка остатков для сохранения в таблице stock.
 */
export interface StockRowInput {
  code: string | null;
  nomenclature: string;
  series: string | null;
  expiry_date: string | null;
  quantity: number;
  amount: number;
}

/**
 * Описание пропущенной некорректной строки (для отчёта администратору).
 */
export interface ImportRowError {
  line: number;
  reason: string;
}

/**
 * Результат разбора и очистки файла остатков (CSV или JSON).
 */
export interface StockImportReport {
  rows: StockRowInput[];
  totalSourceRows: number;
  loadedRows: number;
  mergedDuplicates: number;
  missingExpiryColumn: boolean;
  withoutExpiryCount: number;
  skippedCount: number;
  skippedExamples: ImportRowError[];
  zeroOrNegativeItems: StockRowInput[];
  detectedEncoding: string;
  detectedDelimiter?: string;
}

/**
 * Ошибка валидации структуры файла остатков (показывается администратору с причиной отказа).
 */
export class StockImportError extends Error {
  public readonly foundHeaders?: string[];

  constructor(message: string, foundHeaders?: string[]) {
    super(message);
    this.name = 'StockImportError';
    this.foundHeaders = foundHeaders;
  }
}

type CanonicalField =
  | 'code'
  | 'nomenclature'
  | 'series'
  | 'expiry_date'
  | 'quantity'
  | 'amount';

const FIELD_ALIASES: Readonly<Record<string, CanonicalField>> = {
  код: 'code',
  code: 'code',
  номенклатура: 'nomenclature',
  nomenclature: 'nomenclature',
  серияиданные: 'series',
  серия: 'series',
  series: 'series',
  срокгодности: 'expiry_date',
  expirydate: 'expiry_date',
  expiry: 'expiry_date',
  остаток: 'quantity',
  количество: 'quantity',
  quantity: 'quantity',
  qty: 'quantity',
  сумма: 'amount',
  amount: 'amount',
  sum: 'amount',
};

const MAX_ERROR_EXAMPLES = 5;

/**
 * Нормализует имя заголовка/ключа: убирает пробелы, подчёркивания, дефисы и приводит к нижнему регистру.
 */
export function normalizeHeaderKey(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Схлопывает любые пробельные символы (включая табуляцию и переносы) в один пробел и обрезает края.
 */
export function collapseWhitespace(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Определяет кодировку буфера (BOM UTF-8, UTF-16 LE/BE, UTF-8, иначе windows-1251) и декодирует текст.
 */
export function decodeStockBuffer(buffer: Buffer): {
  text: string;
  encoding: string;
} {
  if (buffer.length === 0) {
    return { text: '', encoding: 'utf-8' };
  }

  // 1. UTF-8 BOM (EF BB BF)
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    const text = new TextDecoder('utf-8', { fatal: false })
      .decode(buffer.subarray(3))
      .replace(/^\uFEFF/, '');
    return { text, encoding: 'utf-8-bom' };
  }

  // 2. UTF-16 LE BOM (FF FE)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    const text = new TextDecoder('utf-16le')
      .decode(buffer.subarray(2))
      .replace(/^\uFEFF/, '');
    return { text, encoding: 'utf-16le' };
  }

  // 3. UTF-16 BE BOM (FE FF)
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const text = new TextDecoder('utf-16be')
      .decode(buffer.subarray(2))
      .replace(/^\uFEFF/, '');
    return { text, encoding: 'utf-16be' };
  }

  // 4. Эвристика UTF-16 без BOM (наличие нулевых байтов в регулярных позициях)
  if (buffer.length >= 4 && buffer.length % 2 === 0) {
    const sampleLen = Math.min(buffer.length, 200);
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < sampleLen; i += 2) {
      if (buffer[i] === 0) evenZeros += 1;
      if (buffer[i + 1] === 0) oddZeros += 1;
    }
    const pairs = sampleLen / 2;
    if (oddZeros > pairs * 0.3 && evenZeros < pairs * 0.1) {
      const text = new TextDecoder('utf-16le').decode(buffer).replace(/^\uFEFF/, '');
      return { text, encoding: 'utf-16le' };
    }
    if (evenZeros > pairs * 0.3 && oddZeros < pairs * 0.1) {
      const text = new TextDecoder('utf-16be').decode(buffer).replace(/^\uFEFF/, '');
      return { text, encoding: 'utf-16be' };
    }
  }

  // 5. Проверяем строгий UTF-8 без недопустимых последовательностей и символа замены \uFFFD
  try {
    const utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (!utf8Text.includes('\uFFFD')) {
      return { text: utf8Text.replace(/^\uFEFF/, ''), encoding: 'utf-8' };
    }
  } catch {
    // Недопустимые байты для UTF-8 — переходим на windows-1251
  }

  // 6. Резервная кодировка windows-1251 (типичная выгрузка 1С)
  const win1251Text = new TextDecoder('windows-1251')
    .decode(buffer)
    .replace(/^\uFEFF/, '');
  return { text: win1251Text, encoding: 'windows-1251' };
}

/**
 * Автоматически определяет разделитель CSV (',', ';' или '\t') по первой непустой строке вне кавычек.
 */
export function detectCsvDelimiter(text: string): ',' | ';' | '\t' {
  const lines = text.split(/\r?\n/);
  const sample = lines.find((line) => line.trim().length > 0) ?? '';

  let inQuotes = false;
  let commaCount = 0;
  let semicolonCount = 0;
  let tabCount = 0;

  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i];
    if (ch === '"') {
      if (inQuotes && sample[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes) {
      continue;
    }
    if (ch === ',') commaCount += 1;
    else if (ch === ';') semicolonCount += 1;
    else if (ch === '\t') tabCount += 1;
  }

  if (semicolonCount >= tabCount && semicolonCount > commaCount) {
    return ';';
  }
  if (tabCount > commaCount && tabCount > semicolonCount) {
    return '\t';
  }
  return ',';
}

/**
 * Разбирает число из 1С/JSON: убирает обычные и неразрывные пробелы, заменяет запятую на точку.
 */
export function parseLocalizedNumber(
  raw: unknown,
): { ok: true; value: number } | { ok: false } {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false };
  }
  if (raw === null || raw === undefined) {
    return { ok: false };
  }

  const cleaned = String(raw)
    .replace(/[\s\u00A0\u202F]+/g, '')
    .replace(/,/g, '.');

  if (!cleaned || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) {
    return { ok: false };
  }

  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false };
}

/**
 * Проверяет существование календарной даты и возвращает ISO-строку YYYY-MM-DD
 * (или null, если год < 1900).
 */
function formatValidatedDate(
  year: number,
  month: number,
  day: number,
): string | null {
  if (year < 1900) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return '__INVALID__';
  }

  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return '__INVALID__';
  }

  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Разбирает дату срока годности в форматах YYYY-MM-DD, YYYY-MM-DDTHH:mm:ss, DD.MM.YYYY и DD.MM.YY.
 * Значение 0001-01-01 или год < 1900 преобразуется в null.
 */
export function parseExpiryDate(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }

  const text = collapseWhitespace(raw);
  if (!text || text === '-' || text === '—') {
    return { ok: true, value: null };
  }

  if (text.startsWith('0001-01-01')) {
    return { ok: true, value: null };
  }

  // YYYY-MM-DD или YYYY-MM-DDTHH:mm:ss(.sssZ) / YYYY-MM-DD HH:mm:ss
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(text);
  if (isoMatch) {
    const formatted = formatValidatedDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
    );
    if (formatted === '__INVALID__') {
      return { ok: false };
    }
    return { ok: true, value: formatted };
  }

  // DD.MM.YYYY или DD.MM.YY (допускаем время после пробела)
  const ruMatch = /^(\d{2})\.(\d{2})\.(\d{2}|\d{4})(?:\s+.*)?$/.exec(text);
  if (ruMatch) {
    const day = Number(ruMatch[1]);
    const month = Number(ruMatch[2]);
    let year = Number(ruMatch[3]);
    if (ruMatch[3].length === 2) {
      year = year >= 70 ? 1900 + year : 2000 + year;
    }
    const formatted = formatValidatedDate(year, month, day);
    if (formatted === '__INVALID__') {
      return { ok: false };
    }
    return { ok: true, value: formatted };
  }

  return { ok: false };
}

function roundMoneyOrQty(num: number): number {
  return Math.round(num * 1_000_000) / 1_000_000;
}

interface RawMappedRecord {
  line: number;
  code: unknown;
  nomenclature: unknown;
  series: unknown;
  expiry_date: unknown;
  quantity: unknown;
  amount: unknown;
  hasAmountValue: boolean;
}

/**
 * Общий конвейер очистки, валидации, дедупликации и фильтрации остатков <= 0.
 */
function processNormalizedRecords(
  records: RawMappedRecord[],
  meta: {
    missingExpiryColumn: boolean;
    detectedEncoding: string;
    detectedDelimiter?: string;
  },
): StockImportReport {
  const skippedExamples: ImportRowError[] = [];
  let skippedCount = 0;

  const pushError = (line: number, reason: string) => {
    skippedCount += 1;
    if (skippedExamples.length < MAX_ERROR_EXAMPLES) {
      skippedExamples.push({ line, reason });
    }
  };

  const mergedMap = new Map<string, StockRowInput>();
  let mergedDuplicates = 0;

  for (const rec of records) {
    const nomenclature = collapseWhitespace(rec.nomenclature);
    if (!nomenclature) {
      pushError(rec.line, 'отсутствует номенклатура');
      continue;
    }

    const qtyParsed = parseLocalizedNumber(rec.quantity);
    if (!qtyParsed.ok) {
      pushError(rec.line, 'остаток (quantity) не читается как число');
      continue;
    }

    let amountValue = 0;
    if (rec.hasAmountValue) {
      const rawAmountText = collapseWhitespace(rec.amount);
      if (rawAmountText !== '') {
        const amtParsed = parseLocalizedNumber(rec.amount);
        if (!amtParsed.ok) {
          pushError(rec.line, 'сумма (amount) не читается как число');
          continue;
        }
        amountValue = amtParsed.value;
      }
    }

    const expiryParsed = parseExpiryDate(rec.expiry_date);
    if (!expiryParsed.ok) {
      pushError(rec.line, 'некорректный формат срока годности');
      continue;
    }

    const codeRaw = collapseWhitespace(rec.code);
    const seriesRaw = collapseWhitespace(rec.series);

    const cleanedRow: StockRowInput = {
      code: codeRaw || null,
      nomenclature,
      series: seriesRaw || null,
      expiry_date: expiryParsed.value,
      quantity: roundMoneyOrQty(qtyParsed.value),
      amount: roundMoneyOrQty(amountValue),
    };

    const dedupeKey = `${cleanedRow.code ?? ''}\u0000${cleanedRow.series ?? ''}\u0000${cleanedRow.expiry_date ?? ''}`;
    const existing = mergedMap.get(dedupeKey);
    if (existing) {
      existing.quantity = roundMoneyOrQty(existing.quantity + cleanedRow.quantity);
      existing.amount = roundMoneyOrQty(existing.amount + cleanedRow.amount);
      mergedDuplicates += 1;
    } else {
      mergedMap.set(dedupeKey, cleanedRow);
    }
  }

  const rows: StockRowInput[] = [];
  const zeroOrNegativeItems: StockRowInput[] = [];
  let withoutExpiryCount = 0;

  for (const item of mergedMap.values()) {
    if (item.quantity <= 0) {
      zeroOrNegativeItems.push(item);
      continue;
    }
    if (!item.expiry_date) {
      withoutExpiryCount += 1;
    }
    rows.push(item);
  }

  return {
    rows,
    totalSourceRows: records.length,
    loadedRows: rows.length,
    mergedDuplicates,
    missingExpiryColumn: meta.missingExpiryColumn,
    withoutExpiryCount,
    skippedCount,
    skippedExamples,
    zeroOrNegativeItems,
    detectedEncoding: meta.detectedEncoding,
    detectedDelimiter: meta.detectedDelimiter,
  };
}

/**
 * Разбирает CSV-текст остатков с учётом синонимов заголовков и возвращает отчёт очистки.
 */
export function parseStockCsvText(
  text: string,
  detectedEncoding = 'utf-8',
): StockImportReport {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new StockImportError('Файл CSV пуст и не содержит заголовков.');
  }

  const delimiter = detectCsvDelimiter(text);

  let parsedRecords: Array<{ info: { lines: number }; record: string[] }>;
  try {
    parsedRecords = parseCsvSync(text, {
      delimiter,
      quote: '"',
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      info: true,
    }) as unknown as Array<{ info: { lines: number }; record: string[] }>;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new StockImportError(`Не удалось разобрать CSV: ${reason}`);
  }

  if (parsedRecords.length === 0) {
    throw new StockImportError('Файл CSV не содержит данных.');
  }

  const headerRow = parsedRecords[0].record;
  const foundHeaders = headerRow.map((h) => collapseWhitespace(h)).filter(Boolean);

  const columnIndex: Partial<Record<CanonicalField, number>> = {};
  for (let i = 0; i < headerRow.length; i += 1) {
    const norm = normalizeHeaderKey(headerRow[i] ?? '');
    const canonical = FIELD_ALIASES[norm];
    if (canonical && columnIndex[canonical] === undefined) {
      columnIndex[canonical] = i;
    }
  }

  const missingRequired: string[] = [];
  if (columnIndex.nomenclature === undefined) {
    missingRequired.push('Номенклатура (nomenclature)');
  }
  if (columnIndex.quantity === undefined) {
    missingRequired.push('Остаток (quantity)');
  }

  if (missingRequired.length > 0) {
    const foundText =
      foundHeaders.length > 0 ? foundHeaders.join(', ') : 'не обнаружены';
    throw new StockImportError(
      `Отсутствуют обязательные колонки: ${missingRequired.join(', ')}.\nНайденные заголовки: ${foundText}`,
      foundHeaders,
    );
  }

  const missingExpiryColumn = columnIndex.expiry_date === undefined;
  const hasAmountColumn = columnIndex.amount !== undefined;

  const rawRecords: RawMappedRecord[] = parsedRecords
    .slice(1)
    .map((entry, idx) => {
      const row = entry.record;
      const lineNumber = entry.info?.lines ?? idx + 2;
      return {
        line: lineNumber,
        code: columnIndex.code !== undefined ? row[columnIndex.code] : undefined,
        nomenclature: row[columnIndex.nomenclature!],
        series:
          columnIndex.series !== undefined ? row[columnIndex.series] : undefined,
        expiry_date:
          columnIndex.expiry_date !== undefined
            ? row[columnIndex.expiry_date]
            : undefined,
        quantity: row[columnIndex.quantity!],
        amount: hasAmountColumn ? row[columnIndex.amount!] : undefined,
        hasAmountValue: hasAmountColumn,
      };
    });

  return processNormalizedRecords(rawRecords, {
    missingExpiryColumn,
    detectedEncoding,
    detectedDelimiter: delimiter,
  });
}

/**
 * Разбирает JSON-массив объектов остатков и прогоняет его через ту же очистку, что и CSV.
 */
export function parseStockJsonText(
  text: string,
  detectedEncoding = 'utf-8',
): StockImportReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new StockImportError(`Некорректный JSON-файл: ${reason}`);
  }

  if (!Array.isArray(parsed)) {
    throw new StockImportError(
      'JSON-файл должен содержать массив объектов ([{ ... }, ...]).',
    );
  }

  if (parsed.length === 0) {
    throw new StockImportError('JSON-файл пуст (массив содержит 0 записей).');
  }

  const foundHeaderSet = new Set<string>();
  const rawRecords: RawMappedRecord[] = [];
  let hasNomenclatureKey = false;
  let hasQuantityKey = false;
  let hasExpiryKey = false;

  for (let idx = 0; idx < parsed.length; idx += 1) {
    const item = parsed[idx];
    const line = idx + 1;

    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      rawRecords.push({
        line,
        code: undefined,
        nomenclature: undefined,
        series: undefined,
        expiry_date: undefined,
        quantity: undefined,
        amount: undefined,
        hasAmountValue: false,
      });
      continue;
    }

    const mapped: Partial<Record<CanonicalField, unknown>> = {};
    for (const [rawKey, rawVal] of Object.entries(
      item as Record<string, unknown>,
    )) {
      foundHeaderSet.add(rawKey);
      const canonical = FIELD_ALIASES[normalizeHeaderKey(rawKey)];
      if (canonical && mapped[canonical] === undefined) {
        mapped[canonical] = rawVal;
      }
    }

    if (mapped.nomenclature !== undefined) hasNomenclatureKey = true;
    if (mapped.quantity !== undefined) hasQuantityKey = true;
    if (mapped.expiry_date !== undefined) hasExpiryKey = true;

    rawRecords.push({
      line,
      code: mapped.code,
      nomenclature: mapped.nomenclature,
      series: mapped.series,
      expiry_date: mapped.expiry_date,
      quantity: mapped.quantity,
      amount: mapped.amount,
      hasAmountValue: mapped.amount !== undefined && mapped.amount !== null,
    });
  }

  const missingRequired: string[] = [];
  if (!hasNomenclatureKey) missingRequired.push('Номенклатура (nomenclature)');
  if (!hasQuantityKey) missingRequired.push('Остаток (quantity)');

  if (missingRequired.length > 0) {
    const foundHeaders = Array.from(foundHeaderSet);
    const foundText =
      foundHeaders.length > 0 ? foundHeaders.join(', ') : 'не обнаружены';
    throw new StockImportError(
      `В объектах JSON отсутствуют обязательные поля: ${missingRequired.join(', ')}.\nНайденные поля: ${foundText}`,
      foundHeaders,
    );
  }

  return processNormalizedRecords(rawRecords, {
    missingExpiryColumn: !hasExpiryKey,
    detectedEncoding,
  });
}

/**
 * Определяет тип файла (.csv или .json), декодирует кодировку и возвращает очищенный отчёт остатков.
 */
export function parseStockFile(
  buffer: Buffer,
  fileName?: string,
  mimeType?: string,
): StockImportReport {
  const { text, encoding } = decodeStockBuffer(buffer);
  const lowerName = (fileName ?? '').trim().toLowerCase();
  const lowerMime = (mimeType ?? '').trim().toLowerCase();

  const isJsonByExt = lowerName.endsWith('.json');
  const isCsvByExt = lowerName.endsWith('.csv');

  if (isJsonByExt) {
    return parseStockJsonText(text, encoding);
  }

  if (isCsvByExt) {
    return parseStockCsvText(text, encoding);
  }

  if (lowerMime.includes('json') || text.trimStart().startsWith('[')) {
    return parseStockJsonText(text, encoding);
  }

  return parseStockCsvText(text, encoding);
}

/**
 * Обрезает строку до maxLen символов с многоточием.
 */
function truncateName(value: string, maxLen = 40): string {
  if (value.length <= maxLen) {
    return value;
  }
  return `${value.slice(0, maxLen - 1)}…`;
}

/**
 * Форматирует подробный отчёт администратору после успешной загрузки файла остатков.
 */
export function formatStockUploadReport(
  report: StockImportReport,
  dbInfo: { previousCount: number; newCount: number; lastSync: string },
): string {
  const lines: string[] = [
    'Остатки успешно обновлены.',
    '',
    `• Строк в файле: ${report.totalSourceRows}`,
    `• Загружено в базу: ${dbInfo.newCount} (было: ${dbInfo.previousCount})`,
    `• Объединено дублей: ${report.mergedDuplicates}`,
    `• Позиций без срока годности: ${report.withoutExpiryCount}`,
    `• Пропущено некорректных строк: ${report.skippedCount}`,
    `• Время обновления (Алматы): ${dbInfo.lastSync}`,
  ];

  if (report.missingExpiryColumn) {
    lines.push(
      '',
      '⚠️ Внимание: в файле отсутствует колонка срока годности, данные загружены без сроков годности.',
    );
  }

  if (report.skippedExamples.length > 0) {
    lines.push('', 'Примеры некорректных строк:');
    for (const err of report.skippedExamples) {
      lines.push(`— строка ${err.line}: ${err.reason}`);
    }
  }

  if (report.zeroOrNegativeItems.length > 0) {
    const shown = report.zeroOrNegativeItems.slice(0, 20);
    lines.push(
      '',
      `Позиции с остатком <= 0 (не загружены, проверить в 1С — всего ${report.zeroOrNegativeItems.length}):`,
    );
    for (const item of shown) {
      lines.push(`• ${truncateName(item.nomenclature, 40)} (${item.quantity}) — проверить в 1С`);
    }
    if (report.zeroOrNegativeItems.length > 20) {
      lines.push(`… и ещё ${report.zeroOrNegativeItems.length - 20}`);
    }
  }

  const fullText = lines.join('\n');
  if (fullText.length <= 4000) {
    return fullText;
  }
  return `${fullText.slice(0, 3980)}\n…(отчёт сокращён из-за лимита Telegram)`;
}
