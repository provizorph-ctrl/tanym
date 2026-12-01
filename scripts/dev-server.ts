import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import botHandler from '../api/bot';
import digestHandler from '../api/cron/digest';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ

/**
 * Читает тело запроса с ограничением по размеру и парсит JSON при наличии.
 */
async function readRequestBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return undefined;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return undefined;
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  const contentType = req.headers['content-type'] ?? '';
  if (contentType.includes('application/json')) {
    return JSON.parse(raw);
  }
  return raw;
}

/**
 * Оборачивает Node ServerResponse в совместимый с VercelResponse объект.
 */
function toVercelResponse(res: ServerResponse): VercelResponse {
  const vercelRes = res as VercelResponse;

  vercelRes.status = (statusCode: number) => {
    res.statusCode = statusCode;
    return vercelRes;
  };

  vercelRes.json = (body: unknown) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(body));
    return vercelRes;
  };

  vercelRes.send = (body: unknown) => {
    if (typeof body === 'object' && body !== null && !Buffer.isBuffer(body)) {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(body));
      return vercelRes;
    }
    res.end(body);
    return vercelRes;
  };

  return vercelRes;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/' || pathname === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          ok: true,
          service: 'pharmacy-telegram-bot',
          endpoints: ['/api/bot', '/api/cron/digest'],
        }),
      );
      return;
    }

    const body = await readRequestBody(req);
    const vercelReq = Object.assign(req, {
      body,
      query: Object.fromEntries(url.searchParams.entries()),
      cookies: {},
    }) as unknown as VercelRequest;
    const vercelRes = toVercelResponse(res);

    if (pathname === '/api/bot') {
      await botHandler(vercelReq, vercelRes);
      return;
    }

    if (pathname === '/api/cron/digest') {
      await digestHandler(vercelReq, vercelRes);
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Not Found' }));
  } catch (error) {
    console.error('Ошибка локального сервера разработки:', error);
    if (!res.writableEnded) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Локальный сервер бота запущен на http://${HOST}:${PORT}`);
});
