import { addDaysIso } from './digest';
import {
  formatSummaryAnomaliesLines,
  type OgfAnomalyRow,
} from './ogfAnomalies';
import { formatIsoDateRu } from './ogfImport';
import {
  filterAndSortOgfLowStock,
  formatOgfDailyRate,
  formatOgfMoney,
  formatOgfQuantity,
  type OgfConsumptionItem,
} from './ogfSearch';
import { escapeTelegramHtml, truncateLabel } from './stockSearch';

export const OGF_SUMMARY_MAX_MESSAGE_LEN = 4000;
export const OGF_SUMMARY_NAME_MAX_LEN = 50;
export const OGF_SUMMARY_TOP_EXPENSE_LIMIT = 10;
export const OGF_SUMMARY_TOP_RECEIPT_LIMIT = 5;
export const OGF_SUMMARY_LOW_LIMIT = 10;
export const OGF_ANOMALY_MIN_SINGLE_DAY_REPORTS = 5;
export const OGF_ANOMALY_MULTIPLIER = 2;

/**
 * Строка позиции из отчёта ОГФ для формирования сводки.
 */
export interface OgfSummaryReportRow {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  expense_qty: number;
  expense_sum: number;
  receipt_qty: number;
  closing_qty: number;
}

/**
 * Агрегированный предыдущий расход по коду за предыдущие 7 дней по однодневным отчётам.
 */
export interface OgfPreviousExpenseAggregate {
  sum: number;
  count: number;
}

export interface OgfPreviousExpenseHistory {
  singleDayReportsCount: number;
  prevExpenseByCode: Record<string, OgfPreviousExpenseAggregate>;
}

/**
 * Результат проверки устаревания отчётов ОГФ для уведомления администраторов.
 */
export interface OgfStaleReminderInfo {
  staleDays: number;
  lastDateRu: string;
  message: string;
}

/**
 * Преобразует YYYY-MM-DD в компактную дату ДД.ММ.
 */
function formatIsoDateShortRu(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    return isoDate;
  }
  return `${m[3]}.${m[2]}`;
}

/**
 * Разбирает аргумент команды админа /ogf_summary [ДД.ММ.ГГГГ].
 * Без аргументов возвращает dateIso: null (сводка по последнему отчёту).
 */
export function parseOgfSummaryDateArg(
  text: string | undefined,
): { ok: true; dateIso: string | null } | { ok: false } {
  const trimmed = text?.trim() ?? '';
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  if (parts.length <= 1) {
    return { ok: true, dateIso: null };
  }
  if (parts.length > 2) {
    return { ok: false };
  }

  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(parts[1]);
  if (!m) {
    return { ok: false };
  }

  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false };
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false };
  }

  return {
    ok: true,
    dateIso: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

/**
 * Вычисляет число календарных дней между двумя датами YYYY-MM-DD.
 */
function diffCalendarDays(fromIso: string, toIso: string): number | null {
  const f = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromIso.trim());
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toIso.trim());
  if (!f || !t) {
    return null;
  }
  const fromUtc = Date.UTC(Number(f[1]), Number(f[2]) - 1, Number(f[3]));
  const toUtc = Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]));
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

/**
 * Проверяет, устарел ли последний отчёт ОГФ (date_to раньше позавчерашнего дня по Asia/Almaty).
 * Если да, возвращает число дней с последнего отчёта и текст напоминания для администраторов.
 */
export function evaluateOgfStaleReminder(
  latestDateToIso: string | null,
  todayAlmatyIso: string,
): OgfStaleReminderInfo | null {
  if (!latestDateToIso) {
    return null;
  }

  const dayBeforeYesterdayIso = addDaysIso(todayAlmatyIso, -2);
  if (latestDateToIso >= dayBeforeYesterdayIso) {
    return null;
  }

  const staleDays = diffCalendarDays(latestDateToIso, todayAlmatyIso);
  if (staleDays === null || staleDays <= 2) {
    return null;
  }

  const lastDateRu = formatIsoDateRu(latestDateToIso);
  return {
    staleDays,
    lastDateRu,
    message: `Отчёт ОГФ не загружался ${staleDays} дн. Последний: ${lastDateRu}`,
  };
}

/**
 * Форматирует кратность превышения расхода (до 1 знака после точки, минимум 2.1 при ratio > 2).
 */
function formatAnomalyMultiplier(ratio: number): string {
  const rounded = Math.round(ratio * 10) / 10;
  const safe = rounded <= OGF_ANOMALY_MULTIPLIER ? 2.1 : rounded;
  return String(safe).replace(/\.0$/, '');
}

/**
 * Определяет, превышает ли дневной расход по позиции более чем в 2 раза среднее
 * за предыдущие 7 дней при наличии минимум 5 однодневных отчётов и ненулевого прошлого расхода.
 */
