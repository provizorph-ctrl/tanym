import type { ServerResponse } from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Bot, InputFile, type Context } from 'grammy';
import type { Update } from 'grammy/types';
import { registerAccessControl, type AccessDependencies } from '../lib/access';
import {
  buildHelpText,
  buildStartText,
  createMainKeyboard,
  matchKeyboardButtonAction,
  type KeyboardButtonAction,
} from '../lib/botProfile';
import { getConfig, timingSafeEqualStrings, type AppConfig } from '../lib/config';
import {
  formatSafeDbErrorForAdmin,
  getDigestDays,
  getExpiringStockRows,
  getMetaValue,
  getStockCardRows,
  getUserState,
  replaceStock,
  saveUserState,
  searchStockItems,
  setMetaValue,
  subscribeUser,
  toggleSubscriber,
  unsubscribeUser,
  type ReplaceStockResult,
  type SearchItemsPage,
  type StockSeriesEntry,
  type UserSearchState,
} from '../lib/db';
import {
  addDaysIso,
  buildDigestReport,
  DIGEST_MAX_DAYS,
  DIGEST_MIN_DAYS,
  parseSetDaysArg,
} from '../lib/digest';
import {
  formatStockUploadReport,
  parseStockFile,
  StockImportError,
  type StockRowInput,
} from '../lib/stockImport';
import {
  formatItemCardView,
  formatSearchResultsView,
  getAlmatyTodayIso,
  SEARCH_PAGE_SIZE,
} from '../lib/stockSearch';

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

export interface SearchStore {
  searchItems(params: {
    query: string;
    limit?: number;
    offset?: number;
  }): Promise<SearchItemsPage>;
  getCardRows(itemKey: string): Promise<StockSeriesEntry[]>;
  getUserState(telegramId: number): Promise<UserSearchState | null>;
  saveUserState(params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  }): Promise<void>;
  getLastSync(): Promise<string | null>;
  getDigestDays(): Promise<number>;
}

export interface DigestBotStore {
  getExpiringStockRows(cutoffIsoDate: string): Promise<StockSeriesEntry[]>;
  getDigestDays(): Promise<number>;
  setDigestDays(days: number): Promise<void>;
  getLastSync(): Promise<string | null>;
  getLastSyncIso(): Promise<string | null>;
}

