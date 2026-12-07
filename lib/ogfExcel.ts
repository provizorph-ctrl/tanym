import ExcelJS from 'exceljs';
import type { OgfAnalysisMeta, OgfAnomalyRow, OgfAnomalyType } from './ogfAnomalies';
import type { OgfPeriodAnalytics } from './ogfFinance';
import { countPeriodDaysInclusive, formatIsoDateRu } from './ogfImport';
import type {
  OgfConsumptionItem,
  OgfDailyEntry,
  OgfStatsItemMeta,
  OgfTopSortBy,
} from './ogfSearch';

/**
 * Краткие сведения об отчёте ОГФ для листа «Примечания».
 */
export interface OgfExcelReportMeta {
  id: number;
  date_from: string;
  date_to: string;
  warehouse: string;
  uploaded_at: string;
  items_count: number;
}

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

const MONEY_NUM_FMT = '#,##0.00';
const QTY_NUM_FMT = '#,##0.###';
const PCT_NUM_FMT = '0.0%';
const INT_NUM_FMT = '#,##0';
const RATIO_NUM_FMT = '0.00';

const ANOMALY_TYPE_TITLES_RU: Record<OgfAnomalyType, string> = {
  real_growth: 'Расход вырос',
  new_or_revived: 'Начали часто расходовать',
  stop: 'Остановка расхода',
  stale: 'Залежи (без движения >= 30 дн.)',
  errors: 'Ошибки учёта',
  money_jump: 'Скачок в деньгах',
};

/**
 * Преобразует 1-based номер колонки Excel в буквенный индекс (1 -> A, 27 -> AA).
 */
function getExcelColumnLetter(colNumber: number): string {
  let num = colNumber;
  let letters = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    num = Math.floor((num - 1) / 26);
  }
  return letters || 'A';
}

/**
 * Применяет dataBar-форматирование ExcelJS к диапазону чисел со 2-й строки до endRow.
 */
function addDataBarFormatting(
  worksheet: ExcelJS.Worksheet,
  colIndex1Based: number,
  startRow: number,
  endRow: number,
  priority: number,
): void {
  if (endRow < startRow) {
    return;
  }
  const colLetter = getExcelColumnLetter(colIndex1Based);
  worksheet.addConditionalFormatting({
    ref: `${colLetter}${startRow}:${colLetter}${endRow}`,
    rules: [
      {
        type: 'dataBar',
        priority,
        showValue: true,
        gradient: true,
        cfvo: [{ type: 'min' }, { type: 'max' }],
      },
    ],
  });
}

/**
 * Генерирует 7-листовой аналитический Excel-отчёт ОГФ (.xlsx) для руководства:
 * 1) «Сводка»
 * 2) «По позициям»
 * 3) «По МНН»
 * 4) «По неделям»
 * 5) «По дням» (строго однодневные отчёты)
 * 6) «Аномалии»
 * 7) «Примечания»
 */