export function computeOgfAnomalyBadge(params: {
  isSingleDayReport: boolean;
  code: string;
  expenseQty: number;
  prevHistory?: OgfPreviousExpenseHistory;
}): string | null {
  if (!params.isSingleDayReport || params.expenseQty <= 0) {
    return null;
  }
  const history = params.prevHistory;
  if (
    !history ||
    history.singleDayReportsCount < OGF_ANOMALY_MIN_SINGLE_DAY_REPORTS
  ) {
    return null;
  }

  const prev = history.prevExpenseByCode[params.code];
  if (!prev || prev.sum <= 0 || prev.count <= 0) {
    return null;
  }

  const prevAvg = prev.sum / prev.count;
  if (!(prevAvg > 0) || params.expenseQty <= prevAvg * OGF_ANOMALY_MULTIPLIER) {
    return null;
  }

  const multStr = formatAnomalyMultiplier(params.expenseQty / prevAvg);
  return `↑ в ${multStr} раза выше обычного`;
}

interface SummarySectionChunkable {
  headerLine: string;
  items: string[];
  footerLines?: string[];
  emptyText?: string;
}

/**
 * Собирает текст сводки и при превышении 4000 символов разрезает строго по границам позиций.
 */
function chunkOgfSummarySections(params: {
  titleLine: string;
  sections: SummarySectionChunkable[];
}): string[] {
  const messages: string[] = [];
  let current = params.titleLine;

  const flushCurrent = () => {
    if (current.trim().length > 0) {
      messages.push(current);
    }
    current = '';
  };

  const appendBlock = (block: string) => {
    if (!block) {
      return;
    }
    if (!current) {
      current = block;
      return;
    }
    const candidate = `${current}\n${block}`;
    if (candidate.length <= OGF_SUMMARY_MAX_MESSAGE_LEN) {
      current = candidate;
    } else {
      flushCurrent();
      current = block;
    }
  };

  for (const section of params.sections) {
    if (section.items.length === 0) {
      if (section.emptyText) {
        const emptyBlock = `\n${section.headerLine}\n${section.emptyText}`;
        if (current && `${current}${emptyBlock}`.length <= OGF_SUMMARY_MAX_MESSAGE_LEN) {
          current = `${current}${emptyBlock}`;
        } else {
          if (current) {
            flushCurrent();
          }
          current = `${section.headerLine}\n${section.emptyText}`;
        }
      }
      if (section.footerLines && section.footerLines.length > 0) {
        appendBlock(section.footerLines.join('\n'));
      }
      continue;
    }

    const continuationHeader = `${section.headerLine} (продолжение)`;
    let headerPlacedInCurrent = false;

    for (let i = 0; i < section.items.length; i += 1) {
      const itemBlock = section.items[i];

      if (!current) {
        const hdr = i === 0 ? section.headerLine : continuationHeader;
        const fresh = `${hdr}\n${itemBlock}`;
        current =
          fresh.length <= OGF_SUMMARY_MAX_MESSAGE_LEN
            ? fresh
            : fresh.slice(0, OGF_SUMMARY_MAX_MESSAGE_LEN);
        headerPlacedInCurrent = true;
        continue;
      }

      const prefix = !headerPlacedInCurrent
        ? `\n\n${section.headerLine}\n`
        : '\n';
      const candidate = `${current}${prefix}${itemBlock}`;

      if (candidate.length <= OGF_SUMMARY_MAX_MESSAGE_LEN) {
        current = candidate;
        headerPlacedInCurrent = true;
      } else {
        flushCurrent();
        const hdr = i === 0 ? section.headerLine : continuationHeader;
        const fresh = `${hdr}\n${itemBlock}`;
        current =
          fresh.length <= OGF_SUMMARY_MAX_MESSAGE_LEN
            ? fresh
            : fresh.slice(0, OGF_SUMMARY_MAX_MESSAGE_LEN);
        headerPlacedInCurrent = true;
      }
    }

    if (section.footerLines && section.footerLines.length > 0) {
      appendBlock(section.footerLines.join('\n'));
    }
  }

  flushCurrent();
  return messages;
}

/**
 * Формирует готовую сводку ОГФ (массив HTML-сообщений до 4000 символов каждое)
 * по конкретному отчёту с разделением видимости денежных сумм (только для админов).
 */
