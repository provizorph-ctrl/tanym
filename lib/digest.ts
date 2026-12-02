import type { StockSeriesEntry } from './db';
import {
  daysUntilExpiry,
  DEFAULT_DIGEST_DAYS,
  escapeTelegramHtml,
  formatExpiryRu,
  formatQuantity,
  formatSeriesDisplay,
  getAlmatyTodayIso,
  truncateLabel,
} from './stockSearch';

export const DIGEST_MAX_MESSAGE_LEN = 4000;
export const DIGEST_CSV_THRESHOLD = 60;
export const DIGEST_LIST_NAME_LEN = 60;
export const DIGEST_URGENT_DAYS = 30;
export const DIGEST_MIN_DAYS = 7;
export const DIGEST_MAX_DAYS = 365;

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const STALE_THRESHOLD_MS = 2 * ONE_DAY_MS;

export type DigestGroupKey = 'expired' | 'urgent' | 'upcoming';

export interface DigestEntry {
  code: string | null;
  nomenclature: string;
  seriesDisplay: string;
  expiryDate: string;
  expiryRu: string;
  daysLeft: number;
  quantity: number;
  group: DigestGroupKey;
  statusLabel: string;
}

export interface DigestGroup {
  key: DigestGroupKey;
  title: string;
  items: DigestEntry[];
}

export interface DigestReport {
  todayAlmatyIso: string;
  todayRu: string;
  digestDays: number;
  cutoffIso: string;
  lastSyncFormatted: string | null;
  staleDays: number | null;
  staleDateRu: string | null;
  counts: {
    expired: number;
    urgent: number;
    upcoming: number;
    total: number;
  };
  groups: DigestGroup[];
  messages: string[];
  csvBuffer: Buffer | null;
  csvFilename: string;
}

/**
 * Прибавляет целое число дней к календарной дате YYYY-MM-DD без смещения часового пояса.
 */
export function addDaysIso(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) {
    return isoDate;
  }
  const utc = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days),
  );
  const yyyy = String(utc.getUTCFullYear()).padStart(4, '0');
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Разбирает время последнего обновления остатков из last_sync_iso (UTC)
 * либо из отформатированной строки last_sync (DD.MM.YYYY HH:mm, Asia/Almaty UTC+5).
 */
export function parseLastSyncTimestamp(
  lastSyncIso: string | null,
  lastSyncFormatted: string | null,
): Date | null {
  const iso = lastSyncIso?.trim();
  if (iso) {
    const parsedIso = Date.parse(iso);
    if (!Number.isNaN(parsedIso)) {
      return new Date(parsedIso);
    }
  }

  const formatted = lastSyncFormatted?.trim();
  if (formatted) {
    const match = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/.exec(formatted);
    if (match) {
      const [, dd, mm, yyyy, hh, min] = match;
      const almatyIso = `${yyyy}-${mm}-${dd}T${hh}:${min}:00+05:00`;
      const parsedFormatted = Date.parse(almatyIso);
      if (!Number.isNaN(parsedFormatted)) {
        return new Date(parsedFormatted);
      }
    }
  }

  return null;
}

/**
 * Возвращает количество полных дней простоя, если данные старше 2 суток, иначе null.
 */
export function getStaleDays(
  lastSyncDate: Date | null,
  now: Date = new Date(),
): number | null {
  if (!lastSyncDate) {
    return null;
  }

  const diffMs = now.getTime() - lastSyncDate.getTime();
  if (diffMs <= STALE_THRESHOLD_MS) {
    return null;
  }

  return Math.floor(diffMs / ONE_DAY_MS);
}

/**
 * Возвращает дату последнего обновления в формате ДД.ММ.ГГГГ (Asia/Almaty).
 */
export function extractStaleDateRu(
  lastSyncDate: Date | null,
  lastSyncFormatted: string | null,
): string | null {
  const formatted = lastSyncFormatted?.trim();
  if (formatted) {
    const dateMatch = /^(\d{2}\.\d{2}\.\d{4})/.exec(formatted);
    if (dateMatch) {
      return dateMatch[1];
    }
  }
  if (lastSyncDate) {
    return formatExpiryRu(getAlmatyTodayIso(lastSyncDate));
  }
  return null;
}

