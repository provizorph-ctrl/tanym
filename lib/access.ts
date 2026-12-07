import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { OGF_USER_COMMANDS } from './botProfile';
import {
  formatSyncReport,
  syncBotProfile,
  type BotSetupApi,
  type ProfileSyncReport,
} from './botSetup';
import { getConfig, type AppConfig } from './config';
import {
  createPendingUser,
  formatSafeDbErrorForAdmin,
  getBotUser,
  listUsersByStatus,
  setUserDecision,
  setUserOgfAccess,
  setUserOgfMoney,
  undoStock,
  updateLastAdminNotifiedAt,
  upsertUserStatus,
  type BotUser,
  type BotUserStatus,
  type UndoStockResult,
} from './db';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Интерфейс хранилища пользователей для удобства тестирования и изоляции БД.
 */
export interface AccessStore {
  getBotUser(telegramId: number): Promise<BotUser | null>;
  createPendingUser(params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  }): Promise<BotUser>;
  updateLastAdminNotifiedAt(params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  }): Promise<void>;
  setUserDecision(params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  }): Promise<BotUser | null>;
  upsertUserStatus(params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  }): Promise<BotUser>;
  setUserOgfAccess?(params: {
    telegramId: number;
    ogfAccess: boolean;
  }): Promise<BotUser | null>;
  setUserOgfMoney?(params: {
    telegramId: number;
    ogfMoney: boolean;
  }): Promise<BotUser | null>;
  listUsersByStatus(status: BotUserStatus, limit?: number): Promise<BotUser[]>;
}

/**
 * Зависимости модуля доступа (по умолчанию используются боевые config, db и Date).
 */
export interface AccessDependencies {
  getConfig?: () => AppConfig;
  store?: AccessStore;
  now?: () => Date;
  syncProfile?: (
    config: AppConfig,
    api: BotSetupApi,
  ) => Promise<ProfileSyncReport>;
  undoStock?: (restoredBy: number) => Promise<UndoStockResult>;
}

const defaultStore: AccessStore = {
  getBotUser: (telegramId) => getBotUser(telegramId),
  createPendingUser: (params) => createPendingUser(params),
  updateLastAdminNotifiedAt: (params) => updateLastAdminNotifiedAt(params),
  setUserDecision: (params) => setUserDecision(params),
  upsertUserStatus: (params) => upsertUserStatus(params),
  setUserOgfAccess: (params) => setUserOgfAccess(params),
  setUserOgfMoney: (params) => setUserOgfMoney(params),
  listUsersByStatus: (status, limit) => listUsersByStatus(status, limit),
};

/**
 * Проверяет, имеет ли пользователь доступ к модулю ОГФ
 * (администраторы всегда, остальные — только при status === 'approved' и ogf_access === true).
 */
export async function hasOgfAccess(
  telegramId: number,
  config: AppConfig,
  store: Pick<AccessStore, 'getBotUser'>,
): Promise<boolean> {
  if (config.adminIdSet.has(telegramId)) {
    return true;
  }
  const user = await store.getBotUser(telegramId);
  return Boolean(user && user.status === 'approved' && user.ogf_access);
}

/**
 * Проверяет, имеет ли пользователь доступ к денежным суммам ОГФ
 * (администраторы из ADMIN_IDS всегда, остальные — при status === 'approved', ogf_access и ogf_money === true).
 */
export async function hasOgfMoneyAccess(
  telegramId: number,
  config: AppConfig,
  store: Pick<AccessStore, 'getBotUser'>,
): Promise<boolean> {
  if (config.adminIdSet.has(telegramId)) {
    return true;
  }
  const user = await store.getBotUser(telegramId);
  return Boolean(
    user && user.status === 'approved' && user.ogf_access && user.ogf_money,
  );
}

/**
 * Экранирует спецсимволы для безопасного вывода в режиме parse_mode: 'HTML'.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Форматирует отображение пользователя для сообщений администраторам (HTML).
 */
export function formatUserHtml(user: {
  telegram_id: number;
  first_name?: string | null;
  username?: string | null;
}): string {
  const name = user.first_name?.trim()
    ? escapeHtml(user.first_name.trim())
    : 'Без имени';
  const usernamePart = user.username?.trim()
    ? `@${escapeHtml(user.username.trim())}`
    : 'без username';

  return `${name} (${usernamePart}, ID: <code>${user.telegram_id}</code>)`;
}

/**
 * Форматирует компактную подпись пользователя для текста инлайн-кнопки.
 */