export function buildOgfSummaryMessages(params: {
  dateFrom: string;
  dateTo: string;
  rows: OgfSummaryReportRow[];
  consumption30: OgfConsumptionItem[];
  lowDays: number;
  prevHistory?: OgfPreviousExpenseHistory;
  isAdmin: boolean;
  canSeeMoney?: boolean;
  anomalies?: OgfAnomalyRow[];
  nameMaxLen?: number;
}): string[] {
  const showMoney = params.canSeeMoney ?? params.isAdmin;
  const nameMaxLen = params.nameMaxLen ?? OGF_SUMMARY_NAME_MAX_LEN;
  const isSingleDay = params.dateFrom === params.dateTo;

  const titleLine = isSingleDay
    ? `🏥 <b>ОГФ · расход за ${formatIsoDateRu(params.dateFrom)}</b>`
    : `🏥 <b>ОГФ · расход за период ${formatIsoDateShortRu(params.dateFrom)}–${formatIsoDateShortRu(params.dateTo)}</b>`;

  // 1. Позиции с расходом и топ-10 по количеству расхода
  const expenseRows = params.rows.filter((r) => r.expense_qty > 0);
  const topExpenseRows = [...expenseRows]
    .sort((a, b) => {
      if (b.expense_qty !== a.expense_qty) {
        return b.expense_qty - a.expense_qty;
      }
      return a.name.localeCompare(b.name, 'ru');
    })
    .slice(0, OGF_SUMMARY_TOP_EXPENSE_LIMIT);

  const totalExpenseSum = expenseRows.reduce(
    (acc, row) => acc + (Number.isFinite(row.expense_sum) ? row.expense_sum : 0),
    0,
  );

  const topExpenseBlocks = topExpenseRows.map((row, idx) => {
    const shortName = escapeTelegramHtml(truncateLabel(row.name, nameMaxLen));
    const qtyStr = formatOgfQuantity(row.expense_qty);
    const unitStr = escapeTelegramHtml(row.unit);
    const anomalyBadge = computeOgfAnomalyBadge({
      isSingleDayReport: isSingleDay,
      code: row.code,
      expenseQty: row.expense_qty,
      prevHistory: params.prevHistory,
    });
    const badgePart = anomalyBadge ? ` · ${escapeTelegramHtml(anomalyBadge)}` : '';
    return `${idx + 1}. ${shortName}\n   <b>${qtyStr} ${unitStr}</b>${badgePart}`;
  });

  const expenseFooterLines = [`Позиций с расходом: <b>${expenseRows.length}</b>`];
  if (showMoney) {
    expenseFooterLines.push(
      `Сумма расхода: <b>${formatOgfMoney(totalExpenseSum)}</b> (в учётных ценах)`,
    );
  }

  // 2. Раздел «⚠️ Скоро закончится (≤ N дн.)» по окну 30 дней (без позиций с расходом < 1)
  const lowItems = filterAndSortOgfLowStock(
    params.consumption30,
    params.lowDays,
  ).slice(0, OGF_SUMMARY_LOW_LIMIT);

  const lowBlocks = lowItems.map((item, idx) => {
    const shortName = escapeTelegramHtml(truncateLabel(item.name, nameMaxLen));
    const supplyText =
      item.supply_days !== null && item.supply_days < 1
        ? 'меньше 1 дн.'
        : `≈ ${formatOgfDailyRate(item.supply_days ?? 0)} дн.`;
    const closingStr = formatOgfQuantity(item.closing_qty);
    const unitStr = escapeTelegramHtml(item.unit);
    return `${idx + 1}. ${shortName}\n   ⏳ <b>${supplyText}</b> · ост. <b>${closingStr} ${unitStr}</b>`;
  });

  // 3. Раздел «📥 Пришло за день: N позиций» и топ-5 по приходу (только если приход есть)
  const receiptRows = params.rows.filter((r) => r.receipt_qty > 0);
  const topReceiptRows = [...receiptRows]
    .sort((a, b) => {
      if (b.receipt_qty !== a.receipt_qty) {
        return b.receipt_qty - a.receipt_qty;
      }
      return a.name.localeCompare(b.name, 'ru');
    })
    .slice(0, OGF_SUMMARY_TOP_RECEIPT_LIMIT);

  const receiptBlocks = topReceiptRows.map((row, idx) => {
    const shortName = escapeTelegramHtml(truncateLabel(row.name, nameMaxLen));
    const qtyStr = formatOgfQuantity(row.receipt_qty);
    const unitStr = escapeTelegramHtml(row.unit);
    return `${idx + 1}. ${shortName}\n   <b>+${qtyStr} ${unitStr}</b>`;
  });

  const sections: SummarySectionChunkable[] = [
    {
      headerLine: '<b>Больше всего ушло</b>',
      items: topExpenseBlocks,
      emptyText: 'Расход не зафиксирован.',
      footerLines: expenseFooterLines,
    },
  ];

  // Блок системных аномалий (число и топ-3 самых заметных, с учётом прав на суммы)
  if (params.anomalies !== undefined) {
    const anomBlock = formatSummaryAnomaliesLines(
      params.anomalies,
      showMoney,
      nameMaxLen,
    );
    if (anomBlock.totalCount > 0) {
      sections.push({
        headerLine: anomBlock.headerLine,
        items: anomBlock.itemLines,
      });
    } else {
      sections.push({
        headerLine: anomBlock.headerLine,
        items: [],
        footerLines: [anomBlock.headerLine],
      });
    }
  }

  sections.push({
    headerLine: `⚠️ <b>Скоро закончится (≤ ${params.lowDays} дн.)</b>`,
    items: lowBlocks,
    emptyText: `Позиций с запасом до ${params.lowDays} дн. нет.`,
  });

  if (receiptRows.length > 0) {
    sections.push({
      headerLine: isSingleDay
        ? `📥 <b>Пришло за день: ${receiptRows.length} позиций</b>`
        : `📥 <b>Пришло за период: ${receiptRows.length} позиций</b>`,
      items: receiptBlocks,
    });
  }

  return chunkOgfSummarySections({
    titleLine,
    sections,
  });
}
