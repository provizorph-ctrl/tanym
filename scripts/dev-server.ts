import { realpathSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import botHandler from '../api/bot';
import digestHandler from '../api/cron/digest';

const PORT = Number(process.env.PORT) || 3000;
// Слушаем только loopback 127.0.0.1 при локальном запуске; на Vercel .listen() не вызывается.
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ

/**
 * Читает тело запроса с ограничением по размеру и парсит JSON при наличии.
 */
async function readRequestBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'] ?? '';
  const preParsed = (req as unknown as { body?: unknown }).body;
  if (preParsed !== undefined) {
    if (Buffer.isBuffer(preParsed)) {
      const raw = preParsed.toString('utf8');
      if (!raw) {
        return undefined;
      }
      if (contentType.includes('application/json') || raw.trimStart().startsWith('{')) {
        return JSON.parse(raw);
      }
      return raw;
    }
    return preParsed;
  }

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
  if (contentType.includes('application/json')) {
    return JSON.parse(raw);
  }
  return raw;
}

/**
 * Создаёт совместимый с VercelRequest объект поверх IncomingMessage,
 * не мутируя исходный req (защита от read-only getter свойств в рантайме Vercel).
 */
function toVercelRequest(
  req: IncomingMessage,
  body: unknown,
  url: URL,
): VercelRequest {
  const existingCookies = (req as unknown as { cookies?: unknown }).cookies;
  const wrapped = Object.create(req) as VercelRequest;
  Object.defineProperties(wrapped, {
    body: {
      value: body,
      writable: true,
      enumerable: true,
      configurable: true,
    },
    query: {
      value: Object.fromEntries(url.searchParams.entries()),
      writable: true,
      enumerable: true,
      configurable: true,
    },
    cookies: {
      value:
        existingCookies && typeof existingCookies === 'object'
          ? existingCookies
          : {},
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });
  return wrapped;
}

/**
 * Оборачивает Node ServerResponse в совместимый с VercelResponse объект.
 */
function toVercelResponse(res: ServerResponse): VercelResponse {
  const vercelRes = res as VercelResponse;

  if (typeof vercelRes.status !== 'function') {
    vercelRes.status = (statusCode: number) => {
      res.statusCode = statusCode;
      return vercelRes;
    };
  }

  if (typeof vercelRes.json !== 'function') {
    vercelRes.json = (body: unknown) => {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(body));
      return vercelRes;
    };
  }

  if (typeof vercelRes.send !== 'function') {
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
  }

  return vercelRes;
}

/**
 * Единый HTTP-обработчик для Vercel (@vercel/backends) и локального сервера разработки.
 */
export async function requestListener(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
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
    const vercelReq = toVercelRequest(req, body, url);
    const vercelRes = toVercelResponse(res);

    if (pathname === '/api/bot' || pathname === '/api/bot/') {
      await botHandler(vercelReq, vercelRes);
      return;
    }

    if (pathname === '/api/cron/digest' || pathname === '/api/cron/digest/') {
      await digestHandler(vercelReq, vercelRes);
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Not Found' }));
  } catch (error) {
    console.error('Ошибка обработки HTTP-запроса:', error);
    if (!res.writableEnded) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }
}

/**
 * Проверяет, запущен ли указанный модуль напрямую как CLI-скрипт (а не импортирован сборщиком или тестами).
 */
export function isExecutedDirectly(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/**
 * Запускает локальный HTTP-сервер разработки на 127.0.0.1:PORT.
 */
export function startLocalServer(): http.Server {
  const server = http.createServer(requestListener);
  server.listen(PORT, HOST, () => {
    console.log(`Локальный сервер бота запущен на http://${HOST}:${PORT}`);
  });
  return server;
}

// На Vercel экспортируем requestListener без вызова .listen(),
// а при локальном запуске (npm run dev) слушаем порт 3000.
if (
  !process.env.VERCEL &&
  !process.env.NODE_TEST_CONTEXT &&
  isExecutedDirectly(import.meta.url)
) {
  startLocalServer();
}

export default requestListener;