export async function buildOgfAnalyticsExcelBuffer(params: {
  analytics: OgfPeriodAnalytics;
  allReports: OgfExcelReportMeta[];
  anomalies: OgfAnomalyRow[];
  analysisMeta: OgfAnalysisMeta;
}): Promise<{ buffer: Buffer; filename: string }> {
  const { analytics, allReports, anomalies, analysisMeta } = params;
  const workbook = new ExcelJS.Workbook();
  workbook.created = new Date();

  const periodRu = `${formatIsoDateRu(analytics.dateFrom)}–${formatIsoDateRu(analytics.dateTo)}`;
  const prevPeriodRu = `${formatIsoDateRu(analytics.prevFrom)}–${formatIsoDateRu(analytics.prevTo)}`;

  // =========================================================================
  // Лист 1: «Сводка»
  // =========================================================================
  const wsSummary = workbook.addWorksheet('Сводка', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const summaryHeaders = [
    'Показатель',
    'Значение',
    'Доля / изменение',
    'Примечание',
  ];
  const summaryHeaderRow = wsSummary.addRow(summaryHeaders);
  summaryHeaderRow.font = { bold: true };
  const summaryRaw: Array<Array<string | number | null>> = [];

  const pushSummaryRow = (
    values: [string, string | number | null, string | number | null, string],
    options?: { bold?: boolean; valFmt?: string; pctFmt?: string },
  ) => {
    const row = wsSummary.addRow(values);
    if (options?.bold) {
      row.font = { bold: true };
    }
    if (options?.valFmt && typeof values[1] === 'number') {
      row.getCell(2).numFmt = options.valFmt;
    }
    if (options?.pctFmt && typeof values[2] === 'number') {
      row.getCell(3).numFmt = options.pctFmt;
    }
    summaryRaw.push(values);
  };

  pushSummaryRow([
    'Выбранный период',
    periodRu,
    `${analytics.periodDays} дн.`,
    analytics.isIncomplete
      ? `Данные за ${analytics.coveredDays} дн. из ${analytics.periodDays}`
      : `Полное покрытие (${analytics.coveredDays} из ${analytics.periodDays} дн.)`,
  ]);
  pushSummaryRow([
    'Период сравнения (предыдущий)',
    prevPeriodRu,
    `${analytics.periodDays} дн.`,
    analytics.prevCoveredDays === 0
      ? 'Нет отчётов за предыдущий период'
      : analytics.prevIsIncomplete
        ? `Данные за ${analytics.prevCoveredDays} дн. из ${analytics.periodDays}`
        : `Полное покрытие (${analytics.prevCoveredDays} из ${analytics.periodDays} дн.)`,
  ]);
  pushSummaryRow(
    [
      'Общий расход (в учётных ценах)',
      roundNumber(analytics.totalExpenseSum, 2),
      analytics.totalChangePct !== null
        ? roundNumber(analytics.totalChangePct / 100, 4)
        : null,
      analytics.prevCoveredDays > 0
        ? `К предыдущему периоду (в учётных ценах): ${analytics.totalDiffSum >= 0 ? '+' : ''}${roundNumber(analytics.totalDiffSum, 2)}`
        : 'Нет базы для сравнения',
    ],
    { bold: true, valFmt: MONEY_NUM_FMT, pctFmt: PCT_NUM_FMT },
  );
  pushSummaryRow(
    [
      'Расход за предыдущий период (в учётных ценах)',
      analytics.prevCoveredDays > 0
        ? roundNumber(analytics.prevTotalExpenseSum, 2)
        : null,
      null,
      'В учётных ценах',
    ],
    { valFmt: MONEY_NUM_FMT },
  );
  pushSummaryRow(
    [
      'Покрытие днями в выбранном периоде',
      analytics.coveredDays,
      roundNumber(analytics.coveredDays / Math.max(1, analytics.periodDays), 4),
      analytics.isIncomplete
        ? `Данные за ${analytics.coveredDays} дн. из ${analytics.periodDays}`
        : 'Полное покрытие периода',
    ],
    { valFmt: INT_NUM_FMT, pctFmt: PCT_NUM_FMT },
  );
  pushSummaryRow(
    [
      'Полных календарных недель (пн–вс) в периоде / всего',
      analytics.completeWeeksInPeriodCount,
      null,
      `Всего полных недель в базе ОГФ: ${analysisMeta.complete_weeks}`,
    ],
    { valFmt: INT_NUM_FMT },
  );

  if (analytics.crossedCurReportsCount > 0) {
    pushSummaryRow([
      'Отчёты, пересекающие границу периода',
      analytics.crossedCurReportsCount,
      null,
      'Исключены из суммирования, чтобы не исказить период',
    ]);
  }

  pushSummaryRow(['', '', '', '']);
  pushSummaryRow(
    [
      'Разбивка по категориям (в учётных ценах)',
      'Расход (в учётных ценах)',
      'Доля (%)',
      'Позиций / изменение к пред. периоду',
    ],
    { bold: true },
  );

  for (const cat of analytics.categories) {
    const chgNote =
      cat.changePct !== null
        ? `${cat.changePct > 0 ? '+' : ''}${roundNumber(cat.changePct, 1)}%`
        : analytics.prevCoveredDays > 0 && cat.prevExpenseSum === 0
          ? 'новый расход'
          : 'нет сравнения';
    pushSummaryRow(
      [
        cat.category,
        roundNumber(cat.expenseSum, 2),
        roundNumber(cat.sharePct / 100, 4),
        `Позиций с расходом: ${cat.itemsCount}; динамика: ${chgNote}`,
      ],
      { valFmt: MONEY_NUM_FMT, pctFmt: PCT_NUM_FMT },
    );
  }

  pushSummaryRow(['', '', '', '']);
  pushSummaryRow(
    [
      'ABC-анализ по ключу МНН/код (в учётных ценах)',
      'Расход (в учётных ценах)',
      'Доля в сумме (%)',
      'Ключей МНН/код в группе',
    ],
    { bold: true },
  );
  for (const grp of analytics.abcSummary) {
    const ruleDesc =
      grp.group === 'A'
        ? 'до 80% накопленной суммы'
        : grp.group === 'B'
          ? '80–95% накопленной суммы'
          : 'свыше 95%';
    pushSummaryRow(
      [
        `Группа ${grp.group} (${ruleDesc})`,
        roundNumber(grp.expenseSum, 2),
        roundNumber(grp.sumSharePct / 100, 4),
        `${grp.itemsCount} шт. (${roundNumber(grp.itemSharePct, 1)}% от ключей с расходом)`,
      ],
      { valFmt: MONEY_NUM_FMT, pctFmt: PCT_NUM_FMT },
    );
  }

  applyAutoColumnWidths(wsSummary, summaryRaw, summaryHeaders, 60);

  // =========================================================================
  // Лист 2: «По позициям»
  // =========================================================================
  const wsItems = workbook.addWorksheet('По позициям', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const itemsHeaders = [
    'Код',
    'Название',
    'МНН',
    'Категория',
    'Ед.изм.',
    'Расход (кол-во)',
    'Расход (в учётных ценах)',
    'Доля (%)',
    'Класс ABC',
    'Пред. период (кол-во)',
    'Пред. период (в учётных ценах)',
    'Изменение суммы (%)',
  ];
  const itemsHeaderRow = wsItems.addRow(itemsHeaders);
  itemsHeaderRow.font = { bold: true };
  const itemsRaw: Array<Array<string | number | null>> = [];

  for (const item of analytics.items) {
    const rowVals: Array<string | number | null> = [
      item.code,
      item.name,
      item.mnn ?? '',
      item.category,
      item.unit,
      roundNumber(item.expenseQty, 3),
      roundNumber(item.expenseSum, 2),
      roundNumber(item.sharePct / 100, 4),
      item.abcClass,
      roundNumber(item.prevExpenseQty, 3),
      roundNumber(item.prevExpenseSum, 2),
      item.changePct !== null ? roundNumber(item.changePct / 100, 4) : null,
    ];
    const row = wsItems.addRow(rowVals);
    row.getCell(6).numFmt = QTY_NUM_FMT;
    row.getCell(7).numFmt = MONEY_NUM_FMT;
    row.getCell(8).numFmt = PCT_NUM_FMT;
    row.getCell(10).numFmt = QTY_NUM_FMT;
    row.getCell(11).numFmt = MONEY_NUM_FMT;
    row.getCell(12).numFmt = PCT_NUM_FMT;
    itemsRaw.push(rowVals);
  }

  const itemsDataEndRow = 1 + analytics.items.length;
  if (analytics.items.length > 0) {
    const totalRowVals: Array<string | number | null> = [
      '',
      'ИТОГО (в учётных ценах; количества разных единиц не суммируются)',
      '',
      '',
      '',
      null,
      roundNumber(analytics.totalExpenseSum, 2),
      1,
      '',
      null,
      roundNumber(analytics.prevTotalExpenseSum, 2),
      analytics.totalChangePct !== null
        ? roundNumber(analytics.totalChangePct / 100, 4)
        : null,
    ];
    const totalRow = wsItems.addRow(totalRowVals);
    totalRow.font = { bold: true };
    totalRow.getCell(7).numFmt = MONEY_NUM_FMT;
    totalRow.getCell(8).numFmt = PCT_NUM_FMT;
    totalRow.getCell(11).numFmt = MONEY_NUM_FMT;
    totalRow.getCell(12).numFmt = PCT_NUM_FMT;
    itemsRaw.push(totalRowVals);

    // Data bars только по строкам позиций (без строки ИТОГО)
    addDataBarFormatting(wsItems, 7, 2, itemsDataEndRow, 1);
    addDataBarFormatting(wsItems, 12, 2, itemsDataEndRow, 2);
  }

  applyAutoColumnWidths(wsItems, itemsRaw, itemsHeaders, 55);

  // =========================================================================
  // Лист 3: «По МНН» (группировка по нормализованному МНН или коду при пустом МНН)
  // =========================================================================
  const wsMnn = workbook.addWorksheet('По МНН', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const mnnHeaders = [
    'Ключ (МНН / код)',
    'Названия',
    'Число форм',
    'Расход (в учётных ценах)',
    'Доля (%)',
    'Класс ABC',
    'Расход прошлого периода (в учётных ценах)',
    'Изменение (в учётных ценах)',
    'Изменение (%)',
  ];
  const mnnHeaderRow = wsMnn.addRow(mnnHeaders);
  mnnHeaderRow.font = { bold: true };
  const mnnRaw: Array<Array<string | number | null>> = [];

  for (const mnnRow of analytics.mnnRows) {
    const rowVals: Array<string | number | null> = [
      mnnRow.key,
      mnnRow.names.join('; '),
      mnnRow.formsCount,
      roundNumber(mnnRow.expenseSum, 2),
      roundNumber(mnnRow.sharePct / 100, 4),
      mnnRow.abcClass,
      roundNumber(mnnRow.prevExpenseSum, 2),
      roundNumber(mnnRow.diffSum, 2),
      mnnRow.changePct !== null ? roundNumber(mnnRow.changePct / 100, 4) : null,
    ];
    const row = wsMnn.addRow(rowVals);
    row.getCell(3).numFmt = INT_NUM_FMT;
    row.getCell(4).numFmt = MONEY_NUM_FMT;
    row.getCell(5).numFmt = PCT_NUM_FMT;
    row.getCell(7).numFmt = MONEY_NUM_FMT;
    row.getCell(8).numFmt = MONEY_NUM_FMT;
    row.getCell(9).numFmt = PCT_NUM_FMT;
    mnnRaw.push(rowVals);
  }

  const mnnDataEndRow = 1 + analytics.mnnRows.length;
  if (analytics.mnnRows.length > 0) {
    const totalForms = analytics.mnnRows.reduce((s, r) => s + r.formsCount, 0);
    const totalMnnRowVals: Array<string | number | null> = [
      'ИТОГО (в учётных ценах)',
      '',
      totalForms,
      roundNumber(analytics.totalExpenseSum, 2),
      1,
      '',
      roundNumber(analytics.prevTotalExpenseSum, 2),
      roundNumber(analytics.totalDiffSum, 2),
      analytics.totalChangePct !== null
        ? roundNumber(analytics.totalChangePct / 100, 4)
        : null,
    ];
    const totalMnnRow = wsMnn.addRow(totalMnnRowVals);
    totalMnnRow.font = { bold: true };
    totalMnnRow.getCell(3).numFmt = INT_NUM_FMT;
    totalMnnRow.getCell(4).numFmt = MONEY_NUM_FMT;
    totalMnnRow.getCell(5).numFmt = PCT_NUM_FMT;
    totalMnnRow.getCell(7).numFmt = MONEY_NUM_FMT;
    totalMnnRow.getCell(8).numFmt = MONEY_NUM_FMT;
    totalMnnRow.getCell(9).numFmt = PCT_NUM_FMT;
    mnnRaw.push(totalMnnRowVals);

    addDataBarFormatting(wsMnn, 4, 2, mnnDataEndRow, 1);
    addDataBarFormatting(wsMnn, 9, 2, mnnDataEndRow, 2);
  }

  applyAutoColumnWidths(wsMnn, mnnRaw, mnnHeaders, 60);

  // =========================================================================
  // Лист 4: «По неделям» (позиции по строкам, недели пн–вс по колонкам, в учётных ценах)
  // =========================================================================
  const wsWeeks = workbook.addWorksheet('По неделям', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const weekColHeaders = analytics.weekColumns.map((w) =>
    w.isComplete
      ? `${w.label} (в учётных ценах)`
      : `${w.label} (${w.coveredDays}/7 дн., в учётных ценах)`,
  );
  const weeksHeaders = [
    'Код',
    'Название',
    'Ед.изм.',
    'Категория',
    ...weekColHeaders,
    'Итого по неделям (в учётных ценах)',
  ];
  const weeksHeaderRow = wsWeeks.addRow(weeksHeaders);
  weeksHeaderRow.font = { bold: true };
  const weeksRaw: Array<Array<string | number | null>> = [];

  if (analytics.weekColumns.length === 0) {
    const noteRow: Array<string | number | null> = [
      '',
      'В выбранный период не попало ни одного отчёта целиком внутри календарной недели (пн–вс).',
      '',
      '',
      null,
    ];
    wsWeeks.addRow(noteRow);
    weeksRaw.push(noteRow);
  } else {
    const itemsWithWeeks = analytics.items.filter((item) => {
      const map = analytics.weeklyMoneyByCode[item.code];
      return Boolean(map && Object.keys(map).length > 0);
    });

    for (const item of itemsWithWeeks) {
      const byWeek = analytics.weeklyMoneyByCode[item.code] ?? {};
      let rowTotal = 0;
      const weekVals = analytics.weekColumns.map((w) => {
        const val = roundNumber(byWeek[w.weekStart] ?? 0, 2);
        rowTotal += val;
        return val;
      });
      const rowVals: Array<string | number | null> = [
        item.code,
        item.name,
        item.unit,
        item.category,
        ...weekVals,
        roundNumber(rowTotal, 2),
      ];
      const row = wsWeeks.addRow(rowVals);
      for (let c = 5; c <= weeksHeaders.length; c += 1) {
        row.getCell(c).numFmt = MONEY_NUM_FMT;
      }
      weeksRaw.push(rowVals);
    }

    if (itemsWithWeeks.length > 0) {
      const colSums = analytics.weekColumns.map((w) => {
        let s = 0;
        for (const item of itemsWithWeeks) {
          s += analytics.weeklyMoneyByCode[item.code]?.[w.weekStart] ?? 0;
        }
        return roundNumber(s, 2);
      });
      const grandTotal = roundNumber(
        colSums.reduce((a, b) => a + b, 0),
        2,
      );
      const totalRowVals: Array<string | number | null> = [
        '',
        'ИТОГО (в учётных ценах)',
        '',
        '',
        ...colSums,
        grandTotal,
      ];
      const totalRow = wsWeeks.addRow(totalRowVals);
      totalRow.font = { bold: true };
      for (let c = 5; c <= weeksHeaders.length; c += 1) {
        totalRow.getCell(c).numFmt = MONEY_NUM_FMT;
      }
      weeksRaw.push(totalRowVals);

      addDataBarFormatting(
        wsWeeks,
        weeksHeaders.length,
        2,
        1 + itemsWithWeeks.length,
        1,
      );
    }
  }

  applyAutoColumnWidths(wsWeeks, weeksRaw, weeksHeaders, 50);

  // =========================================================================
  // Лист 4: «По дням» (СТРОГО только однодневные отчёты date_from = date_to)
  // =========================================================================
  const wsDays = workbook.addWorksheet('По дням', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const dayColHeaders = analytics.singleDayDates.map(
    (d) => `${formatIsoDateRu(d)} (в учётных ценах)`,
  );
  const daysHeaders = [
    'Код',
    'Название',
    'Ед.изм.',
    'Категория',
    ...dayColHeaders,
    'Итого по однодневным (в учётных ценах)',
  ];
  const daysHeaderRow = wsDays.addRow(daysHeaders);
  daysHeaderRow.font = { bold: true };
  const daysRaw: Array<Array<string | number | null>> = [];

  if (analytics.singleDayDates.length === 0) {
    const noteRow: Array<string | number | null> = [
      '',
      'За выбранный период нет однодневных отчётов (date_from = date_to). Многодневные отчёты на этот лист не включаются.',
      '',
      '',
      null,
    ];
    wsDays.addRow(noteRow);
    daysRaw.push(noteRow);
  } else {
    const itemsWithDays = analytics.items.filter((item) => {
      const map = analytics.singleDayMoneyByCode[item.code];
      return Boolean(map && Object.keys(map).length > 0);
    });

    for (const item of itemsWithDays) {
      const byDay = analytics.singleDayMoneyByCode[item.code] ?? {};
      let rowTotal = 0;
      const dayVals = analytics.singleDayDates.map((d) => {
        const val = roundNumber(byDay[d] ?? 0, 2);
        rowTotal += val;
        return val;
      });
      const rowVals: Array<string | number | null> = [
        item.code,
        item.name,
        item.unit,
        item.category,
        ...dayVals,
        roundNumber(rowTotal, 2),
      ];
      const row = wsDays.addRow(rowVals);
      for (let c = 5; c <= daysHeaders.length; c += 1) {
        row.getCell(c).numFmt = MONEY_NUM_FMT;
      }
      daysRaw.push(rowVals);
    }

    if (itemsWithDays.length > 0) {
      const colSums = analytics.singleDayDates.map((d) => {
        let s = 0;
        for (const item of itemsWithDays) {
          s += analytics.singleDayMoneyByCode[item.code]?.[d] ?? 0;
        }
        return roundNumber(s, 2);
      });
      const grandTotal = roundNumber(
        colSums.reduce((a, b) => a + b, 0),
        2,
      );
      const totalRowVals: Array<string | number | null> = [
        '',
        'ИТОГО (в учётных ценах)',
        '',
        '',
        ...colSums,
        grandTotal,
      ];
      const totalRow = wsDays.addRow(totalRowVals);
      totalRow.font = { bold: true };
      for (let c = 5; c <= daysHeaders.length; c += 1) {
        totalRow.getCell(c).numFmt = MONEY_NUM_FMT;
      }
      daysRaw.push(totalRowVals);

      addDataBarFormatting(
        wsDays,
        daysHeaders.length,
        2,
        1 + itemsWithDays.length,
        1,
      );
    }
  }

  applyAutoColumnWidths(wsDays, daysRaw, daysHeaders, 50);

  // =========================================================================
  // Лист 5: «Аномалии»
  // =========================================================================
  const wsAnomalies = workbook.addWorksheet('Аномалии', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const anomaliesHeaders = [
    'Тип аномалии',
    'Код',
    'Название',
    'Категория',
    'Ед.изм.',
    'Неделя / дата',
    'База (кол-во)',
    'Факт (кол-во)',
    'Кратность',
    'База (в учётных ценах)',
    'Факт (в учётных ценах)',
    'Отклонение (в учётных ценах)',
    'Остаток (кол-во)',
    'Остаток (в учётных ценах)',
    'Дней без расхода',
    'Примечание',
  ];
  const anomaliesHeaderRow = wsAnomalies.addRow(anomaliesHeaders);
  anomaliesHeaderRow.font = { bold: true };
  const anomaliesRaw: Array<Array<string | number | null>> = [];

  if (anomalies.length === 0) {
    const emptyAnomalyRow: Array<string | number | null> = [
      'Нет аномалий',
      '',
      `Полных недель в базе: ${analysisMeta.complete_weeks}, дней с отчётами: ${analysisMeta.covered_days}`,
      '',
      '',
      '',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      'По всем 5 правилам отклонений не выявлено либо недостаточно истории.',
    ];
    wsAnomalies.addRow(emptyAnomalyRow);
    anomaliesRaw.push(emptyAnomalyRow);
  } else {
    for (const a of anomalies) {
      const periodStr =
        a.week_start && a.week_end
          ? `${formatIsoDateRu(a.week_start)}–${formatIsoDateRu(a.week_end)}`
          : a.report_date
            ? formatIsoDateRu(a.report_date)
            : '';

      const rowVals: Array<string | number | null> = [
        ANOMALY_TYPE_TITLES_RU[a.anomaly_type] ?? a.anomaly_type,
        a.code,
        a.name,
        a.category ?? '',
        a.unit,
        periodStr,
        roundNumber(a.baseline_qty, 3),
        roundNumber(a.current_qty, 3),
        a.ratio !== null ? roundNumber(a.ratio, 2) : null,
        roundNumber(a.baseline_sum, 2),
        roundNumber(a.current_sum, 2),
        roundNumber(a.diff_sum, 2),
        roundNumber(a.closing_qty, 3),
        roundNumber(a.closing_sum, 2),
        a.days_without_expense !== null ? Math.trunc(a.days_without_expense) : null,
        a.error_reason ?? '',
      ];
      const row = wsAnomalies.addRow(rowVals);
      row.getCell(7).numFmt = QTY_NUM_FMT;
      row.getCell(8).numFmt = QTY_NUM_FMT;
      row.getCell(9).numFmt = RATIO_NUM_FMT;
      row.getCell(10).numFmt = MONEY_NUM_FMT;
      row.getCell(11).numFmt = MONEY_NUM_FMT;
      row.getCell(12).numFmt = MONEY_NUM_FMT;
      row.getCell(13).numFmt = QTY_NUM_FMT;
      row.getCell(14).numFmt = MONEY_NUM_FMT;
      row.getCell(15).numFmt = INT_NUM_FMT;
      anomaliesRaw.push(rowVals);
    }
  }

  applyAutoColumnWidths(wsAnomalies, anomaliesRaw, anomaliesHeaders, 50);

  // =========================================================================
  // Лист 6: «Примечания»
  // =========================================================================
  const wsNotes = workbook.addWorksheet('Примечания', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const notesHeaders = ['Раздел / параметр', 'Значение / методика'];
  const notesHeaderRow = wsNotes.addRow(notesHeaders);
  notesHeaderRow.font = { bold: true };
  const notesRaw: Array<Array<string | number | null>> = [];

  const pushNoteRow = (k: string, v: string, bold = false) => {
    const r = wsNotes.addRow([k, v]);
    if (bold) {
      r.font = { bold: true };
    }
    notesRaw.push([k, v]);
  };

  pushNoteRow('Ценовая оценка', 'Все денежные суммы в отчёте приведены в учётных ценах (из графы «Сумма» материальной ведомости 1С).');
  pushNoteRow('Выбранный период', `${periodRu} (${analytics.periodDays} дн.)`);
  pushNoteRow(
    'Полнота данных (выбранный период)',
    analytics.isIncomplete
      ? `Данные за ${analytics.coveredDays} дн. из ${analytics.periodDays}. Отчётов на границе периода (исключены): ${analytics.crossedCurReportsCount}.`
      : `Полное покрытие: ${analytics.coveredDays} дн. из ${analytics.periodDays}.`,
  );
  pushNoteRow('Период сравнения', `${prevPeriodRu} (${analytics.periodDays} дн., непосредственно предшествует выбранному). Покрытие: ${analytics.prevCoveredDays} дн. из ${analytics.periodDays}.`);
  pushNoteRow('Недели (пн–вс)', 'Неделя считается с понедельника по воскресенье по часовому поясу Asia/Almaty. Отчёты, пересекающие границу недели, исключены из недельного расчёта.');
  pushNoteRow('Лист «По дням»', 'Включает строго однодневные отчёты (date_from = date_to), попавшие в выбранный период.');
  pushNoteRow('Методика ABC-анализа', 'Группировка по нормализованному МНН (если МНН пусто — по коду) и ранжирование по убыванию расхода в учётных ценах: A — до 80% накопленной суммы, B — от 80% до 95%, C — свыше 95%.');
  pushNoteRow('Запрет смешивания единиц', 'Натуральные количества с разными единицами измерения не суммируются; межпозиционные сравнения и итоги ведутся в учётных ценах.');
  pushNoteRow('Всего отчётов в базе ОГФ', String(allReports.length));
  pushNoteRow('', '');
  pushNoteRow('Загруженные отчёты ОГФ (ogf_reports)', 'Период · тип · позиций · склад', true);

  const sortedReports = [...allReports].sort((a, b) => {
    if (b.date_to !== a.date_to) {
      return b.date_to.localeCompare(a.date_to);
    }
    if (b.date_from !== a.date_from) {
      return b.date_from.localeCompare(a.date_from);
    }
    return b.id - a.id;
  });

  for (const rep of sortedReports) {
    const dCount = countPeriodDaysInclusive(rep.date_from, rep.date_to);
    const kind = dCount === 1 ? 'однодневный' : `периодный (${dCount} дн.)`;
    const repRange = `${formatIsoDateRu(rep.date_from)}–${formatIsoDateRu(rep.date_to)}`;
    pushNoteRow(
      `Отчёт №${rep.id}`,
      `${repRange} · ${kind} · ${rep.items_count} поз. · ${rep.warehouse}`,
    );
  }

  applyAutoColumnWidths(wsNotes, notesRaw, notesHeaders, 90);

  const rawBuffer = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(rawBuffer),
    filename: buildOgfExcelFilename(
      `ogf_report_${analytics.dateFrom}_${analytics.dateTo}`,
    ),
  };
}

