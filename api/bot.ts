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
  formatSafeDbErrorForAdmin,
  replaceStock,
  subscribeUser,
  toggleSubscriber,
  unsubscribeUser,
  type ReplaceStockResult,
} from '../lib/db';
import {
  formatStockUploadReport,
  parseStockFile,
  StockImportError,
  type StockRowInput,
} from '../lib/stockImport';

const MAX_BODY_BYTES = 1024 * 1024; // 1 МБ для JSON webhook
const MAX_STOCK_FILE_BYTES = 20 * 1024 * 1024; // 20 МБ для файлов остатков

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
  replaceStock?: (params: {
    rows: StockRowInput[];
    uploadedBy: number;
    force?: boolean;
  }) => Promise<ReplaceStockResult>;
  downloadDocument?: (ctx: Context, fileId: string) => Promise<Buffer>;
}

const defaultSubscriptionStore: SubscriptionStore = {
  subscribeUser: (telegramId) => subscribeUser(telegramId),
  unsubscribeUser: (telegramId) => unsubscribeUser(telegramId),
  toggleSubscriber: (telegramId) => toggleSubscriber(telegramId),
};

/**
 * Скачивает документ из Telegram Bot API с проверкой размера до 20 МБ.
 */
async function downloadTelegramDocument(
  ctx: Context,
  fileId: string,
  botToken: string,
): Promise<Buffer> {
  const fileInfo = await ctx.api.getFile(fileId);
  if (!fileInfo.file_path) {
    throw new Error('Telegram не вернул путь к файлу.');
  }
  if (fileInfo.file_size && fileInfo.file_size > MAX_STOCK_FILE_BYTES) {
    throw new StockImportError('Файл превышает допустимый размер 20 МБ.');
  }

  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.file_path}`;
  let response: Response;
  try {
    response = await fetch(downloadUrl, {
      signal: AbortSignal.timeout(25_000),
    });
  } catch (networkError) {
    const reason =
      networkError instanceof Error ? networkError.message : 'network error';
    throw new Error(`Сетевая ошибка скачивания файла из Telegram: ${reason}`);
  }
  if (!response.ok) {
    throw new Error(`Ошибка скачивания файла из Telegram: HTTP ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_STOCK_FILE_BYTES) {
    throw new StockImportError('Файл превышает допустимый размер 20 МБ.');
  }
  return Buffer.from(arrayBuffer);
}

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
  const saveStock = botDeps?.replaceStock ?? ((params) => replaceStock(params));
  const fetchDocument =
    botDeps?.downloadDocument ??
    ((ctx, fileId) => downloadTelegramDocument(ctx, fileId, config.botToken));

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

  // Загрузка остатков файлом (.csv или .json до 20 МБ) — только для администраторов
  bot.on('message:document', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Нет прав на загрузку данных');
      return;
    }

    const doc = ctx.message?.document;
    if (!doc) {
      return;
    }

    const fileName = doc.file_name ?? '';
    const lowerName = fileName.trim().toLowerCase();
    const isSupportedExt =
      lowerName.endsWith('.csv') || lowerName.endsWith('.json');
    if (!isSupportedExt) {
      await ctx.reply(
        'Загрузка отклонена: поддерживаются только файлы с расширением .csv или .json.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    if (doc.file_size && doc.file_size > MAX_STOCK_FILE_BYTES) {
      await ctx.reply(
        'Загрузка отклонена: размер файла превышает 20 МБ.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    const caption = ctx.message?.caption?.trim() ?? '';
    const force = /\bforce\b/i.test(caption);

    let fileBuffer: Buffer;
    try {
      fileBuffer = await fetchDocument(ctx, doc.file_id);
    } catch (error) {
      if (error instanceof StockImportError) {
        await ctx.reply(
          `Загрузка отклонена: ${error.message}\nСтарые данные остаются без изменений.`,
        );
        return;
      }
      console.error('Ошибка скачивания документа остатков из Telegram:', error);
      await ctx.reply(
        'Не удалось скачать файл из Telegram. Попробуйте отправить его повторно.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    let report;
    try {
      report = parseStockFile(fileBuffer, fileName, doc.mime_type);
    } catch (error) {
      if (error instanceof StockImportError) {
        await ctx.reply(
          `Загрузка отклонена: ${error.message}\nСтарые данные остаются без изменений.`,
        );
        return;
      }
      console.error('Непредвиденная ошибка разбора файла остатков:', error);
      await ctx.reply(
        'Не удалось обработать файл остатков. Проверьте формат файла.\nСтарые данные остаются без изменений.',
      );
      return;
    }

    if (report.rows.length === 0) {
      await ctx.reply(
        `Загрузка отклонена: в файле не осталось ни одной позиции с остатком > 0 (строк в файле: ${report.totalSourceRows}, пропущено с ошибками: ${report.skippedCount}, с остатком <= 0: ${report.zeroOrNegativeItems.length}).\nСтарые данные остаются без изменений.`,
      );
      return;
    }

    try {
      const dbResult = await saveStock({
        rows: report.rows,
        uploadedBy: ctx.from.id,
        force,
      });

      const reportText = formatStockUploadReport(report, {
        previousCount: dbResult.previous_count,
        newCount: dbResult.new_count,
        lastSync: dbResult.last_sync,
      });
      await ctx.reply(reportText);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/DROP_PROTECTION/i.test(msg)) {
        await ctx.reply(
          `Загрузка отклонена: новых позиций (${report.rows.length}) меньше 50% от текущего количества в базе.\n` +
            'Чтобы заменить данные принудительно, отправьте файл заново с подписью (caption) force.\n' +
            'Старые данные остаются без изменений.',
        );
        return;
      }
      if (/EMPTY_STOCK/i.test(msg)) {
        await ctx.reply(
          'Загрузка отклонена: файл не содержит строк для обновления.\nСтарые данные остаются без изменений.',
        );
        return;
      }

      console.error('Ошибка записи остатков в Supabase (replace_stock):', error);
      const safeDetail = formatSafeDbErrorForAdmin(error, [
        config.botToken,
        config.supabaseServiceRoleKey,
        config.telegramWebhookSecret,
        config.cronSecret,
      ]);
      await ctx.reply(
        `Произошла ошибка при сохранении остатков в базу данных. Старые данные остаются без изменений.\n\n${safeDetail}`,
      );
    }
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
    if (Buffer.isBuffer(req.body)) {
      const raw = req.body.toString('utf8').trim();
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
    }
    if (typeof req.body === 'string') {
      const trimmed = req.body.trim();
      if (!trimmed) {
        return null;
      }
      const parsed = JSON.parse(trimmed) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Update) : null;
    }
    if (typeof req.body === 'object') {
      return req.body as Update;
    }
    return null;
  }

  if ((req as unknown as { readableEnded?: boolean }).readableEnded) {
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

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return null;
  }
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