/**
 * Разбирает аргумент команды /setdays N (допустимо целое число от 7 до 365).
 */
export function parseSetDaysArg(text: string | undefined): number | null {
  if (!text) {
    return null;
  }
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 2) {
    return null;
  }
  const raw = parts[1];
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < DIGEST_MIN_DAYS ||
    value > DIGEST_MAX_DAYS
  ) {
    return null;
  }
  return value;
}

/**
 * Экранирует поле для CSV с разделителем «;».
 */
function escapeCsvCell(value: string): string {
  if (/[;"\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Формирует CSV-файл (UTF-8 с BOM, разделитель «;») со всеми подходящими сериями.
 */
export function buildDigestCsv(entries: DigestEntry[]): Buffer {
  const header = 'статус;название;код;серия;срок;дней;остаток';
  const lines = [header];

  for (const entry of entries) {
    const roundedQty = Math.round(entry.quantity * 1_000_000) / 1_000_000;
    const normalizedQty = Object.is(roundedQty, -0) ? 0 : roundedQty;
    const row = [
      entry.statusLabel,
      entry.nomenclature,
      entry.code ?? '',
      entry.seriesDisplay,
      entry.expiryRu,
      String(entry.daysLeft),
      String(normalizedQty),
    ]
      .map(escapeCsvCell)
      .join(';');
    lines.push(row);
  }

  // Добавляем UTF-8 BOM, чтобы Excel корректно открывал кириллицу
  const csvString = `\uFEFF${lines.join('\r\n')}\r\n`;
  return Buffer.from(csvString, 'utf8');
}

/**
 * Форматирует одну позицию дайджеста в 2 строки для мобильного экрана (HTML).
 */
function formatDigestItemHtml(entry: DigestEntry): string {
  const safeName = escapeTelegramHtml(
    truncateLabel(entry.nomenclature, DIGEST_LIST_NAME_LEN),
  );
  const safeSeries = escapeTelegramHtml(entry.seriesDisplay);
  const daysText =
    entry.daysLeft < 0 ? 'просрочен' : `${entry.daysLeft} дн.`;
  const qtyText = formatQuantity(entry.quantity);

  return (
    `• ${safeName}\n` +
    `  ${safeSeries} · ${entry.expiryRu} (${daysText}) · <b>${qtyText} шт.</b>`
  );
}

/**
 * Разбивает подготовленные группы отчёта на сообщения не длиннее 4000 символов,
 * разрезая строго по границам позиций (никогда внутри двухстрочной позиции).
 */
function chunkDigestMessages(params: {
  headerText: string;
  groups: DigestGroup[];
  footerNote?: string;
}): string[] {
  const { headerText, groups, footerNote } = params;

  if (groups.length === 0) {
    const solo = footerNote ? `${headerText}\n\n${footerNote}` : headerText;
    return [solo];
  }

  const messages: string[] = [];
  let current = headerText;
  let currentHasItems = false;

  const pushCurrent = () => {
    if (current.trim().length > 0) {
      messages.push(current);
    }
    current = '';
    currentHasItems = false;
  };

  for (const group of groups) {
    const groupHeader = `<b>${escapeTelegramHtml(group.title)}</b>`;
    const continuationHeader = `<b>${escapeTelegramHtml(group.title)} (продолжение)</b>`;
    let groupStartedInCurrent = false;

    for (const item of group.items) {
      const itemBlock = formatDigestItemHtml(item);
      const prefix = !current
        ? `${continuationHeader}\n`
        : !groupStartedInCurrent
          ? `\n\n${groupHeader}\n`
          : '\n';

      const candidate = `${current}${prefix}${itemBlock}`;
      if (candidate.length <= DIGEST_MAX_MESSAGE_LEN) {
        current = candidate;
        currentHasItems = true;
        groupStartedInCurrent = true;
      } else {
        // Не разрываем позицию: сначала завершаем текущее сообщение и начинаем новое
        if (currentHasItems || current.length > 0) {
          pushCurrent();
        }
        const freshHeader = groupStartedInCurrent ? continuationHeader : groupHeader;
        const freshBlock = `${freshHeader}\n${itemBlock}`;
        current =
          freshBlock.length <= DIGEST_MAX_MESSAGE_LEN
            ? freshBlock
            : freshBlock.slice(0, DIGEST_MAX_MESSAGE_LEN);
        currentHasItems = true;
        groupStartedInCurrent = true;
      }
    }
  }

  if (footerNote) {
    const withFooter = `${current}\n\n${footerNote}`;
    if (withFooter.length <= DIGEST_MAX_MESSAGE_LEN) {
      current = withFooter;
    } else {
      pushCurrent();
      current = footerNote;
    }
  }

  pushCurrent();
  return messages;
}

/**
 * Собирает единый отчёт по истекающим и просроченным сериям
 * для утренней рассылки, /expiring, кнопки «⏰ Скоро истекают» и /digest_test.
 */
export function buildDigestReport(params: {
  rows: StockSeriesEntry[];
  digestDays?: number;
  lastSyncFormatted?: string | null;
  lastSyncIso?: string | null;
  now?: Date;
}): DigestReport {
  const now = params.now ?? new Date();
  const digestDays =
    params.digestDays && params.digestDays > 0
      ? Math.floor(params.digestDays)
      : DEFAULT_DIGEST_DAYS;

  const todayAlmatyIso = getAlmatyTodayIso(now);
  const todayRu = formatExpiryRu(todayAlmatyIso);
  const cutoffIso = addDaysIso(todayAlmatyIso, digestDays);

  const lastSyncFormatted = params.lastSyncFormatted?.trim() || null;
  const lastSyncDate = parseLastSyncTimestamp(
    params.lastSyncIso ?? null,
    lastSyncFormatted,
  );
  const staleDays = getStaleDays(lastSyncDate, now);
  const staleDateRu =
    staleDays !== null ? extractStaleDateRu(lastSyncDate, lastSyncFormatted) : null;

  const urgentThreshold = Math.min(DIGEST_URGENT_DAYS, digestDays);
  const upcomingLabel = `31–${digestDays} дней`;
  const urgentLabel =
    digestDays < DIGEST_URGENT_DAYS ? `До ${digestDays} дней` : 'До 30 дней';

  const expiredItems: DigestEntry[] = [];
  const urgentItems: DigestEntry[] = [];
  const upcomingItems: DigestEntry[] = [];

  for (const row of params.rows) {
    if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
      continue;
    }
    if (!row.expiry_date) {
      continue;
    }
    const daysLeft = daysUntilExpiry(row.expiry_date, todayAlmatyIso);
    if (!Number.isFinite(daysLeft) || daysLeft > digestDays) {
      continue;
    }

    const seriesDisplay = formatSeriesDisplay(row.series, false);
    const expiryRu = formatExpiryRu(row.expiry_date);

    let group: DigestGroupKey;
    let statusLabel: string;
    if (daysLeft < 0) {
      group = 'expired';
      statusLabel = 'Просрочено';
    } else if (daysLeft <= urgentThreshold) {
      group = 'urgent';
      statusLabel = urgentLabel;
    } else {
      group = 'upcoming';
      statusLabel = upcomingLabel;
    }

    const entry: DigestEntry = {
      code: row.code ?? null,
      nomenclature: row.nomenclature,
      seriesDisplay,
      expiryDate: row.expiry_date,
      expiryRu,
      daysLeft,
      quantity: row.quantity,
      group,
      statusLabel,
    };

    if (group === 'expired') {
      expiredItems.push(entry);
    } else if (group === 'urgent') {
      urgentItems.push(entry);
    } else {
      upcomingItems.push(entry);
    }
  }

  const compareEntries = (a: DigestEntry, b: DigestEntry): number => {
    const expCmp = a.expiryDate.localeCompare(b.expiryDate);
    if (expCmp !== 0) {
      return expCmp;
    }
    const nomCmp = a.nomenclature.localeCompare(b.nomenclature, 'ru');
    if (nomCmp !== 0) {
      return nomCmp;
    }
    return a.seriesDisplay.localeCompare(b.seriesDisplay, 'ru');
  };

  expiredItems.sort(compareEntries);
  urgentItems.sort(compareEntries);
  upcomingItems.sort(compareEntries);

  const groups: DigestGroup[] = [];
  if (expiredItems.length > 0) {
    groups.push({
      key: 'expired',
      title: '❌ Просрочено',
      items: expiredItems,
    });
  }
  if (urgentItems.length > 0) {
    groups.push({
      key: 'urgent',
      title: `⚠️ ${urgentLabel}`,
      items: urgentItems,
    });
  }
  if (upcomingItems.length > 0) {
    groups.push({
      key: 'upcoming',
      title: `🟡 ${upcomingLabel}`,
      items: upcomingItems,
    });
  }

  const total = expiredItems.length + urgentItems.length + upcomingItems.length;
  const csvFilename = `expiring-${todayAlmatyIso}.csv`;

  const staleWarningLine =
    staleDays !== null && staleDateRu
      ? `⚠️ Данные не обновлялись с ${escapeTelegramHtml(staleDateRu)}`
      : null;

  if (total === 0) {
    const emptyText = staleWarningLine
      ? `${staleWarningLine}\n\nСегодня нет препаратов с истекающим сроком`
      : 'Сегодня нет препаратов с истекающим сроком';

    return {
      todayAlmatyIso,
      todayRu,
      digestDays,
      cutoffIso,
      lastSyncFormatted,
      staleDays,
      staleDateRu,
      counts: {
        expired: 0,
        urgent: 0,
        upcoming: 0,
        total: 0,
      },
      groups: [],
      messages: [emptyText],
      csvBuffer: null,
      csvFilename,
    };
  }

  const summaryLine =
    digestDays <= DIGEST_URGENT_DAYS
      ? `Просрочено: ${expiredItems.length} · до ${digestDays} дн.: ${urgentItems.length}`
      : `Просрочено: ${expiredItems.length} · до 30 дн.: ${urgentItems.length} · 31–${digestDays} дн.: ${upcomingItems.length}`;

  const safeLastSync = lastSyncFormatted
    ? escapeTelegramHtml(lastSyncFormatted)
    : 'нет данных';

  const headerLines: string[] = [];
  if (staleWarningLine) {
    headerLines.push(staleWarningLine, '');
  }
  headerLines.push(
    `📅 <b>Сроки годности на ${todayRu}</b>`,
    summaryLine,
    `Данные на: ${safeLastSync}`,
  );
  const headerText = headerLines.join('\n');

  const isCsvMode = total > DIGEST_CSV_THRESHOLD;
  const visibleGroups = isCsvMode
    ? groups.filter((g) => g.key === 'expired' || g.key === 'urgent')
    : groups;

  const footerNote = isCsvMode
    ? `📎 Всего позиций: ${total} (больше ${DIGEST_CSV_THRESHOLD}) — полный список приложен в CSV-файле.`
    : undefined;

  const messages = chunkDigestMessages({
    headerText,
    groups: visibleGroups,
    footerNote,
  });

  const csvBuffer = isCsvMode
    ? buildDigestCsv([...expiredItems, ...urgentItems, ...upcomingItems])
    : null;

  return {
    todayAlmatyIso,
    todayRu,
    digestDays,
    cutoffIso,
    lastSyncFormatted,
    staleDays,
    staleDateRu,
    counts: {
      expired: expiredItems.length,
      urgent: urgentItems.length,
      upcoming: upcomingItems.length,
      total,
    },
    groups,
    messages,
    csvBuffer,
    csvFilename,
  };
}
