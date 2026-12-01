import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getConfig, timingSafeEqualStrings } from '../../lib/config';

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
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const config = getConfig();
    const token = extractBearerToken(req.headers.authorization);

    if (!timingSafeEqualStrings(token, config.cronSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    res.status(200).json({
      ok: true,
      message: 'Заглушка утренней рассылки выполнена',
    });
  } catch (error) {
    console.error('Ошибка выполнения cron /api/cron/digest:', error);
    if (!res.writableEnded) {
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
}
