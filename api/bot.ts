import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Bot, type Context } from 'grammy';
import type { Update } from 'grammy/types';
import { registerAccessControl, type AccessDependencies } from '../lib/access';
import {
  buildHelpText,
  buildStartText,
  createMainKeyboard,
  KEYBOARD_BUTTONS,
} from '../lib/botProfile';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../lib/config';
import {
  subscribeUser,
  toggleSubscriber,
  unsubscribeUser,
} from '../lib/db';

const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ

/**
 * Хранилище подписок на утреннюю рассылку (изолировано для тестирования).
 */
export interface SubscriptionStore {
  subscribeUser(telegramId: number): Promise<void>;
  unsubscribeUser(telegramId: number): Promise<void>;
  toggleSubscriber(telegramId: number): Promise<boolean>;
}

export interface BotDependencies {
  subscriptions?: SubscriptionStore;
}

const defaultSubscriptionStore: SubscriptionStore = {
  subscribeUser: (telegramId) => subscribeUser(telegramId),
  unsubscribeUser: (telegramId) => unsubscribeUser(telegramId),
  toggleSubscriber: (telegramId) => toggleSubscriber(telegramId),
};

/**
 * Создаёт и настраивает экземпляр grammY-бота с системой доступа,
 * постоянной клавиатурой, базовыми командами и глобальным обработчиком ошибок.
 */
export function createBot(
  config: AppConfig = getConfig(),
  accessDeps?: AccessDependencies,
  botDeps?: BotDependencies,
): Bot {
  const bot = new Bot(config.botToken);
  const subscriptions = botDeps?.subscriptions ?? defaultSubscriptionStore;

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

  // Подключаем систему контроля доступа и админские команды (/users, /pending, /block, /unblock, /refresh)
  registerAccessControl(bot, {
    getConfig: () => config,
    ...accessDeps,
  });

  // Команда /start для одобренных пользователей и администраторов
  bot.command('start', async (ctx: Context) => {
    await ctx.reply(buildStartText(), {
      reply_markup: createMainKeyboard(),
    });
  });

  // Команда /help со справкой (для администраторов дополнительно показываем админ-команды)
  bot.command('help', async (ctx: Context) => {
    const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
    await ctx.reply(buildHelpText(isAdmin), {
      reply_markup: createMainKeyboard(),
    });
  });

  // Команда /subscribe — включение утренней рассылки
  bot.command('subscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    await subscriptions.subscribeUser(ctx.from.id);
    await ctx.reply(
      'Вы подписались на утреннюю рассылку препаратов с истекающим сроком годности.',
    );
  });

  // Команда /unsubscribe — отключение утренней рассылки
  bot.command('unsubscribe', async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    await subscriptions.unsubscribeUser(ctx.from.id);
    await ctx.reply('Вы отписались от утренней рассылки.');
  });

  // Команда /ping для проверки состояния бота
  bot.command('ping', async (ctx: Context) => {
    await ctx.reply('бот работает');
  });

  // Обработка кнопок постоянной клавиатуры (доступна только одобренным и админам)
  bot.hears(KEYBOARD_BUTTONS.search, async (ctx: Context) => {
    await ctx.reply('Напишите название препарата, который хотите найти.');
  });

  bot.hears(KEYBOARD_BUTTONS.expiring, async (ctx: Context) => {
    await ctx.reply('Раздел в разработке');
  });

  bot.hears(KEYBOARD_BUTTONS.subscribe, async (ctx: Context) => {
    if (!ctx.from) {
      return;
    }
    const isNowSubscribed = await subscriptions.toggleSubscriber(ctx.from.id);
    const statusText = isNowSubscribed
      ? 'Подписка включена: вы будете получать утреннюю рассылку по препаратам с истекающим сроком годности.'
      : 'Подписка отключена: вы больше не будете получать утреннюю рассылку.';
    await ctx.reply(statusText);
  });

  bot.hears(KEYBOARD_BUTTONS.help, async (ctx: Context) => {
    const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
    await ctx.reply(buildHelpText(isAdmin), {
      reply_markup: createMainKeyboard(),
    });
  });

  // Заглушка для прочих сообщений от одобренных пользователей (поиск добавляется на следующем этапе)
  bot.on('message', async (ctx: Context) => {
    await ctx.reply(
      'Модуль поиска по базе аптеки пока не подключён. Используйте /help для справки или /ping для проверки.',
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