function formatButtonLabel(user: BotUser): string {
  const base = user.first_name?.trim() || (user.username ? `@${user.username}` : `ID ${user.telegram_id}`);
  const trimmed = base.length > 24 ? `${base.slice(0, 21)}...` : base;
  return `${trimmed} (${user.telegram_id})`;
}

/**
 * Проверяет, прошло ли не менее 24 часов с последнего уведомления администраторов.
 */
export function shouldNotifyAdmins(
  lastNotifiedAt: string | null,
  now: Date = new Date(),
): boolean {
  if (!lastNotifiedAt) {
    return true;
  }

  const lastTime = Date.parse(lastNotifiedAt);
  if (Number.isNaN(lastTime)) {
    return true;
  }

  return now.getTime() - lastTime >= ONE_DAY_MS;
}

/**
 * Извлекает положительный Telegram ID из аргумента команды (/block ID, /unblock ID).
 */
export function parseCommandTargetId(text: string | undefined): number | null {
  if (!text) {
    return null;
  }

  const parts = text.trim().split(/\s+/);
  if (parts.length < 2) {
    return null;
  }

  const rawId = parts[1];
  if (!/^\d+$/.test(rawId)) {
    return null;
  }

  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return null;
  }

  return id;
}

/**
 * Разбирает callback_data вида access:<action>:<telegramId>.
 */
export function parseAccessCallbackData(
  data: string | undefined,
): { action: 'approve' | 'reject' | 'block'; telegramId: number } | null {
  if (!data) {
    return null;
  }

  const match = /^access:(approve|reject|block):(\d+)$/.exec(data);
  if (!match) {
    return null;
  }

  const telegramId = Number(match[2]);
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
    return null;
  }

  return {
    action: match[1] as 'approve' | 'reject' | 'block',
    telegramId,
  };
}

/**
 * Собирает текст и клавиатуру со списком одобренных пользователей и кнопкой «Заблокировать».
 */
export function buildUsersView(users: BotUser[]): {
  text: string;
  replyMarkup?: InlineKeyboard;
} {
  if (users.length === 0) {
    return { text: 'Одобренных пользователей пока нет.' };
  }

  const keyboard = new InlineKeyboard();
  const lines = users.map((user, index) => {
    keyboard.text(`Заблокировать: ${formatButtonLabel(user)}`, `access:block:${user.telegram_id}`).row();
    return `${index + 1}. ${formatUserHtml(user)}`;
  });

  return {
    text: `<b>Одобренные пользователи (${users.length}):</b>\n\n${lines.join('\n')}`,
    replyMarkup: keyboard,
  };
}

/**
 * Собирает текст и клавиатуру со списком ожидающих заявок.
 */
export function buildPendingView(users: BotUser[]): {
  text: string;
  replyMarkup?: InlineKeyboard;
} {
  if (users.length === 0) {
    return { text: 'Ожидающих заявок нет.' };
  }

  const keyboard = new InlineKeyboard();
  const lines = users.map((user, index) => {
    const label = formatButtonLabel(user);
    keyboard
      .text(`Одобрить: ${label}`, `access:approve:${user.telegram_id}`)
      .text(`Отклонить: ${label}`, `access:reject:${user.telegram_id}`)
      .row();
    return `${index + 1}. ${formatUserHtml(user)}`;
  });

  return {
    text: `<b>Ожидающие заявки (${users.length}):</b>\n\n${lines.join('\n')}`,
    replyMarkup: keyboard,
  };
}

/**
 * Рассылает всем администраторам уведомление о новой заявке с кнопками одобрения и отклонения.
 */
async function notifyAdminsAboutRequest(
  bot: Bot,
  adminIds: number[],
  user: {
    telegram_id: number;
    first_name: string | null;
    username: string | null;
  },
): Promise<void> {
  const firstName = user.first_name?.trim()
    ? escapeHtml(user.first_name.trim())
    : 'Без имени';
  const usernameText = user.username?.trim()
    ? `@${escapeHtml(user.username.trim())}`
    : 'не указан';

  const message =
    `<b>Новая заявка на доступ к боту</b>\n` +
    `Имя: ${firstName}\n` +
    `Username: ${usernameText}\n` +
    `ID: <code>${user.telegram_id}</code>`;

  const keyboard = new InlineKeyboard()
    .text('Одобрить', `access:approve:${user.telegram_id}`)
    .text('Отклонить', `access:reject:${user.telegram_id}`);

  await Promise.allSettled(
    adminIds.map(async (adminId) => {
      try {
        await bot.api.sendMessage(adminId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard,
        });
      } catch (error) {
        console.error(
          `Не удалось отправить уведомление администратору ${adminId}:`,
          error,
        );
      }
    }),
  );
}

