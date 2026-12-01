import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Api } from 'grammy';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../../lib/config';
import { getMetaValue } from '../../lib/db';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const STALE_THRESHOLD_MS = 2 * ONE_DAY_MS;

export interface DigestDependencies {
  config?: AppConfig;
  getMeta?: (key: string) => Promise<string | null>;
  sendMessage?: (chatId: number, text: string) => Promise<unknown>;
  now?: () => Date;
}

export interface DigestRunResult {
  ok: true;
  message: string;
  staleDays: number | null;
  notifiedAdmins: number;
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
 * Выполняет утреннюю задачу cron: проверяет актуальность данных (last_sync)
 * и при простое более 2 дней отправляет напоминание всем администраторам.
 */
export async function runDigest(
  deps: DigestDependencies = {},
): Promise<DigestRunResult> {
  const config = deps.config ?? getConfig();
  const getMeta = deps.getMeta ?? ((key) => getMetaValue(key));
  const now = deps.now ? deps.now() : new Date();
  const send =
    deps.sendMessage ??
    (() => {
      const api = new Api(config.botToken);
      return (chatId: number, text: string) => api.sendMessage(chatId, text);
    })();

  let lastSyncIso: string | null = null;
  let lastSyncFormatted: string | null = null;

  try {
    [lastSyncIso, lastSyncFormatted] = await Promise.all([
      getMeta('last_sync_iso'),
      getMeta('last_sync'),
    ]);
  } catch (error) {
    console.error('Ошибка чтения last_sync из meta при запуске cron:', error);
  }

  const lastSyncDate = parseLastSyncTimestamp(lastSyncIso, lastSyncFormatted);
  const staleDays = getStaleDays(lastSyncDate, now);
  let notifiedAdmins = 0;

  if (staleDays !== null) {
    const reminderText = `Данные не обновлялись ${staleDays} дней, пришлите свежий файл`;
    const outcomes = await Promise.allSettled(
      config.adminIds.map(async (adminId) => {
        try {
          await send(adminId, reminderText);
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

  return {
    ok: true,
    message: 'Утренняя проверка выполнена',
    staleDays,
    notifiedAdmins,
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
