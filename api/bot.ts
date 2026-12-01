import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Bot, webhookCallback, type Context } from 'grammy';
import { registerAccessControl, type AccessDependencies } from '../lib/access';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../lib/config';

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
 * Адаптер Vercel Serverless Functions (req.body уже распарсен платформой) для grammY webhookCallback.
 */
function vercelWebhookAdapter(req: VercelRequest, res: VercelResponse) {
  const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
  const parsedBody =
    typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

  return {
    update: parsedBody,
    header: Array.isArray(secretHeader) ? secretHeader[0] : secretHeader,
    end: () => {
      if (!res.writableEnded) {
        res.status(200).end();
      }
    },
    respond: (json: string) => {
      if (!res.writableEnded) {
        res.status(200).setHeader('Content-Type', 'application/json').send(json);
      }
    },
    unauthorized: () => {
      if (!res.writableEnded) {
        res.status(401).json({ error: 'Unauthorized' });
      }
    },
  };
}

let cachedBot: Bot | null = null;
let cachedHandler:
  | ((req: VercelRequest, res: VercelResponse) => Promise<void>)
  | null = null;

/**
 * Ленивая инициализация бота и webhook-обработчика,
 * чтобы ошибки конфигурации корректно логировались внутри try/catch.
 */
function getWebhookHandler(): (
  req: VercelRequest,
  res: VercelResponse,
) => Promise<void> {
  if (!cachedBot || !cachedHandler) {
    const config = getConfig();
    cachedBot = createBot(config);
    const cb = webhookCallback(cachedBot, vercelWebhookAdapter, {
      secretToken: config.telegramWebhookSecret,
    });
    const handlerFn = async (
      req: VercelRequest,
      res: VercelResponse,
    ): Promise<void> => {
      await cb(req, res);
    };
    cachedHandler = handlerFn;
    return handlerFn;
  }
  return cachedHandler;
}

/**
 * HTTP-обработчик Vercel Function для webhook Telegram (/api/bot).
 */
export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const config = getConfig();

    // Проверяем заголовок секрета Telegram до инициализации и обработки обновления
    const rawHeader = req.headers['x-telegram-bot-api-secret-token'];
    const actualSecret = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (!timingSafeEqualStrings(actualSecret, config.telegramWebhookSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!req.body || (typeof req.body !== 'object' && typeof req.body !== 'string')) {
      res.status(400).json({ error: 'Invalid request body' });
      return;
    }

    const webhookHandler = getWebhookHandler();
    await webhookHandler(req, res);
  } catch (error) {
    console.error('Критическая ошибка в webhook /api/bot:', error);
    if (!res.writableEnded) {
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
}
