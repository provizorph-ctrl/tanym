import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getConfig, timingSafeEqualStrings } from '../../lib/config';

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
 * Заглушка Vercel Cron для ежедневной утренней рассылки (/api/cron/digest).
 * Проверяет заголовок Authorization: Bearer <CRON_SECRET>.
 */
export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }

  try {
    const config = getConfig();
    const token = extractBearerToken(req.headers.authorization);

    if (!timingSafeEqualStrings(token, config.cronSecret)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      message: 'Заглушка утренней рассылки выполнена',
    });
  } catch (error) {
    console.error('Ошибка выполнения cron /api/cron/digest:', error);
    sendJson(res, 500, { error: 'Internal Server Error' });
  }
}
