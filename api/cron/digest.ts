import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Api, InputFile } from 'grammy';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../../lib/config';
import {
  getExpiringStockRows,
  getLatestOgfReport,
  getMetaValue,
  listApprovedUserIds,
  listSubscribers,
  setMetaValue,
  unsubscribeUser,
  type StockSeriesEntry,
} from '../../lib/db';
import {
  addDaysIso,
  buildDigestReport,
  getStaleDays,
  parseLastSyncTimestamp,
} from '../../lib/digest';
import { evaluateOgfStaleReminder } from '../../lib/ogfSummary';
import { DEFAULT_DIGEST_DAYS, getAlmatyTodayIso } from '../../lib/stockSearch';
import { isTelegramBlockedError } from '../../lib/telegramErrors';

export { getStaleDays, parseLastSyncTimestamp };

const DIGEST_LAST_DATE_META_KEY = 'digest_last_date';
const DIGEST_RETRY_STATE_META_KEY = 'digest_fail_attempts';
const OGF_LAST_REMINDER_DATE_META_KEY = 'ogf_last_reminder_date';
const MAX_DAILY_DIGEST_RETRIES = 3;
const SEND_PAUSE_MS = 50;

export interface DigestDependencies {
  config?: AppConfig;
  getMeta?: (key: string) => Promise<string | null>;
  setMeta?: (key: string, value: string) => Promise<void>;
  getExpiringStock?: (cutoffIsoDate: string) => Promise<StockSeriesEntry[]>;
  getLatestOgfReportDate?: () => Promise<string | null>;
  listSubscribers?: () => Promise<number[]>;
  listApprovedUserIds?: () => Promise<Set<number>>;
  unsubscribeUser?: (telegramId: number) => Promise<void>;
  sendMessage?: (
    chatId: number,
    text: string,
    options?: { parse_mode?: 'HTML' },
  ) => Promise<unknown>;
  sendDocument?: (
    chatId: number,
    file: InputFile,
  ) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface DigestRunResult {
  ok: true;
  alreadySent: boolean;
  date: string;
  message: string;
  отправлено: number;
  ошибок: number;
  пропущено: number;
  staleDays: number | null;
  notifiedAdmins: number;
  ogfStaleDays?: number | null;
  ogfNotifiedAdmins?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDigestRetryAttempts(raw: string | null, todayIso: string): number {
  if (!raw) {
    return 0;
  }
  const match = /^(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(raw.trim());
  if (!match || match[1] !== todayIso) {
    return 0;
  }
  const parsed = Number(match[2]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function parseDigestDaysMeta(raw: string | null): number {
  if (!raw) {
    return DEFAULT_DIGEST_DAYS;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_DIGEST_DAYS;
  }
  return Math.floor(parsed);
}

/**
 * Выполняет утреннюю рассылку по срокам годности:
 * - проверяет защиту от повторов по meta.digest_last_date (Asia/Almaty);
 * - один раз формирует отчёт (и CSV при > 60 позициях);
 * - рассылает подписчикам (approved в bot_users или админы из ADMIN_IDS) с небольшой паузой;
 * - удаляет из subscribers при ошибке 403 (бот заблокирован);
 * - при устаревании last_sync > 2 дней отдельно уведомляет администраторов.
 */
export async function runDigest(
  deps: DigestDependencies = {},
): Promise<DigestRunResult> {
  const config = deps.config ?? getConfig();
  const getMeta = deps.getMeta ?? ((key) => getMetaValue(key));
  const setMeta = deps.setMeta ?? ((key, val) => setMetaValue(key, val));
  const fetchExpiringStock =
    deps.getExpiringStock ?? ((cutoff) => getExpiringStockRows(cutoff));
  const fetchSubscribers = deps.listSubscribers ?? (() => listSubscribers());
  const fetchApprovedIds =
    deps.listApprovedUserIds ?? (() => listApprovedUserIds());
  const removeSubscriber =
    deps.unsubscribeUser ?? ((telegramId) => unsubscribeUser(telegramId));
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ? deps.now() : new Date();
  const todayAlmatyIso = getAlmatyTodayIso(now);

  let sendMessage = deps.sendMessage;
  let sendDocument = deps.sendDocument;
  if (!sendMessage || !sendDocument) {
    const api = new Api(config.botToken);
    if (!sendMessage) {
      sendMessage = (chatId, text, options) =>
        api.sendMessage(chatId, text, options);
    }
    if (!sendDocument) {
      sendDocument = (chatId, file) => api.sendDocument(chatId, file);
    }
  }

  // Защита от повторного запуска в тот же день по времени Алматы
  try {
    const lastDigestDate = await getMeta(DIGEST_LAST_DATE_META_KEY);
    if (lastDigestDate?.trim() === todayAlmatyIso) {
      return {
        ok: true,
        alreadySent: true,
        date: todayAlmatyIso,
        message: 'Рассылка за сегодня уже была выполнена',
        отправлено: 0,
        ошибок: 0,
        пропущено: 0,
        staleDays: null,
        notifiedAdmins: 0,
      };
    }
  } catch (error) {
    console.error('Ошибка чтения digest_last_date из meta:', error);
  }

  let lastSyncIso: string | null = null;
  let lastSyncFormatted: string | null = null;
  let digestDays = DEFAULT_DIGEST_DAYS;
  let rawRetryState: string | null = null;

  try {
    const [rawIso, rawFormatted, rawDays, rawRetry] = await Promise.all([
      getMeta('last_sync_iso'),
      getMeta('last_sync'),
      getMeta('digest_days'),
      getMeta(DIGEST_RETRY_STATE_META_KEY),
    ]);
    lastSyncIso = rawIso;
    lastSyncFormatted = rawFormatted;
    digestDays = parseDigestDaysMeta(rawDays);
    rawRetryState = rawRetry;
  } catch (error) {
    console.error('Ошибка чтения настроек meta при запуске рассылки:', error);
  }

  const cutoffIso = addDaysIso(todayAlmatyIso, digestDays);

  const [stockRows, subscriberIds, approvedUserIds] = await Promise.all([
    fetchExpiringStock(cutoffIso),
    fetchSubscribers(),
    fetchApprovedIds(),
  ]);

  // Отсеиваем неподтверждённых и заблокированных подписчиков (админы из ADMIN_IDS допущены всегда)
  const uniqueSubscribers = Array.from(new Set(subscriberIds));
  const eligibleRecipients: number[] = [];
  let skipped = 0;

  for (const subscriberId of uniqueSubscribers) {
    if (
      config.adminIdSet.has(subscriberId) ||
      approvedUserIds.has(subscriberId)
    ) {
      eligibleRecipients.push(subscriberId);
    } else {
      skipped += 1;
    }
  }

  // Готовим отчёт один раз на всю рассылку
  const report = buildDigestReport({
    rows: stockRows,
    digestDays,
    lastSyncFormatted,
    lastSyncIso,
    now,
  });

  let sent = 0;
  let errors = 0;

  for (let i = 0; i < eligibleRecipients.length; i += 1) {
    const chatId = eligibleRecipients[i];
    if (i > 0 && SEND_PAUSE_MS > 0) {
      await sleep(SEND_PAUSE_MS);
    }

    try {
      for (const messageText of report.messages) {
        await sendMessage(chatId, messageText, { parse_mode: 'HTML' });
      }
      if (report.csvBuffer) {
        const csvFile = new InputFile(report.csvBuffer, report.csvFilename);
        await sendDocument(chatId, csvFile);
      }
      sent += 1;
    } catch (error) {
      errors += 1;
      console.error(
        `Ошибка отправки утренней рассылки пользователю ${chatId}:`,
        error,
      );
      if (isTelegramBlockedError(error)) {
        try {
          await removeSubscriber(chatId);
        } catch (unsubError) {
          console.error(
            `Не удалось удалить заблокировавшего бота подписчика ${chatId} из subscribers:`,
            unsubError,
          );
        }
      }
    }
  }

  const priorFailAttempts = parseDigestRetryAttempts(
    rawRetryState,
    todayAlmatyIso,
  );

  // Фиксируем дату рассылки, если рассылка прошла (или подписчиков нет), чтобы исключить дубли в этот день.
  // Если все отправки упали (sent === 0), допускаем до MAX_DAILY_DIGEST_RETRIES попыток за день для ретрая
  // временных сбоев, после чего фиксируем digest_last_date, чтобы исключить бесконечные повторы.
  if (eligibleRecipients.length === 0 || sent > 0) {
    try {
      await setMeta(DIGEST_LAST_DATE_META_KEY, todayAlmatyIso);
      if (priorFailAttempts > 0) {
        await setMeta(DIGEST_RETRY_STATE_META_KEY, '');
      }
    } catch (error) {
      console.error('Не удалось сохранить digest_last_date в meta:', error);
    }
  } else {
    const nextAttempts = priorFailAttempts + 1;
    try {
      await setMeta(
        DIGEST_RETRY_STATE_META_KEY,
        `${todayAlmatyIso}:${nextAttempts}`,
      );
      if (nextAttempts >= MAX_DAILY_DIGEST_RETRIES) {
        console.error(
          `Достигнут лимит (${MAX_DAILY_DIGEST_RETRIES}) неудачных попыток рассылки за ${todayAlmatyIso}; дальнейшие повторы сегодня остановлены.`,
        );
        await setMeta(DIGEST_LAST_DATE_META_KEY, todayAlmatyIso);
      }
    } catch (error) {
      console.error(
        'Не удалось обновить счётчик неудачных попыток рассылки в meta:',
        error,
      );
    }
  }

  let notifiedAdmins = 0;
  if (
    report.staleDays !== null &&
    (eligibleRecipients.length === 0 || sent > 0 || priorFailAttempts === 0)
  ) {
    const reminderText = `Данные не обновлялись ${report.staleDays} дней, пришлите свежий файл`;
    const outcomes = await Promise.allSettled(
      config.adminIds.map(async (adminId) => {
        try {
          await sendMessage(adminId, reminderText);
          return true;
        } catch (error) {
          console.error(
            `Не удалось отправить напоминание об обновлении администратору ${adminId}:`,
            error,
          );
          return false;
        }
      }),
    );

    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled' && outcome.value) {
        notifiedAdmins += 1;
      }
    }
  }

  // Проверка актуальности отчётов ОГФ: если последний отчёт раньше позавчерашнего дня (Asia/Almaty),
  // напоминаем администраторам не чаще раза в день (meta.ogf_last_reminder_date)
  let ogfStaleDays: number | null = null;
  let ogfNotifiedAdmins = 0;
  const fetchLatestOgfDate =
    deps.getLatestOgfReportDate ??
    (deps.getExpiringStock
      ? async () => null
      : async () => (await getLatestOgfReport())?.date_to ?? null);

  try {
    const [latestOgfDateTo, lastOgfReminderDate] = await Promise.all([
      fetchLatestOgfDate(),
      getMeta(OGF_LAST_REMINDER_DATE_META_KEY),
    ]);
    const ogfReminder = evaluateOgfStaleReminder(
      latestOgfDateTo,
      todayAlmatyIso,
    );
    if (ogfReminder) {
      ogfStaleDays = ogfReminder.staleDays;
      if (lastOgfReminderDate?.trim() !== todayAlmatyIso) {
        const outcomes = await Promise.allSettled(
          config.adminIds.map(async (adminId) => {
            try {
              await sendMessage(adminId, ogfReminder.message);
              return true;
            } catch (error) {
              console.error(
                `Не удалось отправить напоминание ОГФ администратору ${adminId}:`,
                error,
              );
              return false;
            }
          }),
        );

        for (const outcome of outcomes) {
          if (outcome.status === 'fulfilled' && outcome.value) {
            ogfNotifiedAdmins += 1;
          }
        }

        if (ogfNotifiedAdmins > 0 || config.adminIds.length === 0) {
          await setMeta(OGF_LAST_REMINDER_DATE_META_KEY, todayAlmatyIso);
        }
      }
    }
  } catch (error) {
    console.error('Ошибка проверки актуальности отчётов ОГФ в cron:', error);
  }

  return {
    ok: true,
    alreadySent: false,
    date: todayAlmatyIso,
    message: 'Утренняя рассылка выполнена',
    отправлено: sent,
    ошибок: errors,
    пропущено: skipped,
    staleDays: report.staleDays,
    notifiedAdmins,
    ogfStaleDays,
    ogfNotifiedAdmins,
  };
}

/**
 * Безопасно отправляет JSON-ответ, работая как с VercelResponse, так и с обычным ServerResponse.
 */
function sendJson(
  res: VercelResponse | ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  if (res.writableEnded) {
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * Извлекает Bearer-токен из заголовка Authorization.
 */
function extractBearerToken(
  headerValue: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) {
    return undefined;
  }

  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : undefined;
}

/**
 * Создаёт HTTP-обработчик Vercel Cron для ежедневной утренней рассылки (/api/cron/digest).
 */
export function createDigestHandler(deps?: DigestDependencies) {
  return async function handler(
    req: VercelRequest,
    res: VercelResponse,
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    try {
      const config = deps?.config ?? getConfig();
      const token = extractBearerToken(req.headers.authorization);

      if (!timingSafeEqualStrings(token, config.cronSecret)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const result = await runDigest({ ...deps, config });
      sendJson(res, 200, result);
    } catch (error) {
      console.error('Ошибка выполнения cron /api/cron/digest:', error);
      sendJson(res, 500, { error: 'Internal Server Error' });
    }
  };
}

export default createDigestHandler();