export interface BotDependencies {
  subscriptions?: SubscriptionStore;
  search?: SearchStore;
  digest?: DigestBotStore;
  now?: () => Date;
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

const defaultSearchStore: SearchStore = {
  searchItems: (params) => searchStockItems(params),
  getCardRows: (itemKey) => getStockCardRows(itemKey),
  getUserState: (telegramId) => getUserState(telegramId),
  saveUserState: (params) => saveUserState(params),
  getLastSync: () => getMetaValue('last_sync'),
  getDigestDays: () => getDigestDays(),
};

const defaultDigestStore: DigestBotStore = {
  getExpiringStockRows: (cutoffIsoDate) => getExpiringStockRows(cutoffIsoDate),
  getDigestDays: () => getDigestDays(),
  setDigestDays: (days) => setMetaValue('digest_days', String(days)),
  getLastSync: () => getMetaValue('last_sync'),
  getLastSyncIso: () => getMetaValue('last_sync_iso'),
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
  const searchStore = botDeps?.search ?? defaultSearchStore;
  const digestStore = botDeps?.digest ?? defaultDigestStore;
  const getNow = botDeps?.now ?? (() => new Date());
  const saveStock = botDeps?.replaceStock ?? ((params) => replaceStock(params));
  const fetchDocument =
    botDeps?.downloadDocument ??
    ((ctx, fileId) => downloadTelegramDocument(ctx, fileId, config.botToken));

  /**
   * Формирует и отправляет отчёт по истекающим срокам в чат инициатора запроса.
   */
  async function replyWithExpiringDigest(
    ctx: Context,
    options?: { withMainKeyboard?: boolean },
  ): Promise<void> {
    const now = getNow();
    const [digestDays, lastSyncFormatted, lastSyncIso] = await Promise.all([
      digestStore.getDigestDays(),
      digestStore.getLastSync(),
      digestStore.getLastSyncIso(),
    ]);
    const todayAlmatyIso = getAlmatyTodayIso(now);
    const cutoffIso = addDaysIso(todayAlmatyIso, digestDays);
    const rows = await digestStore.getExpiringStockRows(cutoffIso);

    const report = buildDigestReport({
      rows,
      digestDays,
      lastSyncFormatted,
      lastSyncIso,
      now,
    });

    const mainKeyboard = options?.withMainKeyboard
      ? createMainKeyboard()
      : undefined;

    for (let i = 0; i < report.messages.length; i += 1) {
      const isLastTextMessage = i === report.messages.length - 1;
      const attachKeyboardHere = Boolean(
        mainKeyboard && isLastTextMessage && !report.csvBuffer,
      );
      await ctx.reply(report.messages[i], {
        parse_mode: 'HTML',
        ...(attachKeyboardHere ? { reply_markup: mainKeyboard } : {}),
      });
    }
    if (report.csvBuffer) {
      await ctx.replyWithDocument(
        new InputFile(report.csvBuffer, report.csvFilename),
        mainKeyboard ? { reply_markup: mainKeyboard } : undefined,
      );
    }
  }

  /**
   * Обрабатывает нажатия кнопок постоянной клавиатуры (актуальных и устаревших)
   * и отправляет в ответ актуальную двухкнопочную клавиатуру для замены старой.
   */
  async function handleKeyboardButtonAction(
    ctx: Context,
    action: KeyboardButtonAction,
  ): Promise<void> {
    const mainKeyboard = createMainKeyboard();

    switch (action) {
      case 'search': {
        await ctx.reply(
          'Напишите название препарата, номер серии или код из 1С (минимум 2 символа).',
          { reply_markup: mainKeyboard },
        );
        return;
      }

      case 'expiring': {
        try {
          await replyWithExpiringDigest(ctx, { withMainKeyboard: true });
        } catch (error) {
          console.error(
            'Ошибка формирования отчёта по кнопке «Скоро истекают»:',
            error,
          );
          await ctx.reply(
            'Не удалось сформировать отчёт по срокам годности. Попробуйте позже.',
            { reply_markup: mainKeyboard },
          );
        }
        return;
      }

      case 'subscribe': {
        if (!ctx.from) {
          return;
        }
        try {
          // Устаревшая кнопка «🔔 Подписка» переключает подписку и сообщает текущий статус
          const isSubscribed = await subscriptions.toggleSubscriber(ctx.from.id);
          const statusText = isSubscribed
            ? 'Вы подписались на утреннюю рассылку препаратов с истекающим сроком годности.'
            : 'Вы отписались от утренней рассылки.';
          await ctx.reply(statusText, { reply_markup: mainKeyboard });
        } catch (error) {
          console.error(
            'Ошибка переключения подписки по кнопке «Подписка»:',
            error,
          );
          await ctx.reply(
            'Не удалось изменить статус подписки. Попробуйте позже.',
            { reply_markup: mainKeyboard },
          );
        }
        return;
      }

      case 'help': {
        const isAdmin = Boolean(ctx.from && config.adminIdSet.has(ctx.from.id));
        await ctx.reply(buildHelpText(isAdmin), {
          reply_markup: mainKeyboard,
        });
        return;
      }
    }
  }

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

  // Команда /expiring — ручной запрос отчёта по истекающим срокам
  bot.command('expiring', async (ctx: Context) => {
    try {
      await replyWithExpiringDigest(ctx);
    } catch (error) {
      console.error('Ошибка формирования отчёта /expiring:', error);
      await ctx.reply(
        'Не удалось сформировать отчёт по срокам годности. Попробуйте позже.',
      );
    }
  });

  // Команда админа /digest_test — тестовый отчёт только для админа без изменения digest_last_date
  bot.command('digest_test', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }
    try {
      await replyWithExpiringDigest(ctx);
    } catch (error) {
      console.error('Ошибка выполнения /digest_test:', error);
      await ctx.reply(
        'Не удалось сформировать тестовый отчёт. Попробуйте позже.',
      );
    }
  });

  // Команда админа /setdays N — настройка порога digest_days (от 7 до 365 дней)
  bot.command('setdays', async (ctx: Context) => {
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return;
    }

    const days = parseSetDaysArg(ctx.message?.text);
    if (days === null) {
      await ctx.reply(
        `Укажите целое число дней от ${DIGEST_MIN_DAYS} до ${DIGEST_MAX_DAYS}. Пример: /setdays 90`,
      );
      return;
    }

    try {
      await digestStore.setDigestDays(days);
      await ctx.reply(`Порог контроля сроков годности обновлён: ${days} дн.`);
    } catch (error) {
      console.error('Ошибка сохранения digest_days (/setdays):', error);
      await ctx.reply('Не удалось сохранить настройку. Попробуйте позже.');
    }
  });

  // Кнопки постоянной клавиатуры обрабатываются ниже в message:text до логики поиска
  // (через matchKeyboardButtonAction), включая устаревшие кнопки «🔔 Подписка» и «ℹ️ Помощь».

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

  // Листание страниц результатов и возврат к списку: p:<номер страницы>
  bot.callbackQuery(/^p:(\d+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }

    const requestedPage = Number(ctx.match[1]);
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      await ctx.answerCallbackQuery({ text: 'Некорректный номер страницы.' }).catch(() => {});
      return;
    }

    try {
      const userState = await searchStore.getUserState(ctx.from.id);
      const savedQuery = userState?.last_query?.trim();
      if (!savedQuery) {
        await ctx
          .answerCallbackQuery({
            text: 'История поиска не найдена. Отправьте новый запрос в чат.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      let actualPage = requestedPage;
      let [pageData, digestDays] = await Promise.all([
        searchStore.searchItems({
          query: savedQuery,
          limit: SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * SEARCH_PAGE_SIZE,
        }),
        searchStore.getDigestDays(),
      ]);

      if (pageData.totalCount === 0) {
        await searchStore.saveUserState({
          telegramId: ctx.from.id,
          lastQuery: savedQuery,
          lastPage: 1,
        });
        const emptyText = `Ничего не найдено по запросу «${savedQuery}». Попробуйте часть названия, номер серии или код.`;
        await ctx.editMessageText(emptyText).catch(async () => {
          await ctx.reply(emptyText);
        });
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      const totalPages = Math.max(
        1,
        Math.ceil(pageData.totalCount / SEARCH_PAGE_SIZE),
      );
      if (actualPage > totalPages) {
        actualPage = totalPages;
        pageData = await searchStore.searchItems({
          query: savedQuery,
          limit: SEARCH_PAGE_SIZE,
          offset: (actualPage - 1) * SEARCH_PAGE_SIZE,
        });
      }

      await searchStore.saveUserState({
        telegramId: ctx.from.id,
        lastQuery: savedQuery,
        lastPage: actualPage,
      });

      const view = formatSearchResultsView({
        query: savedQuery,
        items: pageData.items,
        page: actualPage,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
        digestDays,
        now: getNow(),
      });

      try {
        await ctx.editMessageText(view.text, {
          reply_markup: view.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(view.text, {
            reply_markup: view.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка пагинации поиска (callback p:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Произошла ошибка при загрузке результатов. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Индикатор текущей страницы («Стр. X/Y») не выполняет перехода, но закрывает спиннер Telegram
  bot.callbackQuery('noop', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
  });

  // Открытие карточки препарата по коду: i:<code>
  bot.callbackQuery(/^i:(.+)$/, async (ctx) => {
    if (!ctx.from) {
      return;
    }

    const itemKey = ctx.match[1];
    try {
      const [seriesRows, userState, lastSync, digestDays] = await Promise.all([
        searchStore.getCardRows(itemKey),
        searchStore.getUserState(ctx.from.id),
        searchStore.getLastSync(),
        searchStore.getDigestDays(),
      ]);

      if (seriesRows.length === 0) {
        await ctx
          .answerCallbackQuery({
            text: 'Позиция не найдена или остатки по ней закончились.',
            show_alert: true,
          })
          .catch(() => {});
        return;
      }

      const backToPage =
        userState?.last_page && userState.last_page >= 1
          ? userState.last_page
          : 1;

      const card = formatItemCardView({
        nomenclature: seriesRows[0].nomenclature,
        code: seriesRows[0].code,
        seriesRows,
        lastSync,
        digestDays,
        showPrices: config.showPrices,
        backToPage,
        now: getNow(),
      });

      try {
        await ctx.editMessageText(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
      } catch (editError) {
        const msg = editError instanceof Error ? editError.message : '';
        if (!/message is not modified/i.test(msg)) {
          await ctx.reply(card.text, {
            reply_markup: card.replyMarkup,
            parse_mode: 'HTML',
          });
        }
      }

      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error('Ошибка открытия карточки препарата (callback i:):', error);
      await ctx
        .answerCallbackQuery({
          text: 'Не удалось загрузить карточку препарата. Попробуйте позже.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Текстовые сообщения: сначала проверяем кнопки клавиатуры (актуальные и устаревшие), затем команды и поиск
  bot.on('message:text', async (ctx: Context) => {
    if (!ctx.from || !ctx.message?.text) {
      return;
    }

    const query = ctx.message.text.trim();

    // Кнопки постоянной клавиатуры и сообщения «эмодзи + название кнопки» никогда не уходят в поиск
    const buttonAction = matchKeyboardButtonAction(query);
    if (buttonAction) {
      await handleKeyboardButtonAction(ctx, buttonAction);
      return;
    }

    if (query.startsWith('/')) {
      await ctx.reply(
        'Неизвестная команда. Используйте /help для справки или отправьте запрос для поиска.',
      );
      return;
    }

    if (query.length < 2) {
      await ctx.reply(
        'Запрос слишком короткий. Введите минимум 2 символа: название препарата, номер серии или код.',
      );
      return;
    }

    try {
      await searchStore.saveUserState({
        telegramId: ctx.from.id,
        lastQuery: query,
        lastPage: 1,
      });

      const [pageData, digestDays] = await Promise.all([
        searchStore.searchItems({
          query,
          limit: SEARCH_PAGE_SIZE,
          offset: 0,
        }),
        searchStore.getDigestDays(),
      ]);

      if (pageData.totalCount === 0 || pageData.items.length === 0) {
        await ctx.reply(
          `Ничего не найдено по запросу «${query}». Попробуйте часть названия, номер серии или код.`,
        );
        return;
      }

      // Если найдена ровно одна точная позиция — сразу показываем карточку без списка.
      // При нечётком совпадении показываем список с пояснением «Возможно, вы искали:».
      if (!pageData.isFuzzy && pageData.totalCount === 1 && pageData.items.length === 1) {
        const target = pageData.items[0];
        const [seriesRows, lastSync] = await Promise.all([
          searchStore.getCardRows(target.item_key),
          searchStore.getLastSync(),
        ]);

        if (seriesRows.length === 0) {
          await ctx.reply(
            `Ничего не найдено по запросу «${query}». Попробуйте часть названия, номер серии или код.`,
          );
          return;
        }

        const card = formatItemCardView({
          nomenclature: seriesRows[0].nomenclature,
          code: seriesRows[0].code,
          seriesRows,
          lastSync,
          digestDays,
          showPrices: config.showPrices,
          backToPage: null,
          now: getNow(),
        });

        await ctx.reply(card.text, {
          reply_markup: card.replyMarkup,
          parse_mode: 'HTML',
        });
        return;
      }

      const view = formatSearchResultsView({
        query,
        items: pageData.items,
        page: 1,
        totalCount: pageData.totalCount,
        isFuzzy: pageData.isFuzzy,
        digestDays,
        now: getNow(),
      });

      await ctx.reply(view.text, {
        reply_markup: view.replyMarkup,
        parse_mode: 'HTML',
      });
    } catch (error) {
      console.error('Ошибка ручного поиска в Supabase:', error);
      await ctx.reply(
        'Произошла ошибка при поиске в базе данных. Попробуйте позже.',
      );
    }
  });

  // Прочие нетекстовые сообщения (стикеры, фото, голос и т.д.)
  bot.on('message', async (ctx: Context) => {
    await ctx.reply(
      'Для поиска отправьте текстовое сообщение: название препарата, номер серии или код.',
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