/**
 * Регистрирует middleware контроля доступа, обработчики инлайн-кнопок и команды администратора.
 */
export function registerAccessControl(
  bot: Bot,
  deps: AccessDependencies = {},
): void {
  const resolveConfig = deps.getConfig ?? getConfig;
  const store = deps.store ?? defaultStore;
  const getNow = deps.now ?? (() => new Date());

  // 1. Middleware проверки доступа для всех входящих обновлений
  bot.use(async (ctx, next) => {
    if (!ctx.from) {
      return;
    }

    const config = resolveConfig();
    const userId = ctx.from.id;
    const isAdmin = config.adminIdSet.has(userId);

    // Инлайн-кнопки управления заявками (access:*) доступны только администраторам,
    // остальные кнопки (карточка препарата, пагинация поиска) — одобренным и администраторам
    if (ctx.callbackQuery) {
      const callbackData = ctx.callbackQuery.data ?? '';
      if (callbackData.startsWith('access:')) {
        if (!isAdmin) {
          const existing = await store.getBotUser(userId);
          if (existing?.status === 'blocked') {
            return;
          }
          await ctx
            .answerCallbackQuery({
              text: 'Действие доступно только администраторам.',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }

        await next();
        return;
      }

      if (isAdmin) {
        await next();
        return;
      }

      const existing = await store.getBotUser(userId);
      if (existing?.status === 'blocked') {
        return;
      }
      if (existing?.status === 'approved') {
        // Инлайн-кнопки модуля ОГФ доступны только пользователям с ogf_access = true
        const isOgfCallback =
          callbackData.startsWith('ogf:') ||
          callbackData.startsWith('ogfa:') ||
          callbackData.startsWith('ogfd:') ||
          callbackData.startsWith('ogfm:') ||
          callbackData.startsWith('ogfe:') ||
          callbackData.startsWith('ogfp:') ||
          callbackData.startsWith('ogfi:') ||
          callbackData.startsWith('ogft:') ||
          callbackData.startsWith('ogfl:') ||
          callbackData.startsWith('ogfsp:') ||
          callbackData.startsWith('ogfsi:') ||
          callbackData.startsWith('ogfsx:');

        if (isOgfCallback && !existing.ogf_access) {
          await ctx
            .answerCallbackQuery({
              text: 'У вас нет доступа к разделу ОГФ.',
              show_alert: true,
            })
            .catch(() => {});
          return;
        }
        await next();
        return;
      }

      await ctx
        .answerCallbackQuery({
          text: 'Доступ к боту пока не одобрен администратором.',
          show_alert: true,
        })
        .catch(() => {});
      return;
    }

    // Администраторы из ADMIN_IDS всегда имеют доступ
    if (isAdmin) {
      await next();
      return;
    }

    const firstName = ctx.from.first_name ?? null;
    const username = ctx.from.username ?? null;
    const existing = await store.getBotUser(userId);

    // Заблокированным пользователям бот не отвечает
    if (existing?.status === 'blocked') {
      return;
    }

    // Отправка документов (CSV/JSON) запрещена всем, кроме администраторов
    if (ctx.message?.document) {
      await ctx.reply('Нет прав на загрузку данных');
      return;
    }

    // Новый пользователь: создаём заявку со статусом pending и уведомляем администраторов
    if (!existing) {
      const nowIso = getNow().toISOString();
      const created = await store.createPendingUser({
        telegramId: userId,
        firstName,
        username,
        notifiedAt: nowIso,
      });

      if (created.status === 'blocked') {
        return;
      }

      if (created.status === 'approved') {
        await next();
        return;
      }

      await notifyAdminsAboutRequest(bot, config.adminIds, {
        telegram_id: userId,
        first_name: firstName,
        username,
      });

      await ctx.reply('Заявка отправлена администратору.');
      return;
    }

    // Повторное обращение от pending-пользователя: уведомляем админов не чаще раза в сутки
    if (existing.status === 'pending') {
      const currentNow = getNow();
      if (shouldNotifyAdmins(existing.last_admin_notified_at, currentNow)) {
        const nowIso = currentNow.toISOString();
        await store.updateLastAdminNotifiedAt({
          telegramId: userId,
          firstName,
          username,
          notifiedAt: nowIso,
        });

        await notifyAdminsAboutRequest(bot, config.adminIds, {
          telegram_id: userId,
          first_name: firstName,
          username,
        });
      }

      await ctx.reply('Заявка на рассмотрении.');
      return;
    }

    // Пользователи со статусом approved проходят к основным обработчикам бота
    if (existing.status === 'approved') {
      await next();
    }
  });

  // 2. Обработка инлайн-кнопок «Одобрить», «Отклонить» и «Заблокировать» (только для админов)
  bot.callbackQuery(/^access:(approve|reject|block):(\d+)$/, async (ctx) => {
    const config = resolveConfig();
    const adminId = ctx.from.id;

    if (!config.adminIdSet.has(adminId)) {
      return;
    }

    const parsed = parseAccessCallbackData(ctx.callbackQuery.data);
    if (!parsed) {
      await ctx.answerCallbackQuery({ text: 'Некорректные данные кнопки.' });
      return;
    }

    const nowIso = getNow().toISOString();

    if (parsed.action === 'approve' || parsed.action === 'reject') {
      const targetStatus =
        parsed.action === 'approve' ? 'approved' : 'blocked';

      const updated = await store.setUserDecision({
        telegramId: parsed.telegramId,
        status: targetStatus,
        decidedBy: adminId,
        decidedAt: nowIso,
      });

      const userLabel = updated
        ? formatUserHtml(updated)
        : `ID: <code>${parsed.telegramId}</code>`;
      const verdictText =
        parsed.action === 'approve' ? 'Одобрено' : 'Отклонено';

      try {
        await ctx.editMessageText(`${verdictText}: ${userLabel}`, {
          parse_mode: 'HTML',
        });
      } catch (error) {
        console.error('Ошибка редактирования сообщения администратора:', error);
      }

      await ctx
        .answerCallbackQuery({ text: verdictText })
        .catch(() => {});

      const userNotice =
        parsed.action === 'approve'
          ? 'Ваша заявка одобрена! Отправьте /start для начала работы.'
          : 'Ваша заявка отклонена администратором.';

      try {
        await bot.api.sendMessage(parsed.telegramId, userNotice);
      } catch (error) {
        console.error(
          `Не удалось уведомить пользователя ${parsed.telegramId} о решении:`,
          error,
        );
      }

      return;
    }

    // Действие block из списка /users
    if (config.adminIdSet.has(parsed.telegramId)) {
      await ctx.answerCallbackQuery({
        text: 'Нельзя заблокировать администратора из ADMIN_IDS.',
        show_alert: true,
      });
      return;
    }

    const updated = await store.setUserDecision({
      telegramId: parsed.telegramId,
      status: 'blocked',
      decidedBy: adminId,
      decidedAt: nowIso,
    });

    const remainingUsers = await store.listUsersByStatus('approved');
    const view = buildUsersView(remainingUsers);
    const blockedLabel = updated
      ? formatUserHtml(updated)
      : `ID: <code>${parsed.telegramId}</code>`;

    try {
      await ctx.editMessageText(
        `Заблокирован: ${blockedLabel}\n\n${view.text}`,
        {
          parse_mode: 'HTML',
          reply_markup: view.replyMarkup,
        },
      );
    } catch (error) {
      console.error('Ошибка обновления списка /users после блокировки:', error);
    }

    await ctx
      .answerCallbackQuery({ text: 'Пользователь заблокирован' })
      .catch(() => {});
  });

  // 3. Команды только для администраторов
  async function ensureAdmin(ctx: Context): Promise<boolean> {
    const config = resolveConfig();
    if (!ctx.from || !config.adminIdSet.has(ctx.from.id)) {
      await ctx.reply('Эта команда доступна только администраторам.');
      return false;
    }
    return true;
  }

  bot.command('users', async (ctx) => {
    if (!(await ensureAdmin(ctx))) {
      return;
    }

    const approvedUsers = await store.listUsersByStatus('approved');
    const view = buildUsersView(approvedUsers);

    await ctx.reply(view.text, {
      parse_mode: 'HTML',
      reply_markup: view.replyMarkup,
    });
  });

  bot.command('pending', async (ctx) => {
    if (!(await ensureAdmin(ctx))) {
      return;
    }

    const pendingUsers = await store.listUsersByStatus('pending');
    const view = buildPendingView(pendingUsers);

    await ctx.reply(view.text, {
      parse_mode: 'HTML',
      reply_markup: view.replyMarkup,
    });
  });

  bot.command('block', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const config = resolveConfig();
    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply('Укажите корректный Telegram ID. Пример: /block 123456789');
      return;
    }

    if (config.adminIdSet.has(targetId)) {
      await ctx.reply('Нельзя заблокировать администратора из ADMIN_IDS.');
      return;
    }

    await store.upsertUserStatus({
      telegramId: targetId,
      status: 'blocked',
      decidedBy: ctx.from.id,
      decidedAt: getNow().toISOString(),
    });

    await ctx.reply(`Пользователь ${targetId} заблокирован.`);
  });

  bot.command('unblock', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply('Укажите корректный Telegram ID. Пример: /unblock 123456789');
      return;
    }

    await store.upsertUserStatus({
      telegramId: targetId,
      status: 'approved',
      decidedBy: ctx.from.id,
      decidedAt: getNow().toISOString(),
    });

    await ctx.reply(
      `Пользователь ${targetId} разблокирован и получил доступ (approved).`,
    );
  });

  bot.command('undo', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    try {
      const result = deps.undoStock
        ? await deps.undoStock(ctx.from.id)
        : await undoStock(ctx.from.id);

      const versionText = result.restored_from?.trim()
        ? result.restored_from.trim()
        : 'не указано';

      await ctx.reply(
        `Данные восстановлены из резервной копии: ${result.restored_count} строк (версия от ${versionText}).\n` +
          `Предыдущие данные (${result.previous_count} строк) помещены в резервную копию — повторный /undo вернёт их обратно.`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/NO_BACKUP/i.test(msg)) {
        await ctx.reply('Резервная копия пуста — откатывать нечего.');
        return;
      }
      console.error('Ошибка отката остатков (/undo):', error);
      const config = resolveConfig();
      const safeDetail = formatSafeDbErrorForAdmin(error, [
        config.botToken,
        config.supabaseServiceRoleKey,
        config.telegramWebhookSecret,
        config.cronSecret,
      ]);
      await ctx.reply(`Не удалось выполнить откат остатков.\n\n${safeDetail}`);
    }
  });

  bot.command('ogf_grant', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const config = resolveConfig();
    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply('Укажите корректный Telegram ID. Пример: /ogf_grant 123456789');
      return;
    }

    if (config.adminIdSet.has(targetId)) {
      await ctx.reply('Администратор из ADMIN_IDS уже имеет доступ к модулю ОГФ.');
      return;
    }

    const targetUser = await store.getBotUser(targetId);
    if (!targetUser) {
      await ctx.reply(
        `Пользователь ${targetId} не найден. Сначала он должен запустить бота (/start).`,
      );
      return;
    }

    if (targetUser.status === 'blocked') {
      await ctx.reply(
        `Пользователь ${targetId} заблокирован. Сначала разблокируйте его командой /unblock ${targetId}.`,
      );
      return;
    }

    if (targetUser.status !== 'approved') {
      await ctx.reply(
        `Пользователь ${targetId} ещё не одобрен. Сначала одобрите заявку на доступ.`,
      );
      return;
    }

    const updated = store.setUserOgfAccess
      ? await store.setUserOgfAccess({ telegramId: targetId, ogfAccess: true })
      : await setUserOgfAccess({ telegramId: targetId, ogfAccess: true });
    void updated;

    // Сразу открываем пользователю команды ОГФ (/ogf_subscribe, /ogf_unsubscribe) в меню Telegram
    await bot.api
      .setMyCommands([...OGF_USER_COMMANDS], {
        scope: { type: 'chat', chat_id: targetId },
      })
      .catch((err) => {
        console.error(
          `Не удалось обновить меню команд ОГФ для пользователя ${targetId}:`,
          err,
        );
      });

    await ctx.reply(`Доступ к модулю ОГФ выдан пользователю ${targetId}.`);
  });

  bot.command('ogf_revoke', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const config = resolveConfig();
    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply('Укажите корректный Telegram ID. Пример: /ogf_revoke 123456789');
      return;
    }

    if (config.adminIdSet.has(targetId)) {
      await ctx.reply('Нельзя отозвать доступ к ОГФ у администратора из ADMIN_IDS.');
      return;
    }

    const updated = store.setUserOgfAccess
      ? await store.setUserOgfAccess({ telegramId: targetId, ogfAccess: false })
      : await setUserOgfAccess({ telegramId: targetId, ogfAccess: false });

    if (!updated) {
      await ctx.reply(`Пользователь ${targetId} не найден в базе.`);
      return;
    }

    // Возвращаем пользователю стандартное меню команд по умолчанию
    await bot.api
      .deleteMyCommands({
        scope: { type: 'chat', chat_id: targetId },
      })
      .catch((err) => {
        console.error(
          `Не удалось сбросить меню команд ОГФ для пользователя ${targetId}:`,
          err,
        );
      });

    await ctx.reply(`Доступ к модулю ОГФ у пользователя ${targetId} отозван.`);
  });

  bot.command('ogf_money_grant', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const config = resolveConfig();
    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply(
        'Укажите корректный Telegram ID. Пример: /ogf_money_grant 123456789',
      );
      return;
    }

    if (config.adminIdSet.has(targetId)) {
      await ctx.reply(
        'Администратор из ADMIN_IDS уже имеет доступ к денежным суммам ОГФ.',
      );
      return;
    }

    try {
      const targetUser = await store.getBotUser(targetId);
      if (!targetUser) {
        await ctx.reply(
          `Пользователь ${targetId} не найден. Сначала он должен запустить бота (/start).`,
        );
        return;
      }

      if (targetUser.status === 'blocked') {
        await ctx.reply(
          `Пользователь ${targetId} заблокирован. Сначала разблокируйте его командой /unblock ${targetId}.`,
        );
        return;
      }

      if (targetUser.status !== 'approved') {
        await ctx.reply(
          `Пользователь ${targetId} ещё не одобрен. Сначала одобрите заявку на доступ.`,
        );
        return;
      }

      if (store.setUserOgfMoney) {
        await store.setUserOgfMoney({ telegramId: targetId, ogfMoney: true });
      } else {
        await setUserOgfMoney({ telegramId: targetId, ogfMoney: true });
      }

      const accessHint = targetUser.ogf_access
        ? ''
        : `\nПримечание: для открытия меню ОГФ также выдайте общий доступ командой /ogf_grant ${targetId}.`;
      await ctx.reply(
        `Доступ к денежным суммам ОГФ выдан пользователю ${targetId}.${accessHint}`,
      );
    } catch (error) {
      console.error('Ошибка выдачи доступа ogf_money (/ogf_money_grant):', error);
      const safeDetail = formatSafeDbErrorForAdmin(error, [
        config.botToken,
        config.supabaseServiceRoleKey,
        config.telegramWebhookSecret,
        config.cronSecret,
      ]);
      await ctx.reply(
        `Не удалось выдать доступ к денежным суммам ОГФ.\n\n${safeDetail}`,
      );
    }
  });

  bot.command('ogf_money_revoke', async (ctx) => {
    if (!(await ensureAdmin(ctx)) || !ctx.from) {
      return;
    }

    const config = resolveConfig();
    const targetId = parseCommandTargetId(ctx.message?.text);
    if (!targetId) {
      await ctx.reply(
        'Укажите корректный Telegram ID. Пример: /ogf_money_revoke 123456789',
      );
      return;
    }

    if (config.adminIdSet.has(targetId)) {
      await ctx.reply(
        'Нельзя отозвать доступ к денежным суммам у администратора из ADMIN_IDS.',
      );
      return;
    }

    try {
      const updated = store.setUserOgfMoney
        ? await store.setUserOgfMoney({ telegramId: targetId, ogfMoney: false })
        : await setUserOgfMoney({ telegramId: targetId, ogfMoney: false });

      if (!updated) {
        await ctx.reply(`Пользователь ${targetId} не найден в базе.`);
        return;
      }

      await ctx.reply(
        `Доступ к денежным суммам ОГФ у пользователя ${targetId} отозван.`,
      );
    } catch (error) {
      console.error('Ошибка отзыва доступа ogf_money (/ogf_money_revoke):', error);
      const safeDetail = formatSafeDbErrorForAdmin(error, [
        config.botToken,
        config.supabaseServiceRoleKey,
        config.telegramWebhookSecret,
        config.cronSecret,
      ]);
      await ctx.reply(
        `Не удалось отозвать доступ к денежным суммам ОГФ.\n\n${safeDetail}`,
      );
    }
  });

  bot.command('refresh', async (ctx) => {
    if (!(await ensureAdmin(ctx))) {
      return;
    }

    const config = resolveConfig();
    const api = bot.api as unknown as BotSetupApi;
    const report = deps.syncProfile
      ? await deps.syncProfile(config, api)
      : await syncBotProfile({
          force: true,
          deps: { api, config },
        });

    await ctx.reply(formatSyncReport(report));
  });
}
