import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Bot, type Context } from 'grammy';
import type { Update } from 'grammy/types';
import { registerAccessControl, type AccessDependencies } from '../lib/access';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../lib/config';

const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ

/**
 * Создаёт и настраивает экземпляр grammY-бота с системой доступа,
 * базовыми командами и глобальным обработчиком ошибок.
 */
export function createBot(
  config: AppConfig = getConfig(),
  accessDeps?: AccessDependencies,
): Bot {
  const bot = new Bot(config.botToken);

  // Глобальный перехватчик ошибок: бот не падает, пишет ошибку в лог
  // и отвечает пользователю нейтральным сообщением
  bot.catch(async (err) => {
    console.error(
      `Ошибка обработки обновления Telegram (update_id=${err.ctx.update.update_id}):`,
      err.error,
    );

    try {
      if (err.ctx.callbackQuery) {
        await err.ctx
          .answerCallbackQuery({
            text: 'Произошла внутренняя ошибка. Попробуйте позже.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      if (err.ctx.chat) {
        await err.ctx
          .reply('Произошла внутренняя ошибка. Попробуйте позже.')
          .catch(() => {});
      }
    } catch (replyError) {
      console.error('Не удалось отправить сообщение об ошибке пользователю:', replyError);
    }
  });

  // Подключаем систему контроля доступа и админские команды
  registerAccessControl(bot, {
    getConfig: () => config,
    ...accessDeps,
  });

  // Команда /start для одобренных пользователей и администраторов
  bot.command('start', async (ctx: Context) => {
    const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
    const lines = [
      'Добро пожаловать в бот-справочник аптеки!',
      '',
      'Доступные команды:',
      '/start — приветствие и справка',
      '/ping — проверка работоспособности бота',
    ];

    if (isAdmin) {
      lines.push(
        '',
        'Команды администратора:',
        '/users — список одобренных пользователей',
        '/pending — список ожидающих заявок',
        '/block ID — заблокировать пользователя по Telegram ID',
        '/unblock ID — разблокировать и одобрить пользователя по Telegram ID',
      );
    }

    await ctx.reply(lines.join('\n'));
  });

  // Команда /ping для проверки состояния бота
  bot.command('ping', async (ctx: Context) => {
    await ctx.reply('бот работает');
  });

  // Заглушка для прочих сообщений от одобренных пользователей (поиск добавляется на следующем этапе)
  bot.on('message', async (ctx: Context) => {
    await ctx.reply(
      'Модуль поиска по базе аптеки пока не подключён. Используйте /start для справки или /ping для проверки.',
    );
  });

  return bot;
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
 * Читает и парсит JSON-обновление Telegram из req.body либо напрямую из потока запроса.
 */
async function parseUpdateBody(req: VercelRequest): Promise<Update | null> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      const parsed = JSON.parse(req.body) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
    }
    if (typeof req.body === 'object') {
      return req.body as Update;
    }
    return null;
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
    return null;
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
}

let cachedBot: Bot | null = null;
let botInitPromise: Promise<void> | null = null;

/**
 * Возвращает инициализированный экземпляр бота (кешируется между вызовами).
 */
async function getInitializedBot(config: AppConfig): Promise<Bot> {
  if (!cachedBot) {
    cachedBot = createBot(config);
  }
  if (!botInitPromise) {
    botInitPromise = cachedBot.init().catch((error) => {
      // При временной ошибке сети сбрасываем promise, чтобы следующий запрос мог повторить init()
      botInitPromise = null;
      throw error;
    });
  }
  await botInitPromise;
  return cachedBot;
}

/**
 * HTTP-обработчик Vercel Function для webhook Telegram (/api/bot).
 */
export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }

  try {
    const config = getConfig();

    // Проверяем заголовок секрета Telegram до инициализации и обработки обновления
    const rawHeader = req.headers['x-telegram-bot-api-secret-token'];
    const actualSecret = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (!timingSafeEqualStrings(actualSecret, config.telegramWebhookSecret)) {
      console.warn(
        'Отклонён запрос /api/bot: неверный или отсутствует заголовок X-Telegram-Bot-Api-Secret-Token',
      );
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    let update: Update | null = null;
    try {
      update = await parseUpdateBody(req);
    } catch (parseError) {
      console.error('Ошибка разбора тела запроса /api/bot:', parseError);
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    if (!update || typeof update.update_id !== 'number') {
      sendJson(res, 400, { error: 'Invalid Telegram update payload' });
      return;
    }

    const bot = await getInitializedBot(config);
    await bot.handleUpdate(update);

    sendJson(res, 200, { ok: true });
  } catch (error) {
    console.error('Критическая ошибка в webhook /api/bot:', error);
    sendJson(res, 500, { error: 'Internal Server Error' });
  }
}
