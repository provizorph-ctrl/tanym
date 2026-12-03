import ExcelJS from 'exceljs';
import { formatIsoDateRu } from './ogfImport';
import type {
  OgfConsumptionItem,
  OgfDailyEntry,
  OgfStatsItemMeta,
  OgfTopSortBy,
} from './ogfSearch';

/**
 * Округляет число до нужной точности, чтобы избежать артефактов float в ячейках Excel.
 */
function roundNumber(value: number, decimals: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Вычисляет ширину колонки Excel по длине заголовка и всех значений строк.
 */
function applyAutoColumnWidths(
  worksheet: ExcelJS.Worksheet,
  rows: Array<Array<string | number | null>>,
  headers: string[],
  maxWidth = 55,
): void {
  const widths = headers.map((h) => h.length);

  for (const row of rows) {
    row.forEach((cellVal, colIdx) => {
      const text =
        cellVal === null || cellVal === undefined ? '' : String(cellVal);
      if (text.length > widths[colIdx]) {
        widths[colIdx] = text.length;
      }
    });
  }

  widths.forEach((len, idx) => {
    worksheet.getColumn(idx + 1).width = Math.max(10, Math.min(maxWidth, len + 4));
  });
}

/**
 * Формирует безопасное имя Excel-файла с кодом позиции или периодом.
 */
export function buildOgfExcelFilename(prefix: string): string {
  const clean = prefix.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return `${clean || 'ogf_export'}.xlsx`;
}

/**
 * Генерирует Excel-файл по одной позиции ОГФ с листом «Расход по дням» за все загруженные отчёты.
 * Колонки сумм добавляются исключительно для администраторов.
 */
export async function buildOgfItemExcelBuffer(params: {
  meta: OgfStatsItemMeta;
  dailyRows: OgfDailyEntry[];
  isAdmin: boolean;
}): Promise<{ buffer: Buffer; filename: string }> {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Расход по дням', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const headers = [
    'Дата или период',
    'Дней',
    'Расход',
    'В день',
    'Приход',
    'Остаток на конец',
  ];
  if (params.isAdmin) {
    headers.push('Сумма расхода', 'Сумма прихода', 'Сумма остатка');
  }

  const headerRow = worksheet.addRow(headers);
  headerRow.font = { bold: true };

  const orderedRows = [...params.dailyRows].sort((a, b) => {
    if (a.date_from !== b.date_from) {
      return a.date_from.localeCompare(b.date_from);
    }
    return a.date_to.localeCompare(b.date_to);
  });

  const rawTable: Array<Array<string | number | null>> = [];

  for (const item of orderedRows) {
    const periodLabel = item.is_single_day
      ? formatIsoDateRu(item.date_from)
      : `${formatIsoDateRu(item.date_from)}–${formatIsoDateRu(item.date_to)}`;

    const rowValues: Array<string | number | null> = [
      periodLabel,
      Math.max(1, Math.trunc(item.period_days || 1)),
      roundNumber(item.expense_qty, 3),
      roundNumber(item.avg_daily, 3),
      roundNumber(item.receipt_qty, 3),
      roundNumber(item.closing_qty, 3),
    ];

    if (params.isAdmin) {
      rowValues.push(
        roundNumber(item.expense_sum, 2),
        roundNumber(item.receipt_sum, 2),
        roundNumber(item.closing_sum, 2),
      );
    }

    worksheet.addRow(rowValues);
    rawTable.push(rowValues);
  }

  applyAutoColumnWidths(worksheet, rawTable, headers);

  const rawBuffer = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(rawBuffer),
    filename: buildOgfExcelFilename(`ogf_${params.meta.code}_daily`),
  };
}

/**
 * Генерирует Excel-файл по всем позициям за период с листом «Итоги», отсортированным по расходу.
 * Колонки сумм добавляются исключительно для администраторов.
 */
export async function buildOgfPeriodExcelBuffer(params: {
  items: OgfConsumptionItem[];
  days: number;
  sortBy: OgfTopSortBy;
  isAdmin: boolean;
}): Promise<{ buffer: Buffer; filename: string }> {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Итоги', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const headers = [
    'Код',
    'Название',
    'МНН',
    'Категория',
    'Единица',
    'Расход',
    'В день',
    'Остаток',
    'Запас в днях',
  ];
  if (params.isAdmin) {
    headers.push('Сумма расхода', 'Сумма остатка');
  }

  const headerRow = worksheet.addRow(headers);
  headerRow.font = { bold: true };

  const effectiveSort: OgfTopSortBy =
    params.isAdmin && params.sortBy === 's' ? 's' : 'q';

  const sorted = [...params.items].sort((a, b) => {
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

  const rawTable: Array<Array<string | number | null>> = [];

  for (const item of sorted) {
    const rowValues: Array<string | number | null> = [
      item.code,
      item.name,
      item.mnn ?? '',
      item.category ?? '',
      item.unit,
      roundNumber(item.expense_qty, 3),
      roundNumber(item.avg_daily, 3),
      roundNumber(item.closing_qty, 3),
      item.supply_days !== null ? roundNumber(item.supply_days, 1) : null,
    ];

    if (params.isAdmin) {
      rowValues.push(
        roundNumber(item.expense_sum, 2),
        roundNumber(item.closing_sum, 2),
      );
    }

    worksheet.addRow(rowValues);
    rawTable.push(rowValues);
  }

  applyAutoColumnWidths(worksheet, rawTable, headers);

  const periodTag = params.days > 0 ? `${params.days}d` : 'all';
  const rawBuffer = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(rawBuffer),
    filename: buildOgfExcelFilename(`ogf_top_${periodTag}`),
  };
}
