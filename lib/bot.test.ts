import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  parseConfig,
  resetConfigCache,
  timingSafeEqualStrings,
  type AppConfig,
} from './config';
import {
  escapeHtml,
  parseAccessCallbackData,
  parseCommandTargetId,
  shouldNotifyAdmins,
  type AccessStore,
} from './access';
import type { BotUser, BotUserStatus } from './db';
import { createBot } from '../api/bot';
import { createDigestHandler, parseLastSyncTimestamp, getStaleDays, runDigest } from '../api/cron/digest';
import botHandler from '../api/bot';
import requestListener, { isExecutedDirectly } from '../scripts/dev-server';
import rootServerHandler from '../server';
import {
  formatStockUploadReport,
  parseStockFile,
  StockImportError,
} from './stockImport';
import { getBotLogoSvg, renderBotLogoPng } from './botLogo';
import {
  ADMIN_COMMANDS,
  BOT_PROFILE,
  buildHelpText,
  createMainKeyboard,
  createOgfMenuInlineKeyboard,
  KEYBOARD_BUTTONS,
  LEGACY_KEYBOARD_BUTTONS,
  matchKeyboardButtonAction,
  OGF_USER_COMMANDS,
  USER_COMMANDS,
} from './botProfile';
import {
  computeProfileHash,
  formatSyncReport,
  normalizePublicBaseUrl,
  setupWebhook,
  syncBotProfile,
  type BotSetupApi,
} from './botSetup';

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const adminIds = overrides.adminIds ?? [1001, 1002];
  return {
    botToken: '123456:TEST_TOKEN',
    telegramWebhookSecret: 'super-secret-webhook',
    supabaseUrl: 'https://example.supabase.co',
    supabaseServiceRoleKey: 'service-role-test',
    adminIds,
    adminIdSet: new Set(adminIds),
    cronSecret: 'super-secret-cron',
    showPrices: false,
    ogfWarehouseName: overrides.ogfWarehouseName ?? 'Отделение ОГФ',
    ...overrides,
  };
}

class InMemoryAccessStore implements AccessStore {
  public users = new Map<number, BotUser>();

  async getBotUser(telegramId: number): Promise<BotUser | null> {
    return this.users.get(telegramId) ?? null;
  }

  async createPendingUser(params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  }): Promise<BotUser> {
    const existing = this.users.get(params.telegramId);
    if (existing) {
      return existing;
    }
    const user: BotUser = {
      telegram_id: params.telegramId,
      first_name: params.firstName,
      username: params.username,
      status: 'pending',
      ogf_access: false,
      ogf_money: false,
      created_at: params.notifiedAt,
      decided_at: null,
      decided_by: null,
      last_admin_notified_at: params.notifiedAt,
    };
    this.users.set(params.telegramId, user);
    return user;
  }

  async updateLastAdminNotifiedAt(params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  }): Promise<void> {
    const existing = this.users.get(params.telegramId);
    if (existing && existing.status === 'pending') {
      existing.first_name = params.firstName;
      existing.username = params.username;
      existing.last_admin_notified_at = params.notifiedAt;
    }
  }

  async setUserDecision(params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  }): Promise<BotUser | null> {
    const existing = this.users.get(params.telegramId);
    if (!existing) {
      return null;
    }
    existing.status = params.status;
    existing.decided_by = params.decidedBy;
    existing.decided_at = params.decidedAt;
    return existing;
  }

  async upsertUserStatus(params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  }): Promise<BotUser> {
    const existing = this.users.get(params.telegramId);
    if (existing) {
      existing.status = params.status;
      existing.decided_by = params.decidedBy;
      existing.decided_at = params.decidedAt;
      return existing;
    }
    const created: BotUser = {
      telegram_id: params.telegramId,
      first_name: null,
      username: null,
      status: params.status,
      ogf_access: false,
      ogf_money: false,
      created_at: params.decidedAt,
      decided_at: params.decidedAt,
      decided_by: params.decidedBy,
      last_admin_notified_at: null,
    };
    this.users.set(params.telegramId, created);
    return created;
  }

  async setUserOgfAccess(params: {
    telegramId: number;
    ogfAccess: boolean;
  }): Promise<BotUser | null> {
    const existing = this.users.get(params.telegramId);
    if (!existing) {
      return null;
    }
    existing.ogf_access = params.ogfAccess;
    return existing;
  }

  async setUserOgfMoney(params: {
    telegramId: number;
    ogfMoney: boolean;
  }): Promise<BotUser | null> {
    const existing = this.users.get(params.telegramId);
    if (!existing) {
      return null;
    }
    existing.ogf_money = params.ogfMoney;
    return existing;
  }

  async setUserOgfSubscribed(params: {
    telegramId: number;
    ogfSubscribed: boolean;
    upsertApproved?: boolean;
  }): Promise<BotUser | null> {
    const existing = this.users.get(params.telegramId);
    if (existing) {
      existing.ogf_subscribed = params.ogfSubscribed;
      return existing;
    }
    if (!params.upsertApproved) {
      return null;
    }
    const created: BotUser = {
      telegram_id: params.telegramId,
      first_name: null,
      username: null,
      status: 'approved',
      ogf_access: true,
      ogf_money: false,
      ogf_subscribed: params.ogfSubscribed,
      created_at: '2026-12-01T00:00:00.000Z',
      decided_at: null,
      decided_by: null,
      last_admin_notified_at: null,
    };
    this.users.set(params.telegramId, created);
    return created;
  }

  async listOgfSubscribers(): Promise<BotUser[]> {
    return Array.from(this.users.values()).filter((u) => Boolean(u.ogf_subscribed));
  }

  async listUsersByStatus(
    status: BotUserStatus,
    limit = 50,
  ): Promise<BotUser[]> {
    return Array.from(this.users.values())
      .filter((u) => u.status === status)
      .slice(0, limit);
  }
}

interface RecordedApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function createMockedBot(
  config: AppConfig,
  store: InMemoryAccessStore,
  nowRef: { value: Date },
) {
  const bot = createBot(config, {
    store,
    now: () => nowRef.value,
  });

  // Задаём botInfo вручную, чтобы handleUpdate работал без обращения к Telegram API
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  return { bot, calls };
}

function makeMessageUpdate(
  updateId: number,
  userId: number,
  text: string,
  firstName = 'Айгуль',
  username = 'aigul_ph',
) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private' as const, first_name: firstName, username },
      from: { id: userId, is_bot: false, first_name: firstName, username },
      text,
      entities: text.startsWith('/')
        ? [{ offset: 0, length: text.split(' ')[0].length, type: 'bot_command' as const }]
        : undefined,
    },
  };
}

function makeCallbackUpdate(
  updateId: number,
  userId: number,
  data: string,
  messageId = 42,
) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb_${updateId}`,
      from: { id: userId, is_bot: false, first_name: 'Admin', username: 'admin' },
      chat_instance: 'inst_1',
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private' as const, first_name: 'Admin' },
        text: 'Новая заявка',
      },
    },
  };
}

test('parseConfig validates missing env vars and ADMIN_IDS', () => {
  assert.throws(
    () => parseConfig({}),
    /Отсутствуют обязательные переменные окружения: BOT_TOKEN/,
  );

  assert.throws(
    () =>
      parseConfig({
        BOT_TOKEN: 't',
        TELEGRAM_WEBHOOK_SECRET: 's',
        SUPABASE_URL: 'not-a-url',
        SUPABASE_SERVICE_ROLE_KEY: 'k',
        ADMIN_IDS: '1001',
        CRON_SECRET: 'c',
      }),
    /SUPABASE_URL/,
  );

  assert.throws(
    () =>
      parseConfig({
        BOT_TOKEN: 't',
        TELEGRAM_WEBHOOK_SECRET: 's',
        SUPABASE_URL: 'https://example.supabase.co/rest/v1',
        SUPABASE_SERVICE_ROLE_KEY: 'k',
        ADMIN_IDS: '1001',
        CRON_SECRET: 'c',
      }),
    /SUPABASE_URL/,
  );

  assert.throws(
    () =>
      parseConfig({
        BOT_TOKEN: 't',
        TELEGRAM_WEBHOOK_SECRET: 's',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'k',
        ADMIN_IDS: '1001,abc',
        CRON_SECRET: 'c',
      }),
    /ADMIN_IDS/,
  );

  const cfg = parseConfig({
    BOT_TOKEN: 't',
    TELEGRAM_WEBHOOK_SECRET: 's',
    SUPABASE_URL: 'https://example.supabase.co/',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    ADMIN_IDS: ' 1001 , 1002, 1001 ',
    CRON_SECRET: 'c',
    SHOW_PRICES: 'true',
  });
  assert.equal(cfg.supabaseUrl, 'https://example.supabase.co');
  assert.deepEqual(cfg.adminIds, [1001, 1002]);
  assert.equal(cfg.showPrices, true);
  assert.equal(cfg.ogfWarehouseName, 'Отделение ОГФ');

  const cfgCustomOgf = parseConfig({
    BOT_TOKEN: 't',
    TELEGRAM_WEBHOOK_SECRET: 's',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    ADMIN_IDS: '1001',
    CRON_SECRET: 'c',
    OGF_WAREHOUSE_NAME: 'Склад ОГФ 2',
  });
  assert.equal(cfgCustomOgf.ogfWarehouseName, 'Склад ОГФ 2');
});

test('pure helpers: timingSafeEqualStrings, shouldNotifyAdmins, parsers, escapeHtml', () => {
  assert.equal(timingSafeEqualStrings('secret123', 'secret123'), true);
  assert.equal(timingSafeEqualStrings('secret124', 'secret123'), false);
  assert.equal(timingSafeEqualStrings(undefined, 'secret123'), false);

  const base = new Date('2026-01-10T10:00:00.000Z');
  assert.equal(shouldNotifyAdmins(null, base), true);
  assert.equal(shouldNotifyAdmins('2026-01-09T10:00:01.000Z', base), false);
  assert.equal(shouldNotifyAdmins('2026-01-09T10:00:00.000Z', base), true);

  assert.equal(parseCommandTargetId('/block 555123'), 555123);
  assert.equal(parseCommandTargetId('/unblock@mybot 777'), 777);
  assert.equal(parseCommandTargetId('/block abc'), null);
  assert.equal(parseCommandTargetId('/block'), null);

  assert.deepEqual(parseAccessCallbackData('access:approve:555'), {
    action: 'approve',
    telegramId: 555,
  });
  assert.equal(parseAccessCallbackData('other:1'), null);

  assert.equal(escapeHtml('<script>"a&b"</script>'), '&lt;script&gt;&quot;a&amp;b&quot;&lt;/script&gt;');
});

test('access control full flow: pending -> throttle -> approve -> approved -> block', async () => {
  const config = makeTestConfig();
  const store = new InMemoryAccessStore();
  const nowRef = { value: new Date('2026-05-01T08:00:00.000Z') };
  const { bot, calls } = createMockedBot(config, store, nowRef);

  // 1. Админ сразу имеет доступ к /ping
  await bot.handleUpdate(makeMessageUpdate(1, 1001, '/ping', 'Админ', 'adm'));
  assert.equal(calls.at(-1)?.payload.text, 'бот работает');

  // 2. Новый пользователь 5001 отправляет /start -> pending + уведомления 2 админам + ответ пользователю
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(2, 5001, '/start', 'Алия <test>', 'aliya'));
  const savedUser = await store.getBotUser(5001);
  assert.equal(savedUser?.status, 'pending');
  const adminMsgs = calls.filter(
    (c) => c.method === 'sendMessage' && (c.payload.chat_id === 1001 || c.payload.chat_id === 1002),
  );
  assert.equal(adminMsgs.length, 2);
  assert.match(String(adminMsgs[0].payload.text), /Алия &lt;test&gt;/);
  const userReply = calls.find(
    (c) => c.method === 'sendMessage' && c.payload.chat_id === 5001,
  );
  assert.equal(userReply?.payload.text, 'Заявка отправлена администратору.');

  // 3. Повторное сообщение от pending через 2 часа -> без уведомления админам
  calls.length = 0;
  nowRef.value = new Date('2026-05-01T10:00:00.000Z');
  await bot.handleUpdate(makeMessageUpdate(3, 5001, '/ping', 'Алия <test>', 'aliya'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.chat_id, 5001);
  assert.equal(calls[0].payload.text, 'Заявка на рассмотрении.');

  // 4. Повторное сообщение от pending через 25 часов -> админам уходит повторное уведомление
  calls.length = 0;
  nowRef.value = new Date('2026-05-02T09:00:00.000Z');
  await bot.handleUpdate(makeMessageUpdate(4, 5001, '/start', 'Алия <test>', 'aliya'));
  assert.equal(
    calls.filter((c) => c.payload.chat_id === 1001 || c.payload.chat_id === 1002).length,
    2,
  );
  assert.equal(
    calls.find((c) => c.payload.chat_id === 5001)?.payload.text,
    'Заявка на рассмотрении.',
  );

  // 5. Не-админ пытается нажать кнопку одобрения -> отказ, статус остаётся pending
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(5, 5001, 'access:approve:5001'));
  assert.equal((await store.getBotUser(5001))?.status, 'pending');

  // 6. Админ нажимает «Одобрить» -> статус approved, decided_by=1001, сообщение отредактировано, юзер уведомлён
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(6, 1001, 'access:approve:5001'));
  const approvedUser = await store.getBotUser(5001);
  assert.equal(approvedUser?.status, 'approved');
  assert.equal(approvedUser?.decided_by, 1001);
  assert.ok(approvedUser?.decided_at);
  assert.match(
    String(calls.find((c) => c.method === 'editMessageText')?.payload.text),
    /^Одобрено:/,
  );
  assert.ok(
    calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 5001),
  );

  // 7. Одобренный пользователь отправляет /ping -> «бот работает», /users -> запрещено
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(7, 5001, '/ping'));
  assert.equal(calls.at(-1)?.payload.text, 'бот работает');
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(8, 5001, '/users'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  // 8. Админ блокирует пользователя через /block 5001 -> blocked пользователь больше не получает ответы
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(9, 1001, '/block 5001'));
  assert.equal((await store.getBotUser(5001))?.status, 'blocked');
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(10, 5001, '/start'));
  assert.equal(calls.length, 0);

  // 9. Админ разблокирует через /unblock 5001 -> пользователь снова approved
  await bot.handleUpdate(makeMessageUpdate(11, 1001, '/unblock 5001'));
  assert.equal((await store.getBotUser(5001))?.status, 'approved');

  // 10. Кнопка «Отклонить» на новом пользователе 5002 переводит в blocked и редактирует на «Отклонено: …»
  await bot.handleUpdate(makeMessageUpdate(12, 5002, '/start', 'Марат', 'marat'));
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(13, 1002, 'access:reject:5002'));
  assert.equal((await store.getBotUser(5002))?.status, 'blocked');
  assert.match(
    String(calls.find((c) => c.method === 'editMessageText')?.payload.text),
    /^Отклонено:/,
  );
});

test('HTTP handlers enforce Telegram secret_token and CRON_SECRET', async () => {
  const prevEnv = { ...process.env };
  try {
    process.env.BOT_TOKEN = '123:test';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg-secret-xyz';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'sr-key';
    process.env.ADMIN_IDS = '1001';
    process.env.CRON_SECRET = 'cron-secret-xyz';
    resetConfigCache();

    function createMockRes() {
      const state = {
        statusCode: 200,
        body: undefined as unknown,
        writableEnded: false,
      };
      const res = {
        get statusCode() {
          return state.statusCode;
        },
        set statusCode(code: number) {
          state.statusCode = code;
        },
        get writableEnded() {
          return state.writableEnded;
        },
        status(code: number) {
          state.statusCode = code;
          return res;
        },
        setHeader() {
          return res;
        },
        json(payload: unknown) {
          state.body = payload;
          state.writableEnded = true;
          return res;
        },
        send(payload: unknown) {
          state.body = payload;
          state.writableEnded = true;
          return res;
        },
        end(chunk?: unknown) {
          if (typeof chunk === 'string') {
            try {
              state.body = JSON.parse(chunk);
            } catch {
              state.body = chunk;
            }
          }
          state.writableEnded = true;
          return res;
        },
      } as unknown as VercelResponse;
      return { res, state };
    }

    const cronHandler = createDigestHandler({
      getMeta: async () => null,
      setMeta: async () => {},
      getExpiringStock: async () => [],
      listSubscribers: async () => [],
      listApprovedUserIds: async () => new Set(),
      sendMessage: async () => ({}),
      sendDocument: async () => ({}),
      sleep: async () => {},
    });

    // Cron without header -> 401
    {
      const { res, state } = createMockRes();
      await cronHandler(
        { method: 'GET', headers: {} } as unknown as VercelRequest,
        res,
      );
      assert.equal(state.statusCode, 401);
    }

    // Cron with valid Bearer -> 200 ok
    {
      const { res, state } = createMockRes();
      await cronHandler(
        {
          method: 'GET',
          headers: { authorization: 'Bearer cron-secret-xyz' },
        } as unknown as VercelRequest,
        res,
      );
      assert.equal(state.statusCode, 200);
      assert.equal((state.body as { ok: boolean }).ok, true);
    }

    // Bot webhook GET -> 405
    {
      const { res, state } = createMockRes();
      await botHandler(
        { method: 'GET', headers: {} } as unknown as VercelRequest,
        res,
      );
      assert.equal(state.statusCode, 405);
    }

    // Bot webhook wrong secret -> 401
    {
      const { res, state } = createMockRes();
      await botHandler(
        {
          method: 'POST',
          headers: { 'x-telegram-bot-api-secret-token': 'wrong' },
          body: { update_id: 1 },
        } as unknown as VercelRequest,
        res,
      );
      assert.equal(state.statusCode, 401);
    }

    // Bot webhook valid secret with raw stream missing update_id -> 400
    {
      const { Readable } = await import('node:stream');
      const { res, state } = createMockRes();
      const rawReq = Object.assign(
        Readable.from([Buffer.from(JSON.stringify({ hello: 'world' }))]),
        {
          method: 'POST',
          headers: { 'x-telegram-bot-api-secret-token': 'tg-secret-xyz' },
        },
      );
      await botHandler(rawReq as unknown as VercelRequest, res);
      assert.equal(state.statusCode, 400);
    }

    // Unified requestListener entrypoint routing (used by Vercel @vercel/backends and local dev)
    {
      const { res, state } = createMockRes();
      await requestListener(
        { url: '/', method: 'GET', headers: { host: 'localhost' } } as never,
        res,
      );
      assert.equal(state.statusCode, 200);
      assert.equal((state.body as { ok: boolean }).ok, true);
    }
    {
      const { res, state } = createMockRes();
      await requestListener(
        {
          url: '/api/cron/digest',
          method: 'GET',
          headers: { host: 'localhost', authorization: 'Bearer wrong-secret' },
        } as never,
        res,
      );
      assert.equal(state.statusCode, 401);
    }
    {
      const { res, state } = createMockRes();
      await requestListener(
        {
          url: '/api/bot',
          method: 'POST',
          headers: { host: 'localhost', 'x-telegram-bot-api-secret-token': 'wrong' },
          body: { update_id: 1 },
        } as never,
        res,
      );
      assert.equal(state.statusCode, 401);
    }
    {
      const { res, state } = createMockRes();
      await requestListener(
        { url: '/unknown', method: 'GET', headers: { host: 'localhost' } } as never,
        res,
      );
      assert.equal(state.statusCode, 404);
    }
    // Read-only getter properties on req (e.g. Vercel runtime wrapper) + Buffer body
    {
      const { res, state } = createMockRes();
      const getterReq = {
        url: '/api/bot',
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'tg-secret-xyz',
        },
        get query() {
          return {};
        },
        get body() {
          return Buffer.from(JSON.stringify({ hello: 'buffer' }));
        },
      };
      await requestListener(getterReq as never, res);
      assert.equal(state.statusCode, 400);
    }
  } finally {
    process.env = prevEnv;
    resetConfigCache();
  }
});

test('botLogo generates geometric 640x640 SVG and valid PNG', async () => {
  const svg = getBotLogoSvg();
  assert.ok(svg.includes('width="640"'));
  assert.ok(svg.includes('height="640"'));
  assert.equal(svg.includes('<text'), false);

  const png = await renderBotLogoPng();
  assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');
  assert.ok(png.length > 1000);
});

test('botProfile respects Telegram length limits and keyboard structure', () => {
  assert.ok(BOT_PROFILE.description.length > 0);
  assert.ok(BOT_PROFILE.description.length <= 512);
  assert.ok(BOT_PROFILE.shortDescription.length > 0);
  assert.ok(BOT_PROFILE.shortDescription.length <= 120);
  assert.ok(!BOT_PROFILE.botName || BOT_PROFILE.botName.length <= 64);

  assert.deepEqual(
    USER_COMMANDS.map((c) => c.command),
    ['start', 'expiring', 'help', 'subscribe', 'unsubscribe'],
  );
  assert.deepEqual(
    OGF_USER_COMMANDS.map((c) => c.command),
    [
      'start',
      'expiring',
      'help',
      'subscribe',
      'unsubscribe',
      'ogf_subscribe',
      'ogf_unsubscribe',
    ],
  );
  assert.deepEqual(
    ADMIN_COMMANDS.map((c) => c.command),
    [
      'start',
      'expiring',
      'help',
      'subscribe',
      'unsubscribe',
      'ogf_subscribe',
      'ogf_unsubscribe',
      'pending',
      'users',
      'block',
      'unblock',
      'setdays',
      'digest_test',
      'ogf_grant',
      'ogf_revoke',
      'ogf_money_grant',
      'ogf_money_revoke',
      'ogf_set',
      'ogf_params',
      'ogf_days',
      'ogf_summary',
      'ogf_reports',
      'ogf_delete',
      'undo',
      'refresh',
    ],
  );

  const ogfOffBtns = createOgfMenuInlineKeyboard(false).inline_keyboard.flat().map((b) => b.text);
  const ogfOnBtns = createOgfMenuInlineKeyboard(true).inline_keyboard.flat().map((b) => b.text);
  assert.deepEqual(ogfOffBtns, [
    '🚨 Аномалии',
    '📈 Динамика',
    '💰 Деньги и ABC',
    '📄 Отчёт Excel',
    '🔍 Остаток ОГФ',
    '📊 Позиция',
    '🔔 Сводка ОГФ: выкл',
  ]);
  assert.ok(ogfOnBtns.includes('🔔 Сводка ОГФ: вкл'));

  const kb = createMainKeyboard();
  assert.equal(kb.resize_keyboard, true);
  assert.equal(kb.is_persistent, true);
  assert.equal(kb.keyboard.length, 1);
  const labels = kb.keyboard.flat().map((btn) => (typeof btn === 'string' ? btn : btn.text));
  assert.deepEqual(labels, [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
  ]);

  const ogfKb = createMainKeyboard(true);
  assert.equal(ogfKb.keyboard.length, 2);
  const ogfLabels = ogfKb.keyboard.flat().map((btn) => (typeof btn === 'string' ? btn : btn.text));
  assert.deepEqual(ogfLabels, [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
    KEYBOARD_BUTTONS.ogf,
  ]);

  assert.equal(buildHelpText(false, false).includes('/refresh'), false);
  assert.equal(buildHelpText(false, false).includes(KEYBOARD_BUTTONS.ogf), false);
  assert.equal(buildHelpText(false, true).includes(KEYBOARD_BUTTONS.ogf), true);
  assert.equal(buildHelpText(true).includes('/refresh'), true);
  assert.equal(buildHelpText(true).includes('/ogf_grant'), true);
  assert.equal(buildHelpText(true).includes('/ogf_money_grant'), true);
  assert.equal(buildHelpText(true).includes('/ogf_set'), true);
});

test('botSetup handles webhook, profile_hash caching, DB errors, and independent steps', async () => {
  assert.equal(normalizePublicBaseUrl('tanym.vercel.app'), 'https://tanym.vercel.app');
  assert.equal(normalizePublicBaseUrl('https://tanym.vercel.app/'), 'https://tanym.vercel.app');
  assert.equal(normalizePublicBaseUrl(''), null);

  const config = makeTestConfig({ adminIds: [1001, 1002] });
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let savedHash: string | null = null;
  let failDescription = false;

  const mockApi: BotSetupApi = {
    async setWebhook(url, other) {
      calls.push({ method: 'setWebhook', args: [url, other] });
      return true;
    },
    async setMyDescription(desc) {
      calls.push({ method: 'setMyDescription', args: [desc] });
      if (failDescription) {
        throw new Error('temporary error');
      }
      return true;
    },
    async setMyShortDescription(shortDesc) {
      calls.push({ method: 'setMyShortDescription', args: [shortDesc] });
      return true;
    },
    async setMyCommands(cmds, other) {
      calls.push({ method: 'setMyCommands', args: [cmds, other] });
      return true;
    },
    async setChatMenuButton(other) {
      calls.push({ method: 'setChatMenuButton', args: [other] });
      return true;
    },
    async setMyProfilePhoto(photo) {
      calls.push({ method: 'setMyProfilePhoto', args: [photo] });
      return true;
    },
    async setMyName(name) {
      calls.push({ method: 'setMyName', args: [name] });
      return true;
    },
  };

  const webhookRes = await setupWebhook(mockApi, config, 'tanym.vercel.app');
  assert.equal(webhookRes.ok, true);
  assert.equal(webhookRes.detail, 'https://tanym.vercel.app/api/bot');
  assert.equal(calls[0].method, 'setWebhook');

  // Первый запуск — хэша нет, выполняются все шаги и сохраняется profile_hash
  calls.length = 0;
  const firstRun = await syncBotProfile({
    force: false,
    deps: {
      api: mockApi,
      config,
      getMeta: async () => savedHash,
      setMeta: async (_k, v) => {
        savedHash = v;
      },
      renderLogoPng: async () => Buffer.from('fake-png'),
    },
  });
  assert.equal(firstRun.skipped, false);
  assert.equal(firstRun.hashUpdated, true);
  assert.equal(savedHash, computeProfileHash());
  assert.ok(calls.some((c) => c.method === 'setMyProfilePhoto'));
  assert.ok(calls.some((c) => c.method === 'setMyName'));

  // Второй запуск при том же хэше — шаги b–g пропускаются
  calls.length = 0;
  const secondRun = await syncBotProfile({
    force: false,
    deps: {
      api: mockApi,
      config,
      getMeta: async () => savedHash,
      setMeta: async (_k, v) => {
        savedHash = v;
      },
      renderLogoPng: async () => Buffer.from('fake-png'),
    },
  });
  assert.equal(secondRun.skipped, true);
  assert.equal(calls.length, 0);

  // Ошибка чтения Supabase -> выполняются все шаги без падения;
  // Ошибка в setMyDescription -> остальные шаги всё равно выполняются, хэш не перезаписывается
  failDescription = true;
  calls.length = 0;
  const failedStepRun = await syncBotProfile({
    force: false,
    deps: {
      api: mockApi,
      config,
      getMeta: async () => {
        throw new Error('DB offline');
      },
      setMeta: async () => {
        throw new Error('DB offline');
      },
      renderLogoPng: async () => Buffer.from('fake-png'),
    },
  });
  assert.equal(failedStepRun.skipped, false);
  assert.equal(failedStepRun.hashUpdated, false);
  assert.ok(calls.some((c) => c.method === 'setMyShortDescription'));
  assert.ok(calls.some((c) => c.method === 'setMyProfilePhoto'));
  const reportText = formatSyncReport(failedStepRun);
  assert.match(reportText, /setMyDescription: ошибка/);
});

test('approved keyboard, subscription toggle, and /refresh admin command work end-to-end', async () => {
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });

  const subscribers = new Set<number>();
  let refreshCalls = 0;

  const bot = createBot(
    config,
    {
      store,
      syncProfile: async () => {
        refreshCalls += 1;
        return {
          skipped: false,
          hash: 'abc',
          hashUpdated: true,
          results: [{ step: 'setMyDescription', ok: true }],
        };
      },
    },
    {
      now: () => new Date('2026-12-01T10:00:00Z'),
      subscriptions: {
        async subscribeUser(id) {
          subscribers.add(id);
        },
        async unsubscribeUser(id) {
          subscribers.delete(id);
        },
        async toggleSubscriber(id) {
          if (subscribers.has(id)) {
            subscribers.delete(id);
            return false;
          }
          subscribers.add(id);
          return true;
        },
      },
      digest: {
        async getExpiringStockRows() {
          return [];
        },
        async getDigestDays() {
          return 90;
        },
        async setDigestDays() {},
        async getLastSync() {
          return '01.12.2026 08:00';
        },
        async getLastSyncIso() {
          return '2026-12-01T03:00:00Z';
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // Pending-пользователь НЕ получает клавиатуру
  await bot.handleUpdate(makeMessageUpdate(100, 6001, '/start', 'Гость', 'guest'));
  const pendingReply = calls.find((c) => c.payload.chat_id === 6001);
  assert.equal(pendingReply?.payload.reply_markup, undefined);

  // Одобренный пользователь получает постоянную клавиатуру на /start и /help
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(101, 5001, '/start'));
  const startReply = calls.at(-1)?.payload;
  assert.match(String(startReply?.text), /просто напишите название препарата/);
  assert.equal((startReply?.reply_markup as { is_persistent?: boolean })?.is_persistent, true);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(102, 5001, KEYBOARD_BUTTONS.expiring));
  assert.equal(
    calls.at(-1)?.payload.text,
    'Сегодня нет препаратов с истекающим сроком',
  );

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(103, 5001, KEYBOARD_BUTTONS.search));
  assert.match(String(calls.at(-1)?.payload.text), /Напишите название препарата/);

  // Подписка/отписка и справка работают через команды /subscribe, /unsubscribe и /help
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(104, 5001, '/subscribe'));
  assert.equal(subscribers.has(5001), true);
  assert.match(String(calls.at(-1)?.payload.text), /подписались/i);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(105, 5001, '/unsubscribe'));
  assert.equal(subscribers.has(5001), false);
  assert.match(String(calls.at(-1)?.payload.text), /отписались/i);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(108, 5001, '/help'));
  assert.match(String(calls.at(-1)?.payload.text), /Справка по работе с ботом/);
  assert.equal((calls.at(-1)?.payload.reply_markup as { is_persistent?: boolean })?.is_persistent, true);

  // Не-админ не может вызвать /refresh
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(106, 5001, '/refresh'));
  assert.equal(refreshCalls, 0);
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  // Админ вызывает /refresh -> выполняется syncProfile и возвращается отчёт
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(107, 1001, '/refresh'));
  assert.equal(refreshCalls, 1);
  assert.match(String(calls.at(-1)?.payload.text), /setMyDescription: ok/);
});

test('stockImport parses CSV (UTF-8, UTF-16, windows-1251, delimiters), deduplicates, filters <=0, and parses JSON', () => {
  // 1. Пример 1C CSV с кавычками, запятыми и переносами строк внутри поля, пробелами в числах и 0001-01-01
  const csvSample = [
    'Код,Номенклатура,Склад,СерияИДанные,СрокГодности,Остаток,Сумма',
    '00000048855,"1-просветный   катетер\t(F4)",Основной,"В4004, 01.05.27, ИНДИЯ , 19 800,00",2027-05-01,"670,000","13\u00A0266\u00A0000,00"',
    // Дубликат по code + series + expiry_date -> объединится
    '00000048855,"1-просветный катетер (F4)",Филиал,"В4004, 01.05.27, ИНДИЯ , 19 800,00",01.05.27,30,500000',
    // Пустой срок 0001-01-01 и многострочное имя
    '0000001,"Бинт\nстерильный",Основной,S-1,0001-01-01,10,1500',
    // Год < 1900 -> null, и остаток <= 0 после объединения
    '0000002,"Очень длинное наименование лекарственного препарата для проверки обрезки",Основной,S-2,1899-12-31,5,100',
    '0000002,"Очень длинное наименование лекарственного препарата для проверки обрезки",Основной,S-2,1850-01-01,-5,-100',
    // Некорректные строки (нет названия, нечисловой остаток)
    '0000003,"",Основной,S-3,2026-10-10,5,100',
    '0000004,"Парацетамол",Основной,S-4,2026-10-10T12:00:00,нечисло,100',
  ].join('\n');

  const csvReport = parseStockFile(Buffer.from(csvSample, 'utf8'), 'stock.csv');
  assert.equal(csvReport.totalSourceRows, 7);
  assert.equal(csvReport.mergedDuplicates, 2); // 1 дубль на 48855 и 1 дубль на 0000002
  assert.equal(csvReport.skippedCount, 2);
  assert.equal(csvReport.skippedExamples.length, 2);
  assert.equal(csvReport.loadedRows, 2);
  assert.equal(csvReport.withoutExpiryCount, 1);
  assert.equal(csvReport.missingExpiryColumn, false);
  assert.equal(csvReport.zeroOrNegativeItems.length, 1);

  const first = csvReport.rows[0];
  assert.equal(first.code, '00000048855');
  assert.equal(first.nomenclature, '1-просветный катетер (F4)');
  assert.equal(first.expiry_date, '2027-05-01');
  assert.equal(first.quantity, 700);
  assert.equal(first.amount, 13766000);

  const second = csvReport.rows[1];
  assert.equal(second.nomenclature, 'Бинт стерильный');
  assert.equal(second.expiry_date, null);

  const reportText = formatStockUploadReport(csvReport, {
    previousCount: 100,
    newCount: csvReport.loadedRows,
    lastSync: '01.12.2026 15:30',
  });
  assert.match(reportText, /Объединено дублей: 2/);
  assert.match(reportText, /Позиций без срока годности: 1/);
  assert.match(reportText, /проверить в 1С/);
  assert.match(reportText, /Очень длинное наименование лекарственно…/);

  // 2. Разделитель ';' и отсутствие колонки срока годности
  const semicolonCsv = 'nomenclature;quantity\n"Аспирин 500 мг";12,5\n';
  const noExpiryReport = parseStockFile(Buffer.from(semicolonCsv, 'utf8'), 'noexp.csv');
  assert.equal(noExpiryReport.missingExpiryColumn, true);
  assert.equal(noExpiryReport.detectedDelimiter, ';');
  assert.equal(noExpiryReport.rows[0].quantity, 12.5);
  const warnText = formatStockUploadReport(noExpiryReport, {
    previousCount: 0,
    newCount: 1,
    lastSync: '01.12.2026 15:31',
  });
  assert.match(warnText, /отсутствует колонка срока годности/);

  // 3. Кодировка UTF-16 LE BOM и разделитель \t
  const tsvText = 'Код\tНоменклатура\tОстаток\n1\tНо-шпа\t4\n';
  const utf16LeBom = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(tsvText, 'utf16le'),
  ]);
  const utf16Report = parseStockFile(utf16LeBom, 'utf16.csv');
  assert.equal(utf16Report.detectedEncoding, 'utf-16le');
  assert.equal(utf16Report.detectedDelimiter, '\t');
  assert.equal(utf16Report.rows[0].nomenclature, 'Но-шпа');

  // 4. Кодировка windows-1251 (байты для "Номенклатура;Остаток\nАнальгин;5")
  const win1251Bytes = Buffer.from([
    0xcd, 0xee, 0xec, 0xe5, 0xed, 0xea, 0xeb, 0xe0, 0xf2, 0xf3, 0xf0, 0xe0, 0x3b,
    0xce, 0xf1, 0xf2, 0xe0, 0xf2, 0xee, 0xea, 0x0a,
    0xc0, 0xed, 0xe0, 0xeb, 0xfc, 0xe3, 0xe8, 0xed, 0x3b, 0x35,
  ]);
  const winReport = parseStockFile(win1251Bytes, 'win1251.csv');
  assert.equal(winReport.detectedEncoding, 'windows-1251');
  assert.equal(winReport.rows[0].nomenclature, 'Анальгин');
  assert.equal(winReport.rows[0].quantity, 5);

  // 5. Нехватка обязательной колонки -> StockImportError с найденными заголовками
  assert.throws(
    () => parseStockFile(Buffer.from('Код,Склад\n1,Аптека\n', 'utf8'), 'bad.csv'),
    (err: unknown) =>
      err instanceof StockImportError &&
      err.message.includes('Код, Склад') &&
      err.message.includes('Номенклатура'),
  );

  // 6. JSON-массив проходит через ту же очистку
  const jsonPayload = JSON.stringify([
    {
      Код: '007',
      Номенклатура: 'Ибупрофен   400',
      СерияИДанные: 'A1',
      СрокГодности: '15.08.2028',
      Остаток: '1 200,5',
      Сумма: '50 000,25',
    },
  ]);
  const jsonReport = parseStockFile(Buffer.from(jsonPayload, 'utf8'), 'stock.json');
  assert.equal(jsonReport.loadedRows, 1);
  assert.equal(jsonReport.rows[0].expiry_date, '2028-08-15');
  assert.equal(jsonReport.rows[0].quantity, 1200.5);
  assert.equal(jsonReport.rows[0].amount, 50000.25);
});

test('document upload RBAC, force caption, /undo command, and cron stale reminder', async () => {
  const config = makeTestConfig({ adminIds: [1001, 1002] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });
  await store.upsertUserStatus({
    telegramId: 5002,
    status: 'blocked',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });

  const csvBytes = Buffer.from('Номенклатура,Остаток\nАспирин,10\n', 'utf8');
  let dropProtectionActive = true;
  let lastForceFlag: boolean | undefined;
  let backupAvailable = true;

  const bot = createBot(
    config,
    {
      store,
      undoStock: async () => {
        if (!backupAvailable) {
          throw new Error('Ошибка undo_stock: NO_BACKUP: Резервная копия пуста');
        }
        return {
          restored_count: 150,
          previous_count: 10,
          restored_from: '30.11.2026 08:15',
        };
      },
    },
    {
      downloadDocument: async () => csvBytes,
      replaceStock: async (params) => {
        lastForceFlag = params.force;
        if (dropProtectionActive && !params.force) {
          throw new Error(
            'Ошибка replace_stock: DROP_PROTECTION: Новых строк меньше 50%',
          );
        }
        return {
          previous_count: 100,
          new_count: params.rows.length,
          last_sync: '01.12.2026 16:00',
        };
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  function makeDocumentUpdate(
    updateId: number,
    userId: number,
    fileName = 'stock.csv',
    caption?: string,
  ) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private' as const, first_name: 'User' },
        from: { id: userId, is_bot: false, first_name: 'User' },
        caption,
        document: {
          file_id: `file_${updateId}`,
          file_unique_id: `uniq_${updateId}`,
          file_name: fileName,
          mime_type: 'text/csv',
          file_size: csvBytes.length,
        },
      },
    };
  }

  // 1. Одобренный (не админ) и гость получают «Нет прав на загрузку данных», blocked молчит
  calls.length = 0;
  await bot.handleUpdate(makeDocumentUpdate(200, 5001));
  assert.equal(calls.at(-1)?.payload.text, 'Нет прав на загрузку данных');

  calls.length = 0;
  await bot.handleUpdate(makeDocumentUpdate(201, 6001));
  assert.equal(calls.at(-1)?.payload.text, 'Нет прав на загрузку данных');

  calls.length = 0;
  await bot.handleUpdate(makeDocumentUpdate(202, 5002));
  assert.equal(calls.length, 0);

  // 2. Админ присылает файл без force -> срабатывает DROP_PROTECTION
  calls.length = 0;
  await bot.handleUpdate(makeDocumentUpdate(203, 1001, 'stock.csv'));
  assert.equal(lastForceFlag, false);
  assert.match(String(calls.at(-1)?.payload.text), /меньше 50%/);
  assert.match(String(calls.at(-1)?.payload.text), /force/);

  // 3. Админ присылает тот же файл с caption "force" -> обновление проходит и приходит отчёт
  calls.length = 0;
  await bot.handleUpdate(makeDocumentUpdate(204, 1001, 'stock.csv', 'force'));
  assert.equal(lastForceFlag, true);
  assert.match(String(calls.at(-1)?.payload.text), /Остатки успешно обновлены/);

  // 4. Команда /undo запрещена не-админу, админ откатывает и получает количество и время
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(205, 5001, '/undo'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(206, 1001, '/undo'));
  assert.match(String(calls.at(-1)?.payload.text), /150 строк/);
  assert.match(String(calls.at(-1)?.payload.text), /30\.11\.2026 08:15/);

  backupAvailable = false;
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(207, 1001, '/undo'));
  assert.match(String(calls.at(-1)?.payload.text), /Резервная копия пуста/);

  // 5. Cron digest: напоминание админам, если last_sync старше 2 дней
  const parsedAlmaty = parseLastSyncTimestamp(null, '28.11.2026 08:00');
  assert.ok(parsedAlmaty);
  assert.equal(
    getStaleDays(parsedAlmaty, new Date('2026-12-01T09:00:00+05:00')),
    3,
  );

  const sentReminders: Array<{ chatId: number; text: string }> = [];
  const staleResult = await runDigest({
    config,
    now: () => new Date('2026-12-01T08:00:00Z'),
    getMeta: async (key) => (key === 'last_sync_iso' ? '2026-11-28T03:00:00Z' : null),
    setMeta: async () => {},
    getExpiringStock: async () => [],
    listSubscribers: async () => [],
    listApprovedUserIds: async () => new Set(),
    sendMessage: async (chatId, text) => {
      sentReminders.push({ chatId, text });
    },
    sendDocument: async () => {},
    sleep: async () => {},
  });
  assert.equal(staleResult.staleDays, 3);
  assert.equal(staleResult.notifiedAdmins, 2);
  assert.equal(
    sentReminders[0].text,
    'Данные не обновлялись 3 дней, пришлите свежий файл',
  );

  sentReminders.length = 0;
  const freshResult = await runDigest({
    config,
    now: () => new Date('2026-12-01T08:00:00Z'),
    getMeta: async (key) => (key === 'last_sync_iso' ? '2026-11-30T10:00:00Z' : null),
    setMeta: async () => {},
    getExpiringStock: async () => [],
    listSubscribers: async () => [],
    listApprovedUserIds: async () => new Set(),
    sendMessage: async (chatId, text) => {
      sentReminders.push({ chatId, text });
    },
    sendDocument: async () => {},
    sleep: async () => {},
  });
  assert.equal(freshResult.staleDays, null);
  assert.equal(freshResult.notifiedAdmins, 0);
  assert.equal(sentReminders.length, 0);
});

test('stockImport strips NUL bytes and formatSafeDbErrorForAdmin masks secrets and explains SQL errors', async () => {
  const { formatSafeDbErrorForAdmin } = await import('./db');

  const csvWithNul = Buffer.from(
    'Код,Номенклатура,Остаток\n01\u0000,"Аспирин\u0000 500",10\n',
    'utf8',
  );
  const parsed = parseStockFile(csvWithNul, 'nul.csv');
  assert.equal(parsed.rows[0].code, '01');
  assert.equal(parsed.rows[0].nomenclature, 'Аспирин 500');

  const missingFnMsg = formatSafeDbErrorForAdmin(
    new Error(
      'Ошибка replace_stock: Could not find the function public.replace_stock(force, rows, uploaded_by) in the schema cache | code=PGRST202',
    ),
  );
  assert.match(missingFnMsg, /supabase\/schema\.sql/);
  assert.match(missingFnMsg, /PGRST202/);

  const maskedMsg = formatSafeDbErrorForAdmin(
    new Error('Ошибка с ключом super_secret_key_123 и bot99999:AbCdEf123456'),
    ['super_secret_key_123'],
  );
  assert.equal(maskedMsg.includes('super_secret_key_123'), false);
  assert.equal(maskedMsg.includes('AbCdEf123456'), false);
  assert.match(maskedMsg, /\[HIDDEN\]/);
});

test('stockSearch formats HTML safely, groups thousands, marks duplicates, enforces 4096 limit, and renders card', async () => {
  const {
    daysUntilExpiry,
    escapeTelegramHtml,
    formatItemCardView,
    formatQuantity,
    formatSearchResultsView,
    formatSeriesDisplay,
    getAlmatyTodayIso,
    normalizeSearchQuery,
  } = await import('./stockSearch');

  // 1. Нормализация, экранирование HTML и форматирование чисел с пробелом тысяч
  assert.equal(
    normalizeSearchQuery('Сандиммун® Неорал® 100 мг (№50)'),
    'сандиммун неорал 100 мг 50',
  );
  assert.equal(
    escapeTelegramHtml('Раствор <A> & "B" > C'),
    'Раствор &lt;A&gt; &amp; "B" &gt; C',
  );
  assert.equal(formatQuantity(19450), '19 450');
  assert.equal(formatQuantity(1234.5), '1 234,5');
  assert.equal(formatQuantity(100.0), '100');

  // 2. Разбор строки серии по запятым (номер [маркир.] · СТРАНА, без даты и цены)
  assert.equal(
    formatSeriesDisplay('В4004, 01.05.27, ИНДИЯ , 19 800,00', false),
    'В4004 · ИНДИЯ',
  );
  assert.equal(
    formatSeriesDisplay('PR1441 маркир., 28.02.27, ГЕРМАНИЯ, 15 000,00', false),
    'PR1441 маркир. · ГЕРМАНИЯ',
  );
  assert.equal(
    formatSeriesDisplay('PR1441, маркир., 28.02.27, ГЕРМАНИЯ, 15000', false),
    'PR1441 маркир. · ГЕРМАНИЯ',
  );
  assert.equal(
    formatSeriesDisplay('В4004, 01.05.27, ИНДИЯ , 19 800,00', true),
    'В4004, 01.05.27, ИНДИЯ , 19 800,00',
  );

  // 3. Расчёт даты по Asia/Almaty (UTC+5)
  const almatyDate = getAlmatyTodayIso(new Date('2026-12-01T20:00:00Z'));
  assert.equal(almatyDate, '2026-12-02');
  assert.equal(daysUntilExpiry('2026-12-01', almatyDate), -1);
  assert.equal(daysUntilExpiry('2026-12-10', almatyDate), 8);

  // 4. Двухстрочный список результатов, 4 коротких статуса срока, дубли (код …NNNN) и HTML-экранирование
  const listView = formatSearchResultsView({
    query: 'натрия <тест>',
    page: 1,
    totalCount: 21,
    pageSize: 8,
    digestDays: 90,
    now: new Date('2026-12-01T10:00:00Z'),
    items: [
      {
        item_key: '00000011111',
        code: '00000011111',
        nomenclature: 'Очень длинное наименование раствора натрия хлорида & <примеси> которое точно превышает восемьдесят символов',
        total_quantity: 100,
        nearest_expiry: '2027-02-28',
        is_fuzzy: false,
      },
      {
        item_key: '00000022222',
        code: '00000022222',
        nomenclature: 'Натрия хлорид 0.9%',
        total_quantity: 972,
        nearest_expiry: '2026-11-30',
        is_fuzzy: false,
      },
      {
        item_key: '00000033333',
        code: '00000033333',
        nomenclature: 'Натрия хлорид 0.9%',
        total_quantity: 6565,
        nearest_expiry: '2029-08-20',
        is_fuzzy: false,
      },
      {
        item_key: '00000044444',
        code: '00000044444',
        nomenclature: 'Натрия гидрокарбонат',
        total_quantity: 40,
        nearest_expiry: null,
        is_fuzzy: false,
      },
    ],
  });
  assert.match(listView.text, /^Найдено 21 по запросу «натрия &lt;тест&gt;»/);
  assert.match(
    listView.text,
    /1\. .+?&amp; &lt;примеси&gt;.+?…\n   📦 <b>100 шт\.<\/b> · ⚠️ до 28\.02\.2027/,
  );
  assert.match(
    listView.text,
    /2\. Натрия хлорид 0\.9% \(код …2222\)\n   📦 <b>972 шт\.<\/b> · ❌ просрочен$/m,
  );
  assert.match(
    listView.text,
    /3\. Натрия хлорид 0\.9% \(код …3333\)\n   📦 <b>6 565 шт\.<\/b> · ✅ до 20\.08\.2029/,
  );
  assert.match(
    listView.text,
    /4\. Натрия гидрокарбонат\n   📦 <b>40 шт\.<\/b> · срок не указан/,
  );

  const rows = listView.replyMarkup.inline_keyboard;
  assert.deepEqual(
    rows[0].map((b) => (b as { text: string }).text),
    ['1', '2', '3', '4'],
  );
  assert.deepEqual(
    rows[1].map((b) => ({
      text: (b as { text: string }).text,
      data: (b as { callback_data: string }).callback_data,
    })),
    [
      { text: 'Стр. 1/3', data: 'noop' },
      { text: 'Вперёд ➡️', data: 'p:2' },
    ],
  );

  // 5. Лимит Telegram 4096 символов: при большом HTML-расширении (&, <, >) названия автоматически ужимаются
  const heavyItems = Array.from({ length: 8 }, (_, idx) => ({
    item_key: `00000${idx}`,
    code: `00000${idx}`,
    nomenclature: `${'<&>'.repeat(40)} препарат ${idx}`,
    total_quantity: 1000,
    nearest_expiry: '2027-02-28',
    is_fuzzy: false,
  }));
  const boundedList = formatSearchResultsView({
    query: '<&>'.repeat(1200),
    page: 1,
    totalCount: 8,
    items: heavyItems,
    digestDays: 90,
    now: new Date('2026-12-01T10:00:00Z'),
  });
  assert.ok(boundedList.text.length <= 4096);

  // 6. Заголовок is_fuzzy и предупреждение «Уточните запрос.» при > 30 результатах
  const fuzzyManyView = formatSearchResultsView({
    query: 'парацитамол',
    page: 2,
    totalCount: 35,
    pageSize: 8,
    isFuzzy: true,
    digestDays: 90,
    now: new Date('2026-12-01T10:00:00Z'),
    items: [
      {
        item_key: '00000055555',
        code: '00000055555',
        nomenclature: 'Парацетамол 500 мг',
        total_quantity: 120,
        nearest_expiry: null,
        is_fuzzy: true,
      },
    ],
  });
  assert.match(fuzzyManyView.text, /^Точных совпадений нет\. Возможно, вы искали:\nУточните запрос\./);

  // 7. Карточка: HTML-экранирование, код в <code>, жирный общий остаток и остаток серий, полные статусы срока
  const smallCard = formatItemCardView({
    nomenclature: 'Раствор <A&B>',
    code: '00000049001',
    seriesRows: [
      { code: '00000049001', nomenclature: 'Раствор <A&B>', series: 'S<1>, 1 500,00', expiry_date: null, quantity: 1000 },
      { code: '00000049001', nomenclature: 'Раствор <A&B>', series: 'OLD01, 01.11.25, ШВЕЙЦАРИЯ, 1 500,00', expiry_date: '2025-10-31', quantity: 5 },
      { code: '00000049001', nomenclature: 'Раствор <A&B>', series: 'PR1441, 28.02.27, ГЕРМАНИЯ, 19 800,00', expiry_date: '2027-02-28', quantity: 100 },
      { code: '00000049001', nomenclature: 'Раствор <A&B>', series: 'OK01, 01.05.28, ИНДИЯ, 19 800,00', expiry_date: '2028-05-01', quantity: 2000 },
    ],
    lastSync: '01.12.2026 16:57',
    digestDays: 90,
    showPrices: false,
    backToPage: 2,
    now: new Date('2026-12-01T10:00:00Z'),
  });
  assert.match(smallCard.text, /^💊 <b>Раствор &lt;A&amp;B&gt;<\/b>/);
  assert.match(smallCard.text, /Код: <code>00000049001<\/code> · Всего: <b>3 105 шт\.<\/b>/);
  assert.match(
    smallCard.text,
    /• OLD01 · ШВЕЙЦАРИЯ\n   <b>5 шт\.<\/b> · ❌ просрочен 31\.10\.2025/,
  );
  assert.match(
    smallCard.text,
    /• PR1441 · ГЕРМАНИЯ\n   <b>100 шт\.<\/b> · ⚠️ истекает 28\.02\.2027 \(через 89 дн\.\)/,
  );
  assert.match(
    smallCard.text,
    /• OK01 · ИНДИЯ\n   <b>2 000 шт\.<\/b> · ✅ годен до 01\.05\.2028/,
  );
  assert.match(
    smallCard.text,
    /• S&lt;1&gt;\n   <b>1 000 шт\.<\/b> · срок не указан/,
  );
  assert.equal(smallCard.text.includes('19 800,00'), false);
  const backBtn = smallCard.replyMarkup?.inline_keyboard[0][0] as {
    text: string;
    callback_data: string;
  };
  assert.equal(backBtn.text, '⬅️ К результатам');
  assert.equal(backBtn.callback_data, 'p:2');

  const noCodeCard = formatItemCardView({
    nomenclature: 'Бинт',
    code: null,
    seriesRows: [
      { code: null, nomenclature: 'Бинт', series: null, expiry_date: null, quantity: 10 },
    ],
    lastSync: null,
  });
  assert.match(noCodeCard.text, /Код: не указан · Всего: <b>10 шт\.<\/b>/);

  const manySeriesRows = Array.from({ length: 27 }, (_, idx) => ({
    code: '00000048855',
    nomenclature: 'Катетер F4',
    series: `S-${idx + 1}, 01.05.28, ИНДИЯ, 1 500,00`,
    expiry_date: '2028-05-01',
    quantity: 2,
  }));
  const cappedCard = formatItemCardView({
    nomenclature: 'Катетер F4',
    code: '00000048855',
    seriesRows: manySeriesRows,
    lastSync: '01.12.2026 16:57',
    digestDays: 90,
    showPrices: false,
    backToPage: 1,
    now: new Date('2026-12-01T10:00:00Z'),
  });
  assert.match(cappedCard.text, /Всего: <b>54 шт\.<\/b>/);
  assert.match(cappedCard.text, /… и ещё 2 сер\. \(скрыто\)/);
});

test('manual search end-to-end flow: HTML parse_mode, short query, empty, single-item card, fuzzy list, multi-page navigation, noop, and callback RBAC', async () => {
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });
  await store.upsertUserStatus({
    telegramId: 5002,
    status: 'blocked',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });

  const userStates = new Map<number, { telegram_id: number; last_query: string | null; last_page: number; updated_at: string }>();

  const multiItems = Array.from({ length: 10 }, (_, idx) => ({
    item_key: `000${idx + 1}`,
    code: `000${idx + 1}`,
    nomenclature: `Препарат №${idx + 1}`,
    total_quantity: (idx + 1) * 500,
    nearest_expiry: '2027-06-01',
    is_fuzzy: false,
  }));

  const bot = createBot(
    config,
    { store },
    {
      now: () => new Date('2026-12-01T10:00:00Z'),
      search: {
        async getUserState(telegramId) {
          return userStates.get(telegramId) ?? null;
        },
        async saveUserState({ telegramId, lastQuery, lastPage }) {
          userStates.set(telegramId, {
            telegram_id: telegramId,
            last_query: lastQuery,
            last_page: lastPage ?? 1,
            updated_at: '2026-12-01T10:00:00Z',
          });
        },
        async getLastSync() {
          return '01.12.2026 16:57';
        },
        async getDigestDays() {
          return 90;
        },
        async searchItems({ query, limit = 8, offset = 0 }) {
          if (query === 'пусто') {
            return { items: [], totalCount: 0, isFuzzy: false };
          }
          if (query === 'один') {
            return { items: [multiItems[0]], totalCount: 1, isFuzzy: false };
          }
          if (query === 'опечатка') {
            return {
              items: [{ ...multiItems[0], is_fuzzy: true }],
              totalCount: 1,
              isFuzzy: true,
            };
          }
          return {
            items: multiItems.slice(offset, offset + limit),
            totalCount: multiItems.length,
            isFuzzy: false,
          };
        },
        async getCardRows(itemKey) {
          if (itemKey === 'missing') {
            return [];
          }
          return [
            {
              code: itemKey,
              nomenclature: `Препарат ${itemKey}`,
              series: 'В4004, 01.05.27, ИНДИЯ , 19 800,00',
              expiry_date: '2027-05-01',
              quantity: 1250,
            },
          ];
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // 1. Запрос короче 2 символов -> подсказка
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(300, 5001, 'а'));
  assert.match(String(calls.at(-1)?.payload.text), /минимум 2 символа/i);

  // 2. Неизвестная команда не считается поисковым запросом
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(301, 5001, '/unknowncmd'));
  assert.match(String(calls.at(-1)?.payload.text), /Неизвестная команда/);

  // 3. Пустой поиск
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(302, 5001, 'пусто'));
  assert.match(String(calls.at(-1)?.payload.text), /Ничего не найдено по запросу «пусто»/);

  // 4. Ровно одна точная позиция -> сразу карточка с parse_mode: 'HTML' и кодом в <code>
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(303, 5001, 'один'));
  const singleReply = calls.at(-1)?.payload;
  assert.equal(singleReply?.parse_mode, 'HTML');
  const singleCardText = String(singleReply?.text);
  assert.match(singleCardText, /^💊 <b>Препарат 0001<\/b>/);
  assert.match(singleCardText, /Код: <code>0001<\/code> · Всего: <b>1 250 шт\.<\/b>/);
  assert.match(singleCardText, /В4004 · ИНДИЯ/);
  assert.equal(singleCardText.includes('19 800,00'), false);
  assert.equal(singleReply?.reply_markup, undefined);

  // 5. Нечёткий результат -> показывается список с parse_mode: 'HTML' и предупреждением
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(310, 5001, 'опечатка'));
  assert.equal(calls.at(-1)?.payload.parse_mode, 'HTML');
  assert.match(String(calls.at(-1)?.payload.text), /Точных совпадений нет\. Возможно, вы искали:/);

  // 6. Много результатов -> HTML-список с кнопками 1..8, затем p:2, затем noop, затем i:0009 -> карточка с возвратом на p:2
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(304, 5001, 'препарат'));
  const listReply = calls.at(-1)?.payload;
  assert.equal(listReply?.parse_mode, 'HTML');
  assert.match(String(listReply?.text), /Найдено 10 по запросу «препарат»/);
  assert.match(String(listReply?.text), /1\. Препарат №1\n   📦 <b>500 шт\.<\/b> · ✅ до 01\.06\.2027/);
  const listMarkup = listReply?.reply_markup as {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
  assert.equal(listMarkup.inline_keyboard[0].length, 8);
  assert.equal(listMarkup.inline_keyboard[1][0].callback_data, 'noop');
  assert.equal(userStates.get(5001)?.last_query, 'препарат');
  assert.equal(userStates.get(5001)?.last_page, 1);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(311, 5001, 'noop'));
  assert.equal(calls.some((c) => c.method === 'answerCallbackQuery'), true);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(305, 5001, 'p:2'));
  const page2Edit = calls.find((c) => c.method === 'editMessageText')?.payload;
  assert.equal(page2Edit?.parse_mode, 'HTML');
  assert.match(String(page2Edit?.text), /Найдено 10 по запросу «препарат»/);
  const page2Markup = page2Edit?.reply_markup as {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
  assert.equal(page2Markup.inline_keyboard[1][1].text, 'Стр. 2/2');
  assert.equal(userStates.get(5001)?.last_page, 2);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(306, 5001, 'i:0009'));
  const cardEdit = calls.find((c) => c.method === 'editMessageText')?.payload;
  assert.equal(cardEdit?.parse_mode, 'HTML');
  assert.match(String(cardEdit?.text), /Код: <code>0009<\/code> · Всего: <b>1 250 шт\.<\/b>/);
  const backMarkup = cardEdit?.reply_markup as {
    inline_keyboard: Array<Array<{ callback_data: string }>>;
  };
  assert.equal(backMarkup.inline_keyboard[0][0].callback_data, 'p:2');

  // 7. Проверка доступа к callback-кнопкам
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(307, 5002, 'i:0009'));
  assert.equal(calls.length, 0);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(308, 6001, 'i:0009'));
  assert.match(String(calls.at(-1)?.payload.text), /не одобрен/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(309, 5001, 'access:approve:6001'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);
});

test('digest module builds groups, mobile format, HTML escaping, 4000-char boundary splits, and >60 CSV with BOM', async () => {
  const { addDaysIso, buildDigestReport, parseSetDaysArg } = await import('./digest');

  assert.equal(addDaysIso('2026-12-01', 90), '2027-03-01');
  assert.equal(parseSetDaysArg('/setdays 45'), 45);
  assert.equal(parseSetDaysArg('/setdays@pharmacy_bot 7'), 7);
  assert.equal(parseSetDaysArg('/setdays 365'), 365);
  assert.equal(parseSetDaysArg('/setdays 6'), null);
  assert.equal(parseSetDaysArg('/setdays 366'), null);
  assert.equal(parseSetDaysArg('/setdays abc'), null);
  assert.equal(parseSetDaysArg('/setdays'), null);

  // 1. Обычный отчёт: фильтрация null/<=0/>digestDays, 3 группы (пустые не выводятся), сортировка, старые данные
  const report = buildDigestReport({
    now: new Date('2026-12-01T03:00:00Z'), // 08:00 Asia/Almaty
    digestDays: 90,
    lastSyncFormatted: '27.11.2026 10:00',
    lastSyncIso: '2026-11-27T05:00:00Z',
    rows: [
      { code: '1', nomenclature: 'Без срока', series: 'S0', expiry_date: null, quantity: 10 },
      { code: '2', nomenclature: 'Нулевой остаток', series: 'S0', expiry_date: '2026-12-10', quantity: 0 },
      { code: '3', nomenclature: 'Дальний срок', series: 'S0', expiry_date: '2027-05-01', quantity: 10 },
      { code: '4', nomenclature: 'Натрия <хлорид> & B очень длинное название препарата которое нужно обрезать ровно до шестидесяти знаков', series: 'B4004, 15.11.26, ИНДИЯ, 19 800,00', expiry_date: '2026-11-15', quantity: 972 },
      { code: '5', nomenclature: 'Аспирин кардио', series: 'A1, 15.11.26, ГЕРМАНИЯ, 500,00', expiry_date: '2026-11-15', quantity: 50 },
      { code: '6', nomenclature: 'Цефтриаксон', series: 'C99 маркир., 15.01.27, КАЗАХСТАН, 1 200,00', expiry_date: '2027-01-15', quantity: 1200 },
    ],
  });

  assert.deepEqual(report.counts, {
    expired: 2,
    urgent: 0,
    upcoming: 1,
    total: 3,
  });
  assert.equal(report.csvBuffer, null);
  assert.equal(report.messages.length, 1);

  const msg = report.messages[0];
  assert.match(msg, /^⚠️ Данные не обновлялись с 27\.11\.2026/);
  assert.match(msg, /📅 <b>Сроки годности на 01\.12\.2026<\/b>/);
  assert.match(msg, /Просрочено: 2 · до 30 дн\.: 0 · 31–90 дн\.: 1/);
  assert.match(msg, /Данные на: 27\.11\.2026 10:00/);
  // Пустая группа «⚠️ До 30 дней» не выводится
  assert.equal(msg.includes('⚠️ До 30 дней'), false);
  assert.match(msg, /<b>❌ Просрочено<\/b>/);
  assert.match(msg, /<b>🟡 31–90 дней<\/b>/);
  // Внутри группы сортировка по дате, затем по названию (Аспирин перед Натрия)
  const aspirinIdx = msg.indexOf('Аспирин кардио');
  const sodiumIdx = msg.indexOf('Натрия &lt;хлорид&gt; &amp; B');
  assert.ok(aspirinIdx > 0 && sodiumIdx > aspirinIdx);
  // Формат просроченной позиции и очистка серии от цены и даты
  assert.match(
    msg,
    /• Аспирин кардио\n  A1 · ГЕРМАНИЯ · 15\.11\.2026 \(просрочен\) · <b>50 шт\.<\/b>/,
  );
  assert.match(
    msg,
    /• Цефтриаксон\n  C99 маркир\. · КАЗАХСТАН · 15\.01\.2027 \(45 дн\.\) · <b>1 200 шт\.<\/b>/,
  );
  assert.equal(msg.includes('19 800,00'), false);

  // 2. Разбивка длинного списка <= 60 позиций по лимиту ~4000 символов без разрыва позиции
  const chunkRows = Array.from({ length: 45 }, (_, idx) => ({
    code: `C${idx}`,
    nomenclature: `Препарат длинного списка для проверки переноса №${String(idx + 1).padStart(2, '0')} раствор`,
    series: `SER-${idx + 100}, 20.12.26, ШВЕЙЦАРИЯ, 25 000,00`,
    expiry_date: '2026-12-20',
    quantity: 100 + idx,
  }));
  const chunkedReport = buildDigestReport({
    now: new Date('2026-12-01T03:00:00Z'),
    digestDays: 90,
    lastSyncFormatted: '01.12.2026 07:00',
    lastSyncIso: '2026-12-01T02:00:00Z',
    rows: chunkRows,
  });
  assert.equal(chunkedReport.csvBuffer, null);
  assert.ok(chunkedReport.messages.length >= 2);
  for (const part of chunkedReport.messages) {
    assert.ok(part.length <= 4000);
    // Каждая позиция целиком (вторая строка всегда следует за строкой с «• »)
    const lines = part.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].startsWith('• ')) {
        assert.ok(lines[i + 1]?.startsWith('  '));
      }
    }
  }

  // 3. > 60 серий: в сообщении сводка и срочные группы, полный список в CSV (UTF-8 BOM, ';')
  const manyRows = [
    { code: 'E1', nomenclature: 'Просроченный препарат', series: 'S1, 01.11.26, РФ, 100,00', expiry_date: '2026-11-01', quantity: 5 },
    { code: 'U1', nomenclature: 'Срочный препарат', series: 'S2, 10.12.26, РФ, 100,00', expiry_date: '2026-12-10', quantity: 7 },
    ...Array.from({ length: 62 }, (_, idx) => ({
      code: `P${idx}`,
      nomenclature: `Плановый "препарат"; №${idx + 1}`,
      series: `SP-${idx}, 10.02.27, ИНДИЯ, 500,00`,
      expiry_date: '2027-02-10',
      quantity: 20 + idx,
    })),
  ];
  const csvModeReport = buildDigestReport({
    now: new Date('2026-12-01T03:00:00Z'),
    digestDays: 90,
    lastSyncFormatted: '01.12.2026 07:00',
    lastSyncIso: '2026-12-01T02:00:00Z',
    rows: manyRows,
  });
  assert.equal(csvModeReport.counts.total, 64);
  assert.ok(csvModeReport.csvBuffer);
  assert.equal(csvModeReport.messages[0].includes('Плановый'), false);
  assert.match(csvModeReport.messages[0], /Просроченный препарат/);
  assert.match(csvModeReport.messages[0], /Срочный препарат/);

  // Проверка UTF-8 BOM (EF BB BF), разделителя ';' и 7 колонок CSV
  assert.equal(csvModeReport.csvBuffer[0], 0xef);
  assert.equal(csvModeReport.csvBuffer[1], 0xbb);
  assert.equal(csvModeReport.csvBuffer[2], 0xbf);
  const csvText = csvModeReport.csvBuffer.subarray(3).toString('utf8');
  const csvLines = csvText.trim().split(/\r?\n/);
  assert.equal(csvLines[0], 'статус;название;код;серия;срок;дней;остаток');
  assert.equal(csvLines.length, 65); // заголовок + 64 строки
  assert.match(csvLines[1], /^Просрочено;Просроченный препарат;E1;S1 · РФ;01\.11\.2026;-30;5$/);
});

test('cron digest filters approved/admins, enforces digest_last_date, removes 403 subscribers, and notifies stale admins', async () => {
  const config = makeTestConfig({ adminIds: [1001, 1002] });
  const metaStore = new Map<string, string>([
    ['last_sync_iso', '2026-11-28T02:00:00Z'],
    ['last_sync', '28.11.2026 07:00'],
    ['digest_days', '90'],
  ]);
  const subscribers = new Set<number>([1001, 5001, 5002, 5003, 5004]); // 1002 не подписан
  const approvedIds = new Set<number>([5001, 5004]); // 5002=pending, 5003=blocked

  const sentMessages: Array<{ chatId: number; text: string; parseMode?: string }> = [];
  const pauses: number[] = [];

  const firstRun = await runDigest({
    config,
    now: () => new Date('2026-12-01T03:00:00Z'), // 08:00 Asia/Almaty -> 2026-12-01
    getMeta: async (key) => metaStore.get(key) ?? null,
    setMeta: async (key, val) => {
      metaStore.set(key, val);
    },
    getExpiringStock: async () => [
      { code: '001', nomenclature: 'Тест препарат', series: 'S1', expiry_date: '2026-12-15', quantity: 10 },
    ],
    listSubscribers: async () => Array.from(subscribers),
    listApprovedUserIds: async () => approvedIds,
    unsubscribeUser: async (id) => {
      subscribers.delete(id);
    },
    sleep: async (ms) => {
      pauses.push(ms);
    },
    sendMessage: async (chatId, text, options) => {
      if (chatId === 5004 && options?.parse_mode === 'HTML') {
        const err = new Error('Forbidden: bot was blocked by the user') as Error & { error_code: number };
        err.error_code = 403;
        throw err;
      }
      sentMessages.push({ chatId, text, parseMode: options?.parse_mode });
    },
    sendDocument: async () => {},
  });

  // 1001 (подписанный админ) и 5001 (approved) получили дайджест; 5004 вернул 403 -> удалён; 5002 и 5003 -> пропущены
  assert.equal(firstRun.alreadySent, false);
  assert.equal(firstRun.отправлено, 2);
  assert.equal(firstRun.ошибок, 1);
  assert.equal(firstRun.пропущено, 2);
  assert.equal(subscribers.has(5004), false);
  assert.equal(metaStore.get('digest_last_date'), '2026-12-01');
  assert.ok(pauses.length >= 1);

  // Оба админа (1001 и 1002) получили отдельное напоминание об устаревших данных
  assert.equal(firstRun.staleDays, 3);
  assert.equal(firstRun.notifiedAdmins, 2);
  const adminWarnings = sentMessages.filter(
    (m) => !m.parseMode && m.text === 'Данные не обновлялись 3 дней, пришлите свежий файл',
  );
  assert.equal(adminWarnings.length, 2);

  // Повторный запуск в тот же день по Алматы не отправляет ничего повторно
  sentMessages.length = 0;
  const secondRun = await runDigest({
    config,
    now: () => new Date('2026-12-01T10:00:00Z'),
    getMeta: async (key) => metaStore.get(key) ?? null,
    setMeta: async (key, val) => {
      metaStore.set(key, val);
    },
    getExpiringStock: async () => [],
    listSubscribers: async () => Array.from(subscribers),
    listApprovedUserIds: async () => approvedIds,
    unsubscribeUser: async () => {},
    sleep: async () => {},
    sendMessage: async (chatId, text) => {
      sentMessages.push({ chatId, text });
    },
    sendDocument: async () => {},
  });
  assert.equal(secondRun.alreadySent, true);
  assert.equal(secondRun.отправлено, 0);
  assert.equal(sentMessages.length, 0);

  // При > 60 позициях cron прикладывает CSV-файл каждому получателю один раз
  const sentDocs: Array<{ chatId: number; filename?: string }> = [];
  const csvRows = Array.from({ length: 61 }, (_, idx) => ({
    code: `D${idx}`,
    nomenclature: `Препарат ${idx}`,
    series: `S-${idx}`,
    expiry_date: '2026-12-20',
    quantity: 3,
  }));
  const csvCron = await runDigest({
    config,
    now: () => new Date('2026-12-02T03:00:00Z'),
    getMeta: async (key) => metaStore.get(key) ?? null,
    setMeta: async (key, val) => {
      metaStore.set(key, val);
    },
    getExpiringStock: async () => csvRows,
    listSubscribers: async () => [5001],
    listApprovedUserIds: async () => new Set([5001]),
    unsubscribeUser: async () => {},
    sleep: async () => {},
    sendMessage: async () => {},
    sendDocument: async (chatId, file) => {
      sentDocs.push({ chatId, filename: file.filename });
    },
  });
  assert.equal(csvCron.отправлено, 1);
  assert.equal(sentDocs.length, 1);
  assert.equal(sentDocs[0].chatId, 5001);
  assert.equal(sentDocs[0].filename, 'expiring-2026-12-02.csv');
});

test('manual /expiring, /digest_test, and /setdays commands work with proper RBAC and validation', async () => {
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });

  let savedDays = 90;
  const digestLastDate = '2026-11-30';
  let currentDigestLastDate = digestLastDate;

  const bot = createBot(
    config,
    { store },
    {
      now: () => new Date('2026-12-01T03:00:00Z'),
      digest: {
        async getExpiringStockRows() {
          return [
            { code: 'A1', nomenclature: 'Тест Дайджест', series: 'S1', expiry_date: '2026-12-10', quantity: 5 },
          ];
        },
        async getDigestDays() {
          return savedDays;
        },
        async setDigestDays(days) {
          savedDays = days;
        },
        async getLastSync() {
          return '01.12.2026 07:00';
        },
        async getLastSyncIso() {
          return '2026-12-01T02:00:00Z';
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // Одобренный пользователь может вызвать /expiring и кнопку «⏰ Скоро истекают»
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(400, 5001, '/expiring'));
  assert.equal(calls.at(-1)?.payload.parse_mode, 'HTML');
  assert.match(String(calls.at(-1)?.payload.text), /Тест Дайджест/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(401, 5001, KEYBOARD_BUTTONS.expiring));
  assert.match(String(calls.at(-1)?.payload.text), /⚠️ До 30 дней/);

  // Не-админ не может вызывать /digest_test и /setdays
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(402, 5001, '/digest_test'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(403, 5001, '/setdays 30'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);
  assert.equal(savedDays, 90);

  // Админ /setdays: неверное значение -> подсказка, верное -> сохраняется
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(404, 1001, '/setdays 500'));
  assert.match(String(calls.at(-1)?.payload.text), /от 7 до 365/);
  assert.equal(savedDays, 90);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(405, 1001, '/setdays 45'));
  assert.equal(savedDays, 45);
  assert.match(String(calls.at(-1)?.payload.text), /45 дн\./);

  // Админ /digest_test -> присылает отчёт только этому админу и не трогает digest_last_date
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(406, 1001, '/digest_test'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.chat_id, 1001);
  assert.match(String(calls[0].payload.text), /31–45 дн\.: 0/);
  assert.equal(currentDigestLastDate, '2026-11-30');
});

test('legacy and current keyboard buttons are handled before search and return updated 2-button keyboard', async () => {
  // 1. Проверка чистого распознавания matchKeyboardButtonAction
  assert.equal(matchKeyboardButtonAction(KEYBOARD_BUTTONS.search), 'search');
  assert.equal(matchKeyboardButtonAction(KEYBOARD_BUTTONS.expiring), 'expiring');
  assert.equal(matchKeyboardButtonAction(LEGACY_KEYBOARD_BUTTONS.subscribe), 'subscribe');
  assert.equal(matchKeyboardButtonAction(LEGACY_KEYBOARD_BUTTONS.help), 'help');
  assert.equal(matchKeyboardButtonAction('\u2139 Помощь'), 'help');
  assert.equal(matchKeyboardButtonAction('🔎  Поиск'), 'search');
  assert.equal(matchKeyboardButtonAction('🛎 Подписка'), 'subscribe');
  assert.equal(matchKeyboardButtonAction('⏳ Скоро истекают'), 'expiring');

  // Обычные запросы (без эмодзи или эмодзи + препарат или цифровой код) не считаются кнопками
  assert.equal(matchKeyboardButtonAction('Поиск'), null);
  assert.equal(matchKeyboardButtonAction('Помощь'), null);
  assert.equal(matchKeyboardButtonAction('00000048855'), null);
  assert.equal(matchKeyboardButtonAction('🔍 Парацетамол'), null);

  // 2. Интеграционная проверка в createBot: кнопки не попадают в searchStore и возвращают 2-кнопочную клавиатуру
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-05-01T00:00:00.000Z',
  });

  const subscribers = new Set<number>();
  let searchCallCount = 0;
  let saveStateCallCount = 0;

  const bot = createBot(
    config,
    { store },
    {
      now: () => new Date('2026-12-01T03:00:00Z'),
      subscriptions: {
        async subscribeUser(id) {
          subscribers.add(id);
        },
        async unsubscribeUser(id) {
          subscribers.delete(id);
        },
        async toggleSubscriber(id) {
          if (subscribers.has(id)) {
            subscribers.delete(id);
            return false;
          }
          subscribers.add(id);
          return true;
        },
      },
      search: {
        async searchItems() {
          searchCallCount += 1;
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardRows() {
          return [];
        },
        async getUserState() {
          return null;
        },
        async saveUserState() {
          saveStateCallCount += 1;
        },
        async getLastSync() {
          return '01.12.2026 07:00';
        },
        async getDigestDays() {
          return 90;
        },
      },
      digest: {
        async getExpiringStockRows() {
          return [];
        },
        async getDigestDays() {
          return 90;
        },
        async setDigestDays() {},
        async getLastSync() {
          return '01.12.2026 07:00';
        },
        async getLastSyncIso() {
          return '2026-12-01T02:00:00Z';
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  function assertUpdatedMainKeyboard(
    replyPayload: Record<string, unknown> | undefined,
    includeOgf = false,
  ) {
    const markup = replyPayload?.reply_markup as
      | {
          keyboard?: Array<Array<string | { text: string }>>;
          resize_keyboard?: boolean;
          is_persistent?: boolean;
        }
      | undefined;
    assert.ok(markup, 'В ответе должна присутствовать актуальная reply_markup');
    assert.equal(markup.resize_keyboard, true);
    assert.equal(markup.is_persistent, true);
    const labels = (markup.keyboard ?? [])
      .flat()
      .map((btn) => (typeof btn === 'string' ? btn : btn.text));
    const expected = includeOgf
      ? [KEYBOARD_BUTTONS.search, KEYBOARD_BUTTONS.expiring, KEYBOARD_BUTTONS.ogf]
      : [KEYBOARD_BUTTONS.search, KEYBOARD_BUTTONS.expiring];
    assert.deepEqual(labels, expected);
  }

  // Нажатие «🔔 Подписка» -> включает подписку и присылает новую клавиатуру (и повторно отключает)
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(500, 5001, '🔔 Подписка'));
  assert.equal(subscribers.has(5001), true);
  assert.match(String(calls.at(-1)?.payload.text), /подписались/i);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(501, 5001, '🔔 Подписка'));
  assert.equal(subscribers.has(5001), false);
  assert.match(String(calls.at(-1)?.payload.text), /отписались/i);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  // Нажатие «ℹ️ Помощь» (и вариант без variation selector) -> текст справки + новая клавиатура
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(502, 5001, 'ℹ️ Помощь'));
  assert.match(String(calls.at(-1)?.payload.text), /Справка по работе с ботом/);
  assert.equal(String(calls.at(-1)?.payload.text).includes('/refresh'), false);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(503, 1001, '\u2139 Помощь'));
  assert.match(String(calls.at(-1)?.payload.text), /Команды администратора/);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload, true);

  // Нажатие «🔍 Поиск» и «⏰ Скоро истекают» -> оба возвращают актуальную клавиатуру
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(504, 5001, '🔍 Поиск'));
  assert.match(String(calls.at(-1)?.payload.text), /название препарата, номер серии или код/i);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(505, 5001, '⏰ Скоро истекают'));
  assert.equal(calls.at(-1)?.payload.text, 'Сегодня нет препаратов с истекающим сроком');
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  // Вариант сообщения «эмодзи + название кнопки» тоже не попадает в поиск
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(506, 5001, '🔎 Поиск'));
  assert.match(String(calls.at(-1)?.payload.text), /название препарата, номер серии или код/i);
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

  assert.equal(searchCallCount, 0);
  assert.equal(saveStateCallCount, 0);
});

test('ogfImport parses 1C Material Statement xlsx with merged cells, cleans categories, checks totals and balance', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const {
    cleanOgfCategory,
    formatOgfUploadReport,
    OgfImportError,
    parseOgfXlsxFile,
  } = await import('./ogfImport');

  assert.equal(
    cleanOgfCategory('1311_Лексредства ГЗ (239/052/102)'),
    'Лексредства ГЗ',
  );
  assert.equal(cleanOgfCategory('1312_Расходные материалы'), 'Расходные материалы');
  assert.equal(cleanOgfCategory(''), null);

  async function buildOgfWorkbookBuffer(options: {
    periodText?: string;
    warehouseFilter?: string;
    badTotals?: boolean;
    balanceMismatch?: boolean;
    emptyItems?: boolean;
  } = {}): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Лист1');

    ws.getCell('A2').value =
      options.periodText ?? 'Материальная ведомость  за 01.12.2026 - 03.12.2026';
    ws.mergeCells('A2:S2');

    ws.getCell('A4').value =
      options.warehouseFilter ?? 'Склад Равно "Отделение ОГФ"';
    ws.mergeCells('A4:S4');

    // Строка 6: верхняя шапка с объединёнными ячейками
    const headerRow = ws.getRow(6);
    headerRow.getCell(2).value = 'Номенклатура';
    headerRow.getCell(5).value = 'Счет учета';
    headerRow.getCell(6).value = 'Код';
    headerRow.getCell(7).value = 'Ед.изм.';
    headerRow.getCell(9).value = 'Классификатор (МНН)';
    headerRow.getCell(10).value = 'Учетная цена';
    headerRow.getCell(11).value = 'Начальный остаток';
    headerRow.getCell(12).value = 'Начальный остаток';
    headerRow.getCell(13).value = 'Итого приход';
    headerRow.getCell(14).value = 'Итого приход';
    headerRow.getCell(15).value = 'Итого расход';
    headerRow.getCell(16).value = 'Итого расход';
    headerRow.getCell(17).value = 'Учетная цена';
    headerRow.getCell(18).value = 'Конечный остаток';
    headerRow.getCell(19).value = 'Конечный остаток';
    ws.mergeCells('K6:L6');
    ws.mergeCells('M6:N6');
    ws.mergeCells('O6:P6');
    ws.mergeCells('R6:S6');

    // Строка 7: подзаголовки
    const subRow = ws.getRow(7);
    subRow.getCell(11).value = 'Количество';
    subRow.getCell(12).value = 'Сумма';
    subRow.getCell(13).value = 'Количество';
    subRow.getCell(14).value = 'Сумма';
    subRow.getCell(15).value = 'Количество';
    subRow.getCell(16).value = 'Сумма';
    subRow.getCell(18).value = 'Количество';
    subRow.getCell(19).value = 'Сумма';

    // Строка склада и строка категории
    ws.getRow(8).getCell(2).value = 'Отделение ОГФ';
    ws.getRow(9).getCell(2).value = '1311_Лексредства ГЗ (239/052/102)';

    if (!options.emptyItems) {
      const r1 = ws.getRow(10);
      r1.getCell(2).value = 'Циклоспорин <Сандиммун> 100 мг';
      r1.getCell(6).value = '000001001';
      r1.getCell(7).value = 'табл';
      r1.getCell(9).value = 'Циклоспорин';
      r1.getCell(10).value = 500;
      r1.getCell(11).value = '170,389';
      r1.getCell(12).value = 85194.5;
      r1.getCell(13).value = 0;
      r1.getCell(14).value = 0;
      r1.getCell(15).value = '26,5';
      r1.getCell(16).value = 13250;
      r1.getCell(17).value = 500;
      r1.getCell(18).value = options.balanceMismatch ? 999 : '143,889';
      r1.getCell(19).value = 71944.5;

      ws.getRow(11).getCell(2).value = '1312_Расходные материалы (999)';

      const r2 = ws.getRow(12);
      r2.getCell(2).value = 'Шприц 5 мл';
      r2.getCell(6).value = '000002002';
      r2.getCell(7).value = 'шт';
      r2.getCell(11).value = 100;
      r2.getCell(12).value = 1000;
      r2.getCell(13).value = 50;
      r2.getCell(14).value = 500;
      r2.getCell(15).value = 30;
      r2.getCell(16).value = 300;
      r2.getCell(17).value = 10;
      r2.getCell(18).value = 120;
      r2.getCell(19).value = 1200;

      // Строка Итого
      const tot = ws.getRow(13);
      tot.getCell(1).value = 'Итого';
      tot.getCell(11).value = 270.389;
      tot.getCell(12).value = 86194.5;
      tot.getCell(13).value = 50;
      tot.getCell(14).value = 500;
      tot.getCell(15).value = options.badTotals ? 999 : 56.5;
      tot.getCell(16).value = 13550;
      tot.getCell(18).value = 263.889;
      tot.getCell(19).value = 73144.5;
    }

    const raw = await wb.xlsx.writeBuffer();
    return Buffer.from(raw);
  }

  // 1. Успешный парсинг валидной ведомости с проверкой итогов, категорий и дробных количеств
  const validBuf = await buildOgfWorkbookBuffer();
  const parsed = await parseOgfXlsxFile(validBuf, 'Отделение ОГФ');
  assert.equal(parsed.dateFrom, '2026-12-01');
  assert.equal(parsed.dateTo, '2026-12-03');
  assert.equal(parsed.warehouse, 'Отделение ОГФ');
  assert.equal(parsed.itemsCount, 2);
  assert.equal(parsed.skippedNonItemCount, 4);
  assert.equal(parsed.withExpenseCount, 2);
  assert.equal(parsed.withReceiptCount, 1);
  assert.equal(parsed.fractionalCount, 1);
  assert.equal(parsed.formulaMismatchCount, 0);
  assert.equal(parsed.totalsCheck.totalRowFound, true);
  assert.equal(parsed.totalsCheck.matched, true);
  assert.equal(parsed.rows[0].category, 'Лексредства ГЗ');
  assert.equal(parsed.rows[0].mnn, 'Циклоспорин');
  assert.equal(parsed.rows[0].closing_qty, 143.889);
  assert.equal(parsed.rows[1].category, 'Расходные материалы');
  assert.deepEqual(parsed.categoriesFound, ['Лексредства ГЗ', 'Расходные материалы']);

  // Однодневный период тоже поддерживается
  const singleDayBuf = await buildOgfWorkbookBuffer({
    periodText: 'Материальная ведомость  за 03.12.2026 - 03.12.2026',
  });
  const singleParsed = await parseOgfXlsxFile(singleDayBuf, 'Отделение ОГФ');
  assert.equal(singleParsed.dateFrom, '2026-12-03');
  assert.equal(singleParsed.dateTo, '2026-12-03');

  const reportStr = formatOgfUploadReport(parsed, { replaced: true });
  assert.match(reportStr, /• Период: 01\.12\.2026–03\.12\.2026 \(3 дн\.\)/);
  assert.match(reportStr, /Позиций: 2/);
  assert.match(reportStr, /Категорий найдено: 2 \(Лексредства ГЗ, Расходные материалы\)/);
  assert.match(reportStr, /Позиций без категории: 0/);
  assert.match(reportStr, /Пропущено нетоварных строк: 4/);
  assert.match(reportStr, /✅ сошлись/);
  assert.match(reportStr, /Позиций с дробными количествами: 1/);

  // 2. Расхождение формулы и итогов фиксируется корректно
  const badBuf = await buildOgfWorkbookBuffer({
    badTotals: true,
    balanceMismatch: true,
  });
  const badParsed = await parseOgfXlsxFile(badBuf, 'Отделение ОГФ');
  assert.equal(badParsed.formulaMismatchCount, 1);
  assert.equal(badParsed.totalsCheck.matched, false);
  assert.ok(badParsed.totalsCheck.mismatches.length >= 1);

  // 3. Неверный склад или отсутствие позиций вызывают OgfImportError
  const wrongWarehouseBuf = await buildOgfWorkbookBuffer({
    warehouseFilter: 'Склад Равно "Основной склад"',
  });
  await assert.rejects(
    () => parseOgfXlsxFile(wrongWarehouseBuf, 'Отделение ОГФ'),
    (err: unknown) =>
      err instanceof OgfImportError &&
      err.message.includes('Основной склад'),
  );

  const emptyBuf = await buildOgfWorkbookBuffer({ emptyItems: true });
  await assert.rejects(
    () => parseOgfXlsxFile(emptyBuf, 'Отделение ОГФ'),
    OgfImportError,
  );
});

test('ogfSearch formats mobile 5-item list and card without prices or sums', async () => {
  const {
    countOgfPeriodDays,
    formatOgfCardView,
    formatOgfQuantity,
    formatOgfSearchResultsView,
  } = await import('./ogfSearch');

  assert.equal(countOgfPeriodDays('2026-12-01', '2026-12-03'), 3);
  assert.equal(countOgfPeriodDays('2026-12-03', '2026-12-03'), 1);
  assert.equal(formatOgfQuantity(143.889), '143.889');
  assert.equal(formatOgfQuantity(26.5), '26.5');
  assert.equal(formatOgfQuantity(1200), '1\u00A0200');

  const listView = formatOgfSearchResultsView({
    query: 'цикл <тест> & 1',
    page: 1,
    totalCount: 7,
    items: [
      {
        code: '0001001',
        name: 'Циклоспорин <Сандиммун> & длинное наименование которое точно должно быть обрезано после шестидесяти символов',
        unit: 'табл',
        closing_qty: 143.889,
        mnn: 'Циклоспорин',
        is_fuzzy: false,
        expense_qty: 26.4,
        date_from: '2026-12-01',
        date_to: '2026-12-03',
      },
      {
        code: '0002002',
        name: 'Шприц 5 мл',
        unit: 'шт',
        closing_qty: 1200,
        mnn: null,
        is_fuzzy: false,
        expense_qty: 0,
        date_from: '2026-12-01',
        date_to: '2026-12-03',
      },
    ],
  });

  assert.match(listView.text, /^Найдено 7 \(ОГФ\) по запросу «цикл &lt;тест&gt; &amp; 1»/);
  assert.match(listView.text, /📦 <b>143\.889 табл<\/b> · расход ≈ 8\.8\/день/);
  assert.match(listView.text, /📦 <b>1\u00A0200 шт<\/b> · расход 0\/день/);
  assert.deepEqual(
    listView.replyMarkup.inline_keyboard[0].map((b) => ({
      text: (b as { text: string }).text,
      data: (b as { callback_data: string }).callback_data,
    })),
    [
      { text: '1', data: 'ogfi:0001001' },
      { text: '2', data: 'ogfi:0002002' },
    ],
  );
  assert.deepEqual(
    listView.replyMarkup.inline_keyboard[1].map((b) => (b as { callback_data: string }).callback_data),
    ['noop', 'ogfp:2'],
  );

  const cardView = formatOgfCardView({
    entry: {
      code: '0001001',
      name: 'Циклоспорин <Сандиммун>',
      unit: 'табл',
      category: 'Лексредства ГЗ',
      mnn: 'Циклоспорин',
      expense_qty: 26.4,
      closing_qty: 143.889,
      date_from: '2026-12-01',
      date_to: '2026-12-03',
    },
    backToPage: 2,
  });

  assert.match(cardView.text, /^🏥 <b>Циклоспорин &lt;Сандиммун&gt;<\/b>/);
  assert.match(cardView.text, /Код: <code>0001001<\/code>/);
  assert.match(cardView.text, /МНН: Циклоспорин/);
  assert.match(cardView.text, /Категория: Лексредства ГЗ/);
  assert.match(cardView.text, /📦 Остаток: <b>143\.889 табл<\/b>/);
  assert.match(cardView.text, /📉 Расход за период: <b>26\.4 табл<\/b> \(≈ 8\.8\/день\)/);
  assert.match(cardView.text, /⏳ Запас: <b>≈ 16\.4 дн\.<\/b>/);
  assert.match(cardView.text, /Данные на: 03\.12\.2026 \(период 01\.12\.2026–03\.12\.2026\)/);
  assert.equal(cardView.text.includes('500'), false);
  assert.equal(cardView.text.includes('71 944'), false);
  assert.equal(
    (cardView.replyMarkup?.inline_keyboard[0][0] as { callback_data: string }).callback_data,
    'ogfp:2',
  );
});

test('OGF Module Stage 1 end-to-end: /ogf_grant & /ogf_revoke, xlsx upload with force, menu, and isolated search mode', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });

  const states = new Map<
    number,
    {
      telegram_id: number;
      last_query: string | null;
      last_page: number;
      search_mode: import('./db').UserSearchMode;
      ogf_last_query: string | null;
      ogf_last_page: number;
      ogf_stats_last_query: string | null;
      ogf_stats_last_page: number;
      updated_at: string;
    }
  >();
  states.set(5001, {
    telegram_id: 5001,
    last_query: 'аспирин',
    last_page: 3,
    search_mode: 'main',
    ogf_last_query: null,
    ogf_last_page: 1,
    ogf_stats_last_query: null,
    ogf_stats_last_page: 1,
    updated_at: '2026-12-01T00:00:00Z',
  });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.getCell('A2').value = 'Материальная ведомость  за 01.12.2026 - 03.12.2026';
  ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  const h = ws.getRow(6);
  h.getCell(2).value = 'Номенклатура';
  h.getCell(6).value = 'Код';
  h.getCell(7).value = 'Ед.изм.';
  h.getCell(9).value = 'Классификатор (МНН)';
  h.getCell(11).value = 'Начальный остаток';
  h.getCell(13).value = 'Итого приход';
  h.getCell(15).value = 'Итого расход';
  h.getCell(18).value = 'Конечный остаток';
  const sh = ws.getRow(7);
  sh.getCell(11).value = 'Количество';
  sh.getCell(12).value = 'Сумма';
  sh.getCell(13).value = 'Количество';
  sh.getCell(14).value = 'Сумма';
  sh.getCell(15).value = 'Количество';
  sh.getCell(16).value = 'Сумма';
  sh.getCell(18).value = 'Количество';
  sh.getCell(19).value = 'Сумма';
  ws.getRow(8).getCell(2).value = '1311_Лексредства ГЗ (100)';
  const d1 = ws.getRow(9);
  d1.getCell(2).value = 'Сандиммун Неорал 100 мг';
  d1.getCell(6).value = '00000000001';
  d1.getCell(7).value = 'табл';
  d1.getCell(9).value = 'Циклоспорин';
  d1.getCell(10).value = 1500;
  d1.getCell(11).value = 170.389;
  d1.getCell(12).value = 255583.5;
  d1.getCell(13).value = 0;
  d1.getCell(14).value = 0;
  d1.getCell(15).value = 26.5;
  d1.getCell(16).value = 39750;
  d1.getCell(17).value = 1500;
  d1.getCell(18).value = 143.889;
  d1.getCell(19).value = 215833.5;
  const xlsxBuffer = Buffer.from(await wb.xlsx.writeBuffer());

  let overlapOnce = true;
  let lastSaveForce: boolean | undefined;
  let mainSearchQueries: string[] = [];

  const ogfItems = Array.from({ length: 7 }, (_, i) => ({
    code: `OGF00${i + 1}`,
    name: i === 0 ? 'Сандиммун Неорал 100 мг' : `Препарат ОГФ №${i + 1}`,
    unit: 'табл',
    closing_qty: 100 + i,
    mnn: 'Циклоспорин',
    is_fuzzy: false,
    expense_qty: 15,
    date_from: '2026-12-01',
    date_to: '2026-12-03',
  }));

  const bot = createBot(
    config,
    { store },
    {
      downloadDocument: async () => xlsxBuffer,
      search: {
        async searchItems({ query }) {
          mainSearchQueries.push(query);
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardRows() {
          return [];
        },
        async getUserState(id) {
          return states.get(id) ?? null;
        },
        async saveUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: 'main' as const,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-01T00:00:00Z',
          };
          cur.last_query = lastQuery;
          cur.last_page = lastPage ?? 1;
          states.set(telegramId, cur);
        },
        async getLastSync() {
          return '03.12.2026 08:00';
        },
        async getDigestDays() {
          return 90;
        },
      },
      ogf: {
        async saveReport(params) {
          lastSaveForce = params.force;
          if (overlapOnce && !params.force) {
            throw new Error(
              'Ошибка ogf_save_report: OVERLAPPING_PERIOD: Период отчёта пересекается с уже загруженными (02.12.2026–04.12.2026). Отправьте файл с подписью force, чтобы сохранить.',
            );
          }
          return {
            report_id: 1,
            items_count: params.rows.length,
            replaced: false,
            overlapped_periods: params.force ? '02.12.2026–04.12.2026' : '',
          };
        },
        async searchItems({ query, limit = 5, offset = 0 }) {
          if (query === 'один') {
            return { items: [ogfItems[0]], totalCount: 1, isFuzzy: false };
          }
          return {
            items: ogfItems.slice(offset, offset + limit),
            totalCount: ogfItems.length,
            isFuzzy: false,
          };
        },
        async getCardEntry(code) {
          return {
            code,
            name: 'Сандиммун Неорал 100 мг',
            unit: 'табл',
            category: 'Лексредства ГЗ',
            mnn: 'Циклоспорин',
            expense_qty: 26.5,
            closing_qty: 143.889,
            date_from: '2026-12-01',
            date_to: '2026-12-03',
          };
        },
        async setSearchMode({ telegramId, mode }) {
          const cur = states.get(telegramId)!;
          cur.search_mode = mode;
        },
        async saveOgfUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId)!;
          cur.ogf_last_query = lastQuery;
          cur.ogf_last_page = lastPage ?? 1;
        },
        async getLowDays() {
          return 7;
        },
        async setLowDays() {},
        async getConsumption() {
          return [];
        },
        async listCategories() {
          return [];
        },
        async getDaily() {
          return [];
        },
        async searchAllItems({ query, limit = 5, offset = 0 }) {
          return {
            items: ogfItems.slice(offset, offset + limit),
            totalCount: query ? ogfItems.length : 0,
            isFuzzy: false,
          };
        },
        async getStatsItemMeta() {
          return null;
        },
        async saveOgfStatsUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId)!;
          cur.ogf_stats_last_query = lastQuery;
          cur.ogf_stats_last_page = lastPage ?? 1;
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  function extractKeyboardLabels(payload: Record<string, unknown> | undefined): string[] {
    const markup = payload?.reply_markup as
      | { keyboard?: Array<Array<string | { text: string }>> }
      | undefined;
    return (markup?.keyboard ?? [])
      .flat()
      .map((btn) => (typeof btn === 'string' ? btn : btn.text));
  }

  // 1. Пользователь 5001 без доступа к ОГФ не видит кнопку «🏥 ОГФ» и не может открыть раздел или нажать callback
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(700, 5001, '/start'));
  assert.deepEqual(extractKeyboardLabels(calls.at(-1)?.payload), [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
  ]);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(701, 5001, KEYBOARD_BUTTONS.ogf));
  assert.match(String(calls.at(-1)?.payload.text), /нет доступа к модулю ОГФ/i);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(702, 5001, 'ogf:menu:search'));
  assert.match(String(calls.at(-1)?.payload.text), /нет доступа к разделу ОГФ/i);

  // 2. Админ выдаёт доступ командой /ogf_grant 5001 -> появляется кнопка «🏥 ОГФ» на клавиатуре и в /help
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(703, 1001, '/ogf_grant 5001'));
  assert.match(String(calls.at(-1)?.payload.text), /выдан пользователю 5001/i);
  assert.equal((await store.getBotUser(5001))?.ogf_access, true);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(704, 5001, '/start'));
  assert.deepEqual(extractKeyboardLabels(calls.at(-1)?.payload), [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
    KEYBOARD_BUTTONS.ogf,
  ]);

  // 3. Загрузка .xlsx: не-админ отклонён; админ при пересечении периодов получает предупреждение, с caption "force" — отчёт
  function makeXlsxUpdate(updateId: number, userId: number, caption?: string) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private' as const, first_name: 'User' },
        from: { id: userId, is_bot: false, first_name: 'User' },
        caption,
        document: {
          file_id: `xlsx_${updateId}`,
          file_unique_id: `uxlsx_${updateId}`,
          file_name: 'mat_ved_ogf.xlsx',
          mime_type:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          file_size: xlsxBuffer.length,
        },
      },
    };
  }

  calls.length = 0;
  await bot.handleUpdate(makeXlsxUpdate(705, 5001));
  assert.equal(calls.at(-1)?.payload.text, 'Нет прав на загрузку данных');

  calls.length = 0;
  await bot.handleUpdate(makeXlsxUpdate(706, 1001));
  assert.equal(lastSaveForce, false);
  assert.match(String(calls.at(-1)?.payload.text), /пересекается/i);
  assert.match(String(calls.at(-1)?.payload.text), /force/i);

  calls.length = 0;
  await bot.handleUpdate(makeXlsxUpdate(707, 1001, 'force'));
  assert.equal(lastSaveForce, true);
  assert.match(String(calls.at(-1)?.payload.text), /Отчёт ОГФ успешно загружен/);
  assert.match(String(calls.at(-1)?.payload.text), /02\.12\.2026–04\.12\.2026/);

  // 4. Меню «🏥 ОГФ» -> разделы этапа 2 и вход в режим поиска ОГФ (без порчи last_query/last_page основного поиска!)
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(708, 5001, KEYBOARD_BUTTONS.ogf));
  const ogfMenuPayload = calls.at(-1)?.payload;
  assert.match(String(ogfMenuPayload?.text), /Склад ОГФ/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(709, 5001, 'ogf:menu:anomalies'));
  const anomaliesEdit = calls.find((c) => c.method === 'editMessageText')?.payload;
  assert.match(String(anomaliesEdit?.text), /Аномалии ОГФ/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(710, 5001, 'ogf:menu:stats'));
  assert.equal(states.get(5001)?.search_mode, 'ogf_stats');
  assert.match(String(calls.at(-1)?.payload.text), /Позиция ОГФ/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(711, 5001, 'ogf:menu:search'));
  assert.equal(states.get(5001)?.search_mode, 'ogf');
  assert.equal(states.get(5001)?.last_query, 'аспирин');
  assert.equal(states.get(5001)?.last_page, 3);

  // 5. Поиск в режиме ОГФ: единственная точная позиция -> сразу карточка, много -> 5 позиций на стр. и пагинация ogfp:2 -> ogfi:
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(712, 5001, 'один'));
  assert.equal(calls.at(-1)?.payload.parse_mode, 'HTML');
  assert.match(String(calls.at(-1)?.payload.text), /^🏥 <b>Сандиммун Неорал 100 мг<\/b>/);
  assert.equal(String(calls.at(-1)?.payload.text).includes('215 833'), false);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(713, 5001, 'циклоспорин'));
  assert.match(String(calls.at(-1)?.payload.text), /Найдено 7 \(ОГФ\)/);
  assert.equal(states.get(5001)?.ogf_last_query, 'циклоспорин');
  assert.equal(states.get(5001)?.last_query, 'аспирин'); // основной поиск не затронут

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(714, 5001, 'ogfp:2'));
  assert.equal(states.get(5001)?.ogf_last_page, 2);
  const ogfPage2 = calls.find((c) => c.method === 'editMessageText')?.payload;
  assert.match(String(ogfPage2?.text), /Найдено 7 \(ОГФ\)/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(715, 5001, 'ogfi:OGF006'));
  const ogfCardEdit = calls.find((c) => c.method === 'editMessageText')?.payload;
  assert.match(String(ogfCardEdit?.text), /⏳ Запас: <b>≈/);
  const backBtn = (
    ogfCardEdit?.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
  ).inline_keyboard[0][0];
  assert.equal(backBtn.callback_data, 'ogfp:2');

  // 6. Нажатие «🔍 Поиск» переключает search_mode обратно на 'main', и следующий запрос уходит в основной поиск
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(716, 5001, KEYBOARD_BUTTONS.search));
  assert.equal(states.get(5001)?.search_mode, 'main');

  await bot.handleUpdate(makeMessageUpdate(717, 5001, 'парацетамол'));
  assert.deepEqual(mainSearchQueries, ['парацетамол']);

  // 7. Отзыв доступа /ogf_revoke 5001
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(718, 1001, '/ogf_revoke 5001'));
  assert.equal((await store.getBotUser(5001))?.ogf_access, false);
  assert.match(String(calls.at(-1)?.payload.text), /отозван/i);
});

test('parseOgfXlsxFile handles 1C .xlsx with unprefixed drawings (ExcelJS anchors bug) and rejects binary .xls', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const JSZip = (await import('jszip')).default;
  const { parseOgfXlsxFile, OgfImportError } = await import('./ogfImport');

  // Сначала собираем валидный .xlsx с данными ОГФ через ExcelJS
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.getCell('A2').value = 'Материальная ведомость  за 03.12.2026 - 03.12.2026';
  ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  const h = ws.getRow(6);
  h.getCell(2).value = 'Номенклатура';
  h.getCell(6).value = 'Код';
  h.getCell(7).value = 'Ед.изм.';
  h.getCell(11).value = 'Начальный остаток';
  h.getCell(13).value = 'Итого приход';
  h.getCell(15).value = 'Итого расход';
  h.getCell(18).value = 'Конечный остаток';
  const sh = ws.getRow(7);
  sh.getCell(11).value = 'Количество';
  sh.getCell(12).value = 'Сумма';
  sh.getCell(13).value = 'Количество';
  sh.getCell(14).value = 'Сумма';
  sh.getCell(15).value = 'Количество';
  sh.getCell(16).value = 'Сумма';
  sh.getCell(18).value = 'Количество';
  sh.getCell(19).value = 'Сумма';
  const d = ws.getRow(8);
  d.getCell(2).value = 'Натрия хлорид 0,9% 200 мл';
  d.getCell(6).value = '0000123';
  d.getCell(7).value = 'фл';
  d.getCell(11).value = 50;
  d.getCell(12).value = 5000;
  d.getCell(13).value = 10;
  d.getCell(14).value = 1000;
  d.getCell(15).value = 5;
  d.getCell(16).value = 500;
  d.getCell(18).value = 55;
  d.getCell(19).value = 5500;

  const baseBuf = Buffer.from(await wb.xlsx.writeBuffer());

  // Инжектируем характерный для 1С drawing1.xml без префикса xdr (<wsDr xmlns=...>) + регистр Sheet1.xml,
  // на котором чистый ExcelJS падает с "Cannot read properties of undefined (reading 'anchors')"
  const zip = await JSZip.loadAsync(baseBuf);
  const origSheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
  zip.remove('xl/worksheets/sheet1.xml');
  zip.file(
    'xl/worksheets/Sheet1.xml',
    origSheetXml.replace(
      '</worksheet>',
      '<drawing r:id="rId99"/></worksheet>',
    ),
  );
  zip.file(
    'xl/worksheets/_rels/Sheet1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>',
  );
  zip.file(
    'xl/drawings/drawing1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>',
  );
  const corrupted1cStyleBuf = await zip.generateAsync({ type: 'nodebuffer' });

  // Убеждаемся, что наш парсер успешно обходит баг ExcelJS с anchors и корректно читает все строки
  const report = await parseOgfXlsxFile(corrupted1cStyleBuf, 'Отделение ОГФ');
  assert.equal(report.dateFrom, '2026-12-03');
  assert.equal(report.dateTo, '2026-12-03');
  assert.equal(report.itemsCount, 1);
  assert.equal(report.rows[0].code, '0000123');
  assert.equal(report.rows[0].closing_qty, 55);

  // Старый бинарный .xls (OLE2) отклоняется с понятной подсказкой
  const xlsFakeBuffer = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  await assert.rejects(
    () => parseOgfXlsxFile(xlsFakeBuffer, 'Отделение ОГФ'),
    (err: unknown) =>
      err instanceof OgfImportError && /\.xls/i.test(err.message) && /\.xlsx/i.test(err.message),
  );
});

test('OGF Stage 2 unit formatting: Top, LowStock filter/sort, 14-day sparkline, stats card & Excel workbooks', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const {
    buildOgfSparkline,
    filterAndSortOgfLowStock,
    formatOgfLowStockView,
    formatOgfStatsCardView,
    formatOgfTopResultsView,
    parseOgfLowDaysArg,
  } = await import('./ogfSearch');
  const { buildOgfItemExcelBuffer, buildOgfPeriodExcelBuffer } = await import(
    './ogfExcel'
  );

  // 1. Валидация /ogf_days N
  assert.equal(parseOgfLowDaysArg('/ogf_days 7'), 7);
  assert.equal(parseOgfLowDaysArg('/ogf_days 1'), 1);
  assert.equal(parseOgfLowDaysArg('/ogf_days 90'), 90);
  assert.equal(parseOgfLowDaysArg('/ogf_days 0'), null);
  assert.equal(parseOgfLowDaysArg('/ogf_days 91'), null);
  assert.equal(parseOgfLowDaysArg('/ogf_days abc'), null);
  assert.equal(parseOgfLowDaysArg('/ogf_days'), null);

  const sampleConsumption = [
    {
      code: 'C001',
      name: 'Очень длинное наименование препарата ОГФ которое точно должно обрезаться ровно до пятидесяти символов',
      unit: 'амп',
      category: 'Антибиотики',
      mnn: 'Меропенем',
      expense_qty: 115.75,
      expense_sum: 250_000,
      closing_qty: 185.25,
      closing_sum: 400_000,
      covered_days: 3,
      avg_daily: 38.5833,
      supply_days: 4.8,
      report_days: 12,
      period_from: '2026-12-01',
      period_to: '2026-12-12',
    },
    {
      code: 'C002',
      name: 'Дорогой препарат без большого количества',
      unit: 'фл',
      category: 'Онко',
      mnn: 'Ритуксимаб',
      expense_qty: 2,
      expense_sum: 950_000,
      closing_qty: 2,
      closing_sum: 950_000,
      covered_days: 3,
      avg_daily: 0.6667,
      supply_days: 3.0,
      report_days: 12,
      period_from: '2026-12-01',
      period_to: '2026-12-12',
    },
    {
      code: 'C003',
      name: 'Препарат с мелким расходом < 1',
      unit: 'табл',
      category: 'Антибиотики',
      mnn: null,
      expense_qty: 0.5,
      expense_sum: 100,
      closing_qty: 0.25,
      closing_sum: 50,
      covered_days: 3,
      avg_daily: 0.1667,
      supply_days: 1.5,
      report_days: 12,
      period_from: '2026-12-01',
      period_to: '2026-12-12',
    },
    {
      code: 'C004',
      name: 'Препарат с достаточным запасом',
      unit: 'шт',
      category: 'Антибиотики',
      mnn: null,
      expense_qty: 10,
      expense_sum: 1000,
      closing_qty: 200,
      closing_sum: 20000,
      covered_days: 3,
      avg_daily: 3.3333,
      supply_days: 60,
      report_days: 12,
      period_from: '2026-12-01',
      period_to: '2026-12-12',
    },
  ];

  // 2. Топ расходов: обычный пользователь (без сумм и кнопки сортировки по сумме)
  const topUser = formatOgfTopResultsView({
    days: 30,
    categoryIndex: 0,
    categoryLabel: null,
    items: sampleConsumption,
    page: 1,
    sortBy: 's', // при isAdmin=false должно принудительно сброситься на 'q'
    isAdmin: false,
  });
  assert.match(topUser.text, /Данные за 12 дн\. из выбранных 30/);
  assert.match(topUser.text, /<b>115\.75 амп<\/b> за период · ≈ 38\.6\/день · хватит на 4\.8 дн\./);
  assert.equal(topUser.text.includes('250 000'), false);
  assert.equal(topUser.text.includes('950 000'), false);
  const topUserFirstLine = topUser.text.split('\n').find((l) => l.startsWith('1. '))!;
  assert.ok(topUserFirstLine.slice(3).length <= 50);
  const userBtnTexts = topUser.replyMarkup.inline_keyboard.flat().map((b) => b.text);
  assert.equal(userBtnTexts.some((t) => /сумме/i.test(t)), false);
  assert.ok(userBtnTexts.includes('📥 Excel за период'));

  // 3. Топ расходов: админ видит суммы и может сортировать по сумме
  const topAdmin = formatOgfTopResultsView({
    days: 30,
    categoryIndex: 0,
    categoryLabel: null,
    items: sampleConsumption,
    page: 1,
    sortBy: 's',
    isAdmin: true,
  });
  assert.match(topAdmin.text, /^📈 <b>Топ расходов ОГФ<\/b>[\s\S]*1\. Дорогой препарат/);
  assert.match(topAdmin.text, /сумма <b>950\u00A0000<\/b>/);
  const adminBtnTexts = topAdmin.replyMarkup.inline_keyboard.flat().map((b) => b.text);
  assert.ok(adminBtnTexts.includes('📦 Сортировать по количеству'));

  // 4. «Скоро закончится»: исключается expense_qty < 1 и supply_days > lowDays, сортировка по возрастанию supply_days, без сумм
  const lowFiltered = filterAndSortOgfLowStock(sampleConsumption, 7);
  assert.deepEqual(
    lowFiltered.map((i) => i.code),
    ['C002', 'C001'],
  );
  const lowView = formatOgfLowStockView({
    items: sampleConsumption,
    lowDays: 7,
    page: 1,
  });
  assert.match(lowView.text, /Данные за 12 дн\. из выбранных 30/);
  assert.equal(lowView.text.includes('950 000'), false);
  assert.equal(lowView.text.includes('C003'), false);

  // 5. Спарклайн 14 дней (только однодневные отчёты) и многодневные строки
  const dailyRows = [
    {
      report_id: 1,
      date_from: '2026-12-01',
      date_to: '2026-12-05',
      period_days: 5,
      is_single_day: false,
      expense_qty: 50,
      expense_sum: 5000,
      receipt_qty: 0,
      receipt_sum: 0,
      closing_qty: 100,
      closing_sum: 10000,
      avg_daily: 10,
      summary_line: 'за период 01.12–05.12: всего 50, в среднем 10/день',
    },
    {
      report_id: 2,
      date_from: '2026-12-10',
      date_to: '2026-12-10',
      period_days: 1,
      is_single_day: true,
      expense_qty: 0,
      expense_sum: 0,
      receipt_qty: 0,
      receipt_sum: 0,
      closing_qty: 100,
      closing_sum: 10000,
      avg_daily: 0,
      summary_line: null,
    },
    {
      report_id: 3,
      date_from: '2026-12-12',
      date_to: '2026-12-12',
      period_days: 1,
      is_single_day: true,
      expense_qty: 5,
      expense_sum: 500,
      receipt_qty: 10,
      receipt_sum: 1000,
      closing_qty: 105,
      closing_sum: 10500,
      avg_daily: 5,
      summary_line: null,
    },
    {
      report_id: 4,
      date_from: '2026-12-14',
      date_to: '2026-12-14',
      period_days: 1,
      is_single_day: true,
      expense_qty: 10,
      expense_sum: 1000,
      receipt_qty: 0,
      receipt_sum: 0,
      closing_qty: 95,
      closing_sum: 9500,
      avg_daily: 10,
      summary_line: null,
    },
  ];

  const spark = buildOgfSparkline({ dailyRows, endDateIso: '2026-12-14' });
  assert.equal([...spark.sparkline].length, 14);
  assert.equal(spark.missingDays, 11);
  assert.equal(spark.sparkline, '·········▁·▅·█');
  assert.deepEqual(spark.multiDayLines, [
    'за период 01.12–05.12: всего 50, в среднем 10/день',
  ]);

  const statsCard = formatOgfStatsCardView({
    meta: {
      code: 'C001',
      name: 'Меропенем 1 г',
      unit: 'фл',
      category: 'Антибиотики',
      mnn: 'Меропенем',
      closing_qty: 95,
      latest_date_to: '2026-12-14',
    },
    windows: [
      { windowDays: 7, expense_qty: 15, avg_daily: 5, covered_days: 3, supply_days: 19 },
      { windowDays: 30, expense_qty: 65, avg_daily: 8.125, covered_days: 8, supply_days: 11.7 },
      { windowDays: 90, expense_qty: 65, avg_daily: 8.125, covered_days: 8, supply_days: 11.7 },
    ],
    dailyRows,
    endDateIso: '2026-12-14',
    backToPage: 2,
  });
  assert.match(statsCard.text, /📊 <b>Меропенем 1 г<\/b>/);
  assert.match(statsCard.text, /Дни без отчёта: 11/);
  assert.match(statsCard.text, /за период 01\.12–05\.12: всего 50, в среднем 10\/день/);
  assert.equal(statsCard.text.includes('5000'), false);
  assert.equal(statsCard.text.includes('9500'), false);

  // 6. Проверка генерации Excel: листы, закреплённая первая строка, числа как числа, колонки сумм только у админов
  const userItemXls = await buildOgfItemExcelBuffer({
    meta: {
      code: 'C001',
      name: 'Меропенем',
      unit: 'фл',
      category: 'Антибиотики',
      mnn: 'Меропенем',
      closing_qty: 95,
      latest_date_to: '2026-12-14',
    },
    dailyRows,
    isAdmin: false,
  });
  const wbUserItem = new ExcelJS.Workbook();
  await wbUserItem.xlsx.load(userItemXls.buffer as unknown as ArrayBuffer);
  const wsUserItem = wbUserItem.getWorksheet('Расход по дням')!;
  assert.ok(wsUserItem);
  assert.equal(wsUserItem.views[0]?.state, 'frozen');
  assert.equal(wsUserItem.views[0]?.ySplit, 1);
  assert.equal(wsUserItem.columnCount, 6);
  assert.equal(typeof wsUserItem.getRow(2).getCell(3).value, 'number');
  assert.ok((wsUserItem.getColumn(1).width ?? 0) >= 10);

  const adminItemXls = await buildOgfItemExcelBuffer({
    meta: {
      code: 'C001',
      name: 'Меропенем',
      unit: 'фл',
      category: 'Антибиотики',
      mnn: 'Меропенем',
      closing_qty: 95,
      latest_date_to: '2026-12-14',
    },
    dailyRows,
    isAdmin: true,
  });
  const wbAdminItem = new ExcelJS.Workbook();
  await wbAdminItem.xlsx.load(adminItemXls.buffer as unknown as ArrayBuffer);
  const wsAdminItem = wbAdminItem.getWorksheet('Расход по дням')!;
  assert.equal(wsAdminItem.columnCount, 9);
  assert.equal(wsAdminItem.getRow(1).getCell(7).value, 'Сумма расхода');

  const userPeriodXls = await buildOgfPeriodExcelBuffer({
    items: sampleConsumption,
    days: 30,
    sortBy: 's',
    isAdmin: false,
  });
  const wbUserPeriod = new ExcelJS.Workbook();
  await wbUserPeriod.xlsx.load(userPeriodXls.buffer as unknown as ArrayBuffer);
  const wsUserPeriod = wbUserPeriod.getWorksheet('Итоги')!;
  assert.ok(wsUserPeriod);
  assert.equal(wsUserPeriod.views[0]?.state, 'frozen');
  assert.equal(wsUserPeriod.columnCount, 9);
  assert.equal(wsUserPeriod.getRow(2).getCell(1).value, 'C001'); // сортировка по количеству

  const adminPeriodXls = await buildOgfPeriodExcelBuffer({
    items: sampleConsumption,
    days: 30,
    sortBy: 's',
    isAdmin: true,
  });
  const wbAdminPeriod = new ExcelJS.Workbook();
  await wbAdminPeriod.xlsx.load(adminPeriodXls.buffer as unknown as ArrayBuffer);
  const wsAdminPeriod = wbAdminPeriod.getWorksheet('Итоги')!;
  assert.equal(wsAdminPeriod.columnCount, 11);
  assert.equal(wsAdminPeriod.getRow(2).getCell(1).value, 'C002'); // сортировка по сумме
});

test('OGF Stage 2 end-to-end: /ogf_days, Top + Excel, Low stock pagination, Statistics sparkline & RBAC', async () => {
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfAccess({ telegramId: 5001, ogfAccess: true });
  await store.upsertUserStatus({
    telegramId: 5002,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });

  const states = new Map<
    number,
    {
      telegram_id: number;
      last_query: string | null;
      last_page: number;
      search_mode: import('./db').UserSearchMode;
      ogf_last_query: string | null;
      ogf_last_page: number;
      ogf_stats_last_query: string | null;
      ogf_stats_last_page: number;
      updated_at: string;
    }
  >();
  let lowDaysSetting = 7;
  const mainQueries: string[] = [];

  const consumptionItems = Array.from({ length: 12 }, (_, idx) => ({
    code: `OGF${String(idx + 1).padStart(3, '0')}`,
    name: idx === 0 ? 'Меропенем 1 г' : `Позиция ОГФ ${idx + 1}`,
    unit: 'фл',
    category: idx % 2 === 0 ? 'Антибиотики' : 'Растворы',
    mnn: idx === 0 ? 'Меропенем' : 'Натрия хлорид',
    expense_qty: 120 - idx * 5,
    expense_sum: idx === 11 ? 9_000_000 : (120 - idx * 5) * 1000,
    closing_qty: (idx + 1) * 5,
    closing_sum: (idx + 1) * 5000,
    covered_days: 10,
    avg_daily: (120 - idx * 5) / 10,
    supply_days: ((idx + 1) * 5) / ((120 - idx * 5) / 10),
    report_days: 10,
    period_from: '2026-12-05',
    period_to: '2026-12-14',
  }));

  const statsSearchItems = Array.from({ length: 7 }, (_, idx) => ({
    code: `ST${idx + 1}`,
    name: `Нулевой остаток статистика ${idx + 1}`,
    unit: 'амп',
    closing_qty: 0,
    mnn: 'Дексаметазон',
    is_fuzzy: false,
    expense_qty: 10,
    date_from: '2026-12-14',
    date_to: '2026-12-14',
  }));

  const bot = createBot(
    config,
    { store },
    {
      now: () => new Date('2026-12-14T10:00:00Z'),
      search: {
        async searchItems({ query }) {
          mainQueries.push(query);
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardRows() {
          return [];
        },
        async getUserState(id) {
          return states.get(id) ?? null;
        },
        async saveUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: 'main' as const,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-14T00:00:00Z',
          };
          cur.last_query = lastQuery;
          cur.last_page = lastPage ?? 1;
          cur.search_mode = 'main';
          states.set(telegramId, cur);
        },
        async getLastSync() {
          return '14.12.2026 08:00';
        },
        async getDigestDays() {
          return 90;
        },
      },
      ogf: {
        async saveReport() {
          throw new Error('not used');
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async setSearchMode({ telegramId, mode }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: mode,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-14T00:00:00Z',
          };
          cur.search_mode = mode;
          states.set(telegramId, cur);
        },
        async saveOgfUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId)!;
          cur.ogf_last_query = lastQuery;
          cur.ogf_last_page = lastPage ?? 1;
        },
        async getLowDays() {
          return lowDaysSetting;
        },
        async setLowDays(days) {
          lowDaysSetting = days;
        },
        async getConsumption({ category }) {
          if (category) {
            return consumptionItems.filter((i) => i.category === category);
          }
          return consumptionItems;
        },
        async listCategories() {
          return ['Антибиотики', 'Растворы'];
        },
        async getDaily({ code }) {
          return [
            {
              report_id: 1,
              date_from: '2026-12-14',
              date_to: '2026-12-14',
              period_days: 1,
              is_single_day: true,
              expense_qty: code === 'ST1' ? 4 : 12,
              expense_sum: 4000,
              receipt_qty: 0,
              receipt_sum: 0,
              closing_qty: 0,
              closing_sum: 0,
              avg_daily: 4,
              summary_line: null,
            },
          ];
        },
        async searchAllItems({ query, limit = 5, offset = 0 }) {
          if (query === 'точный') {
            return { items: [statsSearchItems[0]], totalCount: 1, isFuzzy: false };
          }
          return {
            items: statsSearchItems.slice(offset, offset + limit),
            totalCount: statsSearchItems.length,
            isFuzzy: false,
          };
        },
        async getStatsItemMeta(code) {
          return {
            code,
            name: 'Меропенем 1 г',
            unit: 'фл',
            category: 'Антибиотики',
            mnn: 'Меропенем',
            closing_qty: 0,
            latest_date_to: '2026-12-14',
          };
        },
        async saveOgfStatsUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: 'ogf_stats' as const,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-14T00:00:00Z',
          };
          cur.search_mode = 'ogf_stats';
          cur.ogf_stats_last_query = lastQuery;
          cur.ogf_stats_last_page = lastPage ?? 1;
          states.set(telegramId, cur);
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // 1. Пользователь 5002 без ogf_access блокируется на всех новых callback'ах и /ogf_days
  for (const cb of [
    'ogf:menu:anomalies',
    'ogf:menu:dynamics',
    'ogfa:overview',
    'ogfsp:1',
    'ogfsi:ST1',
    'ogfsx:ST1',
  ]) {
    calls.length = 0;
    await bot.handleUpdate(makeCallbackUpdate(800, 5002, cb));
    assert.match(String(calls.at(-1)?.payload.text), /нет доступа к разделу ОГФ/i);
  }
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(801, 5001, '/ogf_days 14'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/i);

  // 2. Админ меняет порог /ogf_days 15 (и проверяет валидацию)
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(802, 1001, '/ogf_days 200'));
  assert.match(String(calls.at(-1)?.payload.text), /от 1 до 90/i);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(803, 1001, '/ogf_days 15'));
  assert.equal(lowDaysSetting, 15);
  assert.match(String(calls.at(-1)?.payload.text), /обновлён: 15 дн\./);

  // 3. Разделы руководства отвечают «Раздел доступен руководству» пользователю без ogf_money
  for (const [idx, stubCb] of (['ogf:menu:dynamics', 'ogf:menu:money', 'ogf:menu:excel'] as const).entries()) {
    calls.length = 0;
    await bot.handleUpdate(makeCallbackUpdate(804 + idx, 5001, stubCb));
    const ans = calls.find((c) => c.method === 'answerCallbackQuery')?.payload;
    assert.equal(ans?.text, 'Раздел доступен руководству');
  }

  // 4. «Позиция ОГФ» (бывшая «Статистика»): режим ogf_stats, поиск нулевых остатков, пагинация, карточка с 8-недельным графиком и Excel
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(810, 5001, 'ogf:menu:stats'));
  assert.equal(states.get(5001)?.search_mode, 'ogf_stats');

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(811, 5001, 'дексаметазон'));
  assert.match(String(calls.at(-1)?.payload.text), /Найдено 7 \(Статистика ОГФ\)/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(812, 5001, 'ogfsp:2'));
  assert.equal(states.get(5001)?.ogf_stats_last_page, 2);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(813, 5001, 'ogfsi:ST6'));
  const statsCardEdit = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(statsCardEdit, /Расход за 14 дн\.:/);
  assert.match(statsCardEdit, /Дни без отчёта:/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(814, 5001, 'ogfsx:ST6'));
  assert.ok(calls.some((c) => c.method === 'sendDocument'));

  // Точное совпадение 1 позиции -> сразу карточка статистики
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(815, 5001, 'точный'));
  assert.match(String(calls.at(-1)?.payload.text), /^📊 <b>Меропенем 1 г<\/b>/);

  // 6. Кнопка «🔍 Поиск» сбрасывает search_mode обратно из 'ogf_stats' в 'main'
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(816, 5001, KEYBOARD_BUTTONS.search));
  assert.equal(states.get(5001)?.search_mode, 'main');

  await bot.handleUpdate(makeMessageUpdate(817, 5001, 'анальгин'));
  assert.deepEqual(mainQueries, ['анальгин']);
});

test('OGF period extraction: single-day, all top-12 cells, Период row, caption fallback, 5-cell diagnostic & validation', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const { OgfImportError, parseOgfXlsxFile } = await import('./ogfImport');

  async function buildCustomHeaderOgfBuffer(
    configureTop: (ws: import('exceljs').Worksheet) => void,
  ): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Лист1');
    configureTop(ws);

    const h = ws.getRow(13);
    h.getCell(2).value = 'Номенклатура';
    h.getCell(6).value = 'Код';
    h.getCell(7).value = 'Ед.изм.';
    h.getCell(11).value = 'Начальный остаток';
    h.getCell(13).value = 'Итого приход';
    h.getCell(15).value = 'Итого расход';
    h.getCell(18).value = 'Конечный остаток';

    const sh = ws.getRow(14);
    sh.getCell(11).value = 'Количество';
    sh.getCell(12).value = 'Сумма';
    sh.getCell(13).value = 'Количество';
    sh.getCell(14).value = 'Сумма';
    sh.getCell(15).value = 'Количество';
    sh.getCell(16).value = 'Сумма';
    sh.getCell(18).value = 'Количество';
    sh.getCell(19).value = 'Сумма';

    const d = ws.getRow(15);
    d.getCell(2).value = 'Парацетамол 500 мг';
    d.getCell(6).value = '0000999';
    d.getCell(7).value = 'таб';
    d.getCell(11).value = 10;
    d.getCell(12).value = 100;
    d.getCell(13).value = 0;
    d.getCell(14).value = 0;
    d.getCell(15).value = 2;
    d.getCell(16).value = 20;
    d.getCell(18).value = 8;
    d.getCell(19).value = 80;

    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  const fixedNow = new Date('2026-12-03T10:00:00+05:00');

  // 1. Однодневный отчёт с «за ... г.» и неразрывными пробелами в другой ячейке (не A2), объединённой с соседними
  const singleCellD3Buf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A1').value = 'Организация: Аптека ОДБ';
    ws.getCell('D3').value = 'Материальная\u00A0ведомость   за\u00A003.12.2026\u00A0г.';
    ws.mergeCells('D3:H3');
    ws.getCell('B11').value = 'Склад Равно "Отделение ОГФ"';
  });
  const singleRes = await parseOgfXlsxFile(singleCellD3Buf, 'Отделение ОГФ', {
    now: fixedNow,
  });
  assert.equal(singleRes.dateFrom, '2026-12-03');
  assert.equal(singleRes.dateTo, '2026-12-03');

  // 2. Диапазон с разделителями «по», «—» без пробелов, «за» и дата в соседних ячейках
  const poRangeBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('C4').value = 'Ведомость остатков за\u00A001.12.2026\u00A0г. по 03.12.2026 г.';
    ws.getCell('A10').value = 'Склад Равно "Отделение ОГФ"';
  });
  const poRes = await parseOgfXlsxFile(poRangeBuf, 'Отделение ОГФ', {
    now: fixedNow,
  });
  assert.equal(poRes.dateFrom, '2026-12-01');
  assert.equal(poRes.dateTo, '2026-12-03');

  const compactDashSplitBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A2').value = 'Материальная ведомость за';
    ws.getCell('B2').value = '01.12.2026—03.12.2026';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  const compactRes = await parseOgfXlsxFile(compactDashSplitBuf, 'Отделение ОГФ', {
    now: fixedNow,
  });
  assert.equal(compactRes.dateFrom, '2026-12-01');
  assert.equal(compactRes.dateTo, '2026-12-03');

  // 3. Если нет «за», используется строка отбора «Период ...»
  const periodRowBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A2').value = 'Материальная ведомость по складу';
    ws.getCell('A3').value = 'Период: 01.12.2026 - 03.12.2026 г.';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  const periodRowRes = await parseOgfXlsxFile(periodRowBuf, 'Отделение ОГФ', {
    now: fixedNow,
  });
  assert.equal(periodRowRes.dateFrom, '2026-12-01');
  assert.equal(periodRowRes.dateTo, '2026-12-03');

  // 4. Запасной разбор периода из подписи (caption) и диагностика первых 5 непустых ячеек при отсутствии
  const noPeriodBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A1').value =
      'Очень длинный заголовок организации Аптека ОДБ который нужно обрезать до восьмидесяти символов в подсказке администратору';
    ws.mergeCells('A1:E1');
    ws.getCell('B2').value = 'Материальная ведомость (без даты)';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
    ws.getCell('A5').value = 'Подразделение: Терапия';
    ws.getCell('A6').value = 'Ответственный: Иванов И.И.';
    ws.getCell('A7').value = 'Шестая ячейка не должна попасть';
  });

  const captionRes = await parseOgfXlsxFile(noPeriodBuf, 'Отделение ОГФ', {
    caption: '03.12.2026',
    now: fixedNow,
  });
  assert.equal(captionRes.dateFrom, '2026-12-03');
  assert.equal(captionRes.dateTo, '2026-12-03');

  await assert.rejects(
    () => parseOgfXlsxFile(noPeriodBuf, 'Отделение ОГФ', { now: fixedNow }),
    (err: unknown) => {
      if (!(err instanceof OgfImportError)) return false;
      assert.match(err.message, /Не нашёл период в файле/);
      assert.match(err.message, /1\. «Очень длинный заголовок/);
      assert.match(err.message, /5\. «Ответственный: Иванов И\.И\.»/);
      assert.doesNotMatch(err.message, /Шестая ячейка/);
      assert.match(err.message, /подписи/i);
      const firstLine = err.message
        .split('\n')
        .find((l) => l.startsWith('1. «'));
      assert.ok(firstLine);
      const snippet = firstLine.slice(4, -1);
      assert.ok(snippet.length <= 80);
      return true;
    },
  );

  // 5. Проверки корректности: dateFrom > dateTo, дата в будущем по Asia/Almaty, > 400 дней
  const reversedBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A2').value = 'Материальная ведомость за 03.12.2026 - 01.12.2026';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  await assert.rejects(
    () => parseOgfXlsxFile(reversedBuf, 'Отделение ОГФ', { now: fixedNow }),
    (err: unknown) =>
      err instanceof OgfImportError && /больше даты окончания/.test(err.message),
  );

  const futureBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A2').value = 'Материальная ведомость за 04.12.2026';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  await assert.rejects(
    () => parseOgfXlsxFile(futureBuf, 'Отделение ОГФ', { now: fixedNow }),
    (err: unknown) =>
      err instanceof OgfImportError && /в будущем/.test(err.message),
  );

  const tooLongBuf = await buildCustomHeaderOgfBuffer((ws) => {
    ws.getCell('A2').value = 'Материальная ведомость за 01.01.2025 - 03.12.2026';
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  await assert.rejects(
    () => parseOgfXlsxFile(tooLongBuf, 'Отделение ОГФ', { now: fixedNow }),
    (err: unknown) =>
      err instanceof OgfImportError && /400 дней/.test(err.message),
  );

  // 6. Сквозная загрузка через обработчик бота с датой в caption
  const savedPeriods: Array<{ dateFrom: string; dateTo: string }> = [];
  const calls: RecordedApiCall[] = [];
  const bot = createBot(
    makeTestConfig(),
    { store: new InMemoryAccessStore() },
    {
      downloadDocument: async () => noPeriodBuf,
      ogf: {
        async saveReport(params) {
          savedPeriods.push({ dateFrom: params.dateFrom, dateTo: params.dateTo });
          return {
            report_id: 99,
            replaced: false,
            items_count: params.rows.length,
            overlapped_periods: '',
          };
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async getLowDays() {
          return 7;
        },
        async getConsumption() {
          return [];
        },
        async listCategories() {
          return [];
        },
        async getDaily() {
          return [];
        },
        async searchAllItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getStatsItemMeta() {
          return null;
        },
        async setSearchMode() {},
        async saveOgfUserState() {},
        async setLowDays() {},
        async saveOgfStatsUserState() {},
      },
    },
  );
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: 950 } } as never;
  });

  // Без caption — админ получает «Не нашёл период в файле» + ячейки + подсказку
  await bot.handleUpdate({
    update_id: 901,
    message: {
      message_id: 901,
      date: 1735689600,
      chat: { id: 1001, type: 'private' as const, first_name: 'Admin' },
      from: { id: 1001, is_bot: false, first_name: 'Admin' },
      document: {
        file_id: 'doc-no-period',
        file_unique_id: 'doc-no-period-u',
        file_name: 'vedomost.xlsx',
        file_size: noPeriodBuf.length,
      },
    },
  });
  assert.match(String(calls.at(-1)?.payload.text), /Не нашёл период в файле/);

  // С caption «03.12.2026» — файл принимается как однодневный отчёт
  calls.length = 0;
  await bot.handleUpdate({
    update_id: 902,
    message: {
      message_id: 902,
      date: 1735689600,
      chat: { id: 1001, type: 'private' as const, first_name: 'Admin' },
      from: { id: 1001, is_bot: false, first_name: 'Admin' },
      caption: '03.12.2026',
      document: {
        file_id: 'doc-with-caption',
        file_unique_id: 'doc-with-caption-u',
        file_name: 'vedomost.xlsx',
        file_size: noPeriodBuf.length,
      },
    },
  });
  assert.deepEqual(savedPeriods, [
    { dateFrom: '2026-12-03', dateTo: '2026-12-03' },
  ]);
  assert.match(String(calls.at(-1)?.payload.text), /• Период: 03\.12\.2026–03\.12\.2026 \(1 дн\.\)/);
});

test('OGF parser rejects merged group/total rows, checks Итого totals & skipped count, and formats NBSP + <1 day supply', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const { formatOgfUploadReport, parseOgfXlsxFile } = await import('./ogfImport');
  const {
    formatOgfCardView,
    formatOgfMoney,
    formatOgfQuantity,
    formatOgfStatsCardView,
    formatOgfTopResultsView,
  } = await import('./ogfSearch');

  // 1. Собираем ведомость с объединёнными групповыми/итоговыми строками, числами без кода/ед.изм. и нецифровым кодом
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.getCell('A2').value = 'Материальная ведомость за 03.12.2026 г.';
  ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';

  const h = ws.getRow(6);
  // Объединённая шапка «Номенклатура» по A6:D6 — имя должно браться из колонки B, а не A
  h.getCell(1).value = 'Номенклатура';
  ws.mergeCells('A6:D6');
  h.getCell(5).value = 'Счет учета';
  h.getCell(6).value = 'Код';
  h.getCell(7).value = 'Ед.изм.';
  h.getCell(11).value = 'Начальный остаток';
  h.getCell(13).value = 'Итого приход';
  h.getCell(15).value = 'Итого расход';
  h.getCell(18).value = 'Конечный остаток';

  const sh = ws.getRow(7);
  sh.getCell(11).value = 'Количество';
  sh.getCell(12).value = 'Сумма';
  sh.getCell(13).value = 'Количество';
  sh.getCell(14).value = 'Сумма';
  sh.getCell(15).value = 'Количество';
  sh.getCell(16).value = 'Сумма';
  sh.getCell(18).value = 'Количество';
  sh.getCell(19).value = 'Сумма';

  // Групповая строка «_Склады медсестер» с числами и объединением A8:G8 (в прошлом попадала в позиции!)
  const grp1 = ws.getRow(8);
  grp1.getCell(1).value = '_Склады медсестер';
  ws.mergeCells('A8:G8');
  grp1.getCell(11).value = 99999;
  grp1.getCell(15).value = 99999;

  // Строка склада «Отделение ОГФ» с объединением B9:G9 и числами
  const grp2 = ws.getRow(9);
  grp2.getCell(2).value = 'Отделение ОГФ';
  ws.mergeCells('B9:G9');
  grp2.getCell(11).value = 50000;

  // Строка категории с числами, но без кода и единицы измерения
  const catRow = ws.getRow(10);
  catRow.getCell(2).value = '1311_Лексредства ГЗ (239/052/102)';
  catRow.getCell(11).value = 100;
  catRow.getCell(15).value = 10;

  // Строка с названием только в колонке A, без названия в B, но с кодом и единицей -> не должна подставлять A
  const colAOnly = ws.getRow(11);
  colAOnly.getCell(1).value = 'Запасное название в колонке A';
  colAOnly.getCell(6).value = '00000011111';
  colAOnly.getCell(7).value = 'шт';
  colAOnly.getCell(11).value = 5;

  // Строка с нецифровым кодом (не похожим на 00000048975) -> игнорируется
  const badCodeRow = ws.getRow(12);
  badCodeRow.getCell(2).value = 'Лекарство с кривым кодом';
  badCodeRow.getCell(6).value = 'ABC-123';
  badCodeRow.getCell(7).value = 'шт';
  badCodeRow.getCell(11).value = 10;

  // Единственная валидная позиция
  const validRow = ws.getRow(13);
  validRow.getCell(2).value = 'Натрия хлорид 0,9% 200 мл';
  validRow.getCell(6).value = '00000048975';
  validRow.getCell(7).value = 'фл';
  validRow.getCell(11).value = 100;
  validRow.getCell(12).value = 10000;
  validRow.getCell(13).value = 20;
  validRow.getCell(14).value = 2000;
  validRow.getCell(15).value = 15;
  validRow.getCell(16).value = 1500;
  validRow.getCell(18).value = 105;
  validRow.getCell(19).value = 10500;

  // Строка «Итого» (колонка A) с объединением A14:G14 и расхождением по расходу для проверки отчёта
  const totalRow = ws.getRow(14);
  totalRow.getCell(1).value = 'Итого';
  ws.mergeCells('A14:G14');
  totalRow.getCell(11).value = 100;
  totalRow.getCell(12).value = 10000;
  totalRow.getCell(13).value = 20;
  totalRow.getCell(14).value = 2000;
  totalRow.getCell(15).value = 25; // расхождение на -10.00
  totalRow.getCell(16).value = 2500; // расхождение на -1000.00
  totalRow.getCell(18).value = 105;
  totalRow.getCell(19).value = 10500;

  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const report = await parseOgfXlsxFile(buf, 'Отделение ОГФ', {
    now: new Date('2026-12-03T10:00:00+05:00'),
  });

  assert.equal(report.itemsCount, 1);
  assert.equal(report.skippedNonItemCount, 6);
  assert.equal(report.rows[0].code, '00000048975');
  assert.equal(report.rows[0].name, 'Натрия хлорид 0,9% 200 мл');
  assert.equal(report.rows[0].category, 'Лексредства ГЗ');
  assert.equal(report.totalsCheck.totalRowFound, true);
  assert.equal(report.totalsCheck.matched, false);
  assert.equal(report.totalsCheck.mismatches.length, 2);

  const adminMsg = formatOgfUploadReport(report, { replaced: false });
  assert.match(adminMsg, /Позиций: 1/);
  assert.match(adminMsg, /Пропущено нетоварных строк: 6/);
  assert.match(adminMsg, /Расход кол-во \(на −10\.00\)/);
  assert.match(adminMsg, /Расход сумма \(на −1000\.00\)/);

  // 2. Форматирование для телефона: неразрывный пробел U+00A0 и «хватит меньше чем на 1 дн.»
  assert.equal(formatOgfQuantity(3349.33), '3\u00A0349.33');
  assert.equal(formatOgfMoney(123456.78), '123\u00A0456.78');

  const topLessOneDay = formatOgfTopResultsView({
    days: 30,
    categoryIndex: 0,
    categoryLabel: null,
    isAdmin: true,
    page: 1,
    sortBy: 'q',
    items: [
      {
        code: '00000048975',
        name: 'Натрия хлорид',
        unit: 'фл',
        category: 'Растворы',
        mnn: null,
        expense_qty: 3349.33,
        expense_sum: 123456.78,
        closing_qty: 5,
        closing_sum: 500,
        covered_days: 30,
        avg_daily: 111.64,
        supply_days: 0.16,
        report_days: 30,
        period_from: '2026-11-04',
        period_to: '2026-12-03',
      },
    ],
  });
  assert.match(topLessOneDay.text, /3\u00A0349\.33 фл/);
  assert.match(topLessOneDay.text, /123\u00A0456\.78/);
  assert.match(topLessOneDay.text, /хватит меньше чем на 1 дн\./);
  assert.doesNotMatch(topLessOneDay.text, /0\.16 дн\./);

  const cardLessOneDay = formatOgfCardView({
    entry: {
      code: '00000048975',
      name: 'Натрия хлорид',
      unit: 'фл',
      category: 'Растворы',
      mnn: null,
      expense_qty: 3349.33,
      closing_qty: 5,
      date_from: '2026-12-01',
      date_to: '2026-12-03',
    },
  });
  assert.match(cardLessOneDay.text, /хватит меньше чем на 1 дн\./);

  const statsLessOneDay = formatOgfStatsCardView({
    meta: {
      code: '00000048975',
      name: 'Натрия хлорид',
      unit: 'фл',
      category: 'Растворы',
      mnn: null,
      closing_qty: 5,
      latest_date_to: '2026-12-03',
    },
    windows: [
      { windowDays: 7, expense_qty: 300, avg_daily: 100, covered_days: 3, supply_days: 0.05 },
      { windowDays: 30, expense_qty: 300, avg_daily: 100, covered_days: 3, supply_days: 0.05 },
      { windowDays: 90, expense_qty: 300, avg_daily: 100, covered_days: 3, supply_days: 0.05 },
    ],
    dailyRows: [],
    endDateIso: '2026-12-03',
  });
  assert.match(statsLessOneDay.text, /хватит меньше чем на 1 дн\./);
});

test('OGF period word/summary formats, priority rules, /ogf_reports & /ogf_delete confirmation flow', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const {
    formatIsoDateRu,
    formatOgfUploadReport,
    parseOgfPeriodFromText,
    parseOgfXlsxFile,
  } = await import('./ogfImport');

  // 1. Все форматы заголовка 1С из таблицы README (словами, с…по, цифры, месяц, квартал, полугодие, 9 мес., год)
  const formatCases: Array<[string, string, string]> = [
    ['Материальная ведомость за 3 декабря 2026 г. по счетам: 1311', '2026-12-03', '2026-12-03'],
    ['Материальная ведомость за 03 декабря 2026 года', '2026-12-03', '2026-12-03'],
    ['Материальная ведомость за 1 декабря 2026 г. - 3 декабря 2026 г.', '2026-12-01', '2026-12-03'],
    ['Материальная ведомость с 1 декабря 2026 г. по 3 декабря 2026 г.', '2026-12-01', '2026-12-03'],
    ['Материальная ведомость за 01.12.2026 - 03.12.2026', '2026-12-01', '2026-12-03'],
    ['Материальная ведомость за 03.12.2026', '2026-12-03', '2026-12-03'],
    ['Материальная ведомость за Декабрь 2026 г.', '2026-12-01', '2026-12-31'],
    ['Материальная ведомость за 4 квартал 2026 г.', '2026-10-01', '2026-12-31'],
    ['Материальная ведомость за 2 полугодие 2026 г.', '2026-07-01', '2026-12-31'],
    ['Материальная ведомость за 9 месяцев 2026 г.', '2026-01-01', '2026-09-30'],
    ['Материальная ведомость за 2026 г.', '2026-01-01', '2026-12-31'],
  ];

  for (const [headerText, expectedFrom, expectedTo] of formatCases) {
    const parsed = parseOgfPeriodFromText(headerText);
    assert.ok(parsed, `Не распознан заголовок: ${headerText}`);
    assert.equal(parsed.dateFrom, expectedFrom, `dateFrom для: ${headerText}`);
    assert.equal(parsed.dateTo, expectedTo, `dateTo для: ${headerText}`);
  }

  // Проверка всех 12 месяцев в родительном падеже, неразрывных пробелов и разного регистра
  const genitiveMonths = [
    ['15 ЯНВАРЯ 2026 г.', '2026-01-15'],
    ['28\u00A0февраля\u00A02026\u00A0года', '2026-02-28'],
    ['5 Марта 2026 г.', '2026-03-05'],
    ['10 апреля 2026 г.', '2026-04-10'],
    ['1 мая 2026 г.', '2026-05-01'],
    ['30 июня 2026 г.', '2026-06-30'],
    ['7 июля 2026 г.', '2026-07-07'],
    ['19 августа 2026 г.', '2026-08-19'],
    ['2 сентября 2026 г.', '2026-09-02'],
    ['31 октября 2026 г.', '2026-10-31'],
    ['11 ноября 2026 г.', '2026-11-11'],
    ['3 декабря 2026 г.', '2026-12-03'],
  ] as const;
  for (const [token, expectedIso] of genitiveMonths) {
    const parsed = parseOgfPeriodFromText(`Ведомость   за   ${token}  по счетам: 1311`);
    assert.deepEqual(parsed, { dateFrom: expectedIso, dateTo: expectedIso });
  }

  // 2. Разбор реального .xlsx с заголовком «Материальная ведомость за 3 декабря 2026 г. по счетам: 1311»
  // и проверка приоритета: диапазон (в другой ячейке) > одна дата > месяц/квартал/год
  async function buildHeaderOgfXlsx(setupTop: (ws: import('exceljs').Worksheet) => void): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Лист1');
    setupTop(ws);
    const h = ws.getRow(13);
    h.getCell(2).value = 'Номенклатура';
    h.getCell(6).value = 'Код';
    h.getCell(7).value = 'Ед.изм.';
    h.getCell(11).value = 'Начальный остаток';
    h.getCell(13).value = 'Итого приход';
    h.getCell(15).value = 'Итого расход';
    h.getCell(18).value = 'Конечный остаток';
    const sh = ws.getRow(14);
    sh.getCell(11).value = 'Количество';
    sh.getCell(12).value = 'Сумма';
    sh.getCell(13).value = 'Количество';
    sh.getCell(14).value = 'Сумма';
    sh.getCell(15).value = 'Количество';
    sh.getCell(16).value = 'Сумма';
    sh.getCell(18).value = 'Количество';
    sh.getCell(19).value = 'Сумма';
    const d = ws.getRow(15);
    d.getCell(2).value = 'Натрия хлорид 0,9%';
    d.getCell(6).value = '00000048975';
    d.getCell(7).value = 'фл';
    d.getCell(11).value = 10;
    d.getCell(12).value = 100;
    d.getCell(18).value = 10;
    d.getCell(19).value = 100;
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  const wordSingleBuf = await buildHeaderOgfXlsx((ws) => {
    ws.getCell('A2').value = 'Материальная\u00A0ведомость за\u00A03 декабря 2026 г. по счетам: 1311';
    ws.mergeCells('A2:G2');
    ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  });
  const wordSingleReport = await parseOgfXlsxFile(wordSingleBuf, 'Отделение ОГФ', {
    now: new Date('2026-12-03T12:00:00+05:00'),
  });
  assert.equal(wordSingleReport.dateFrom, '2026-12-03');
  assert.equal(wordSingleReport.dateTo, '2026-12-03');
  const uploadMsg = formatOgfUploadReport(wordSingleReport, { replaced: false });
  assert.match(uploadMsg, /• Период: 03\.12\.2026–03\.12\.2026 \(1 дн\.\)/);

  // Приоритет: в строке 2 указан год «за 2026 г.», в строке 3 — одна дата, в строке 10 — диапазон -> должен победить диапазон
  const priorityBuf = await buildHeaderOgfXlsx((ws) => {
    ws.getCell('A2').value = 'Ведомость за 2026 г.';
    ws.getCell('B3').value = 'Материальная ведомость за 3 декабря 2026 г.';
    ws.getCell('C10').value = 'Период с 1 декабря 2026 г. по 3 декабря 2026 г.';
    ws.getCell('A11').value = 'Склад Равно "Отделение ОГФ"';
  });
  const priorityReport = await parseOgfXlsxFile(priorityBuf, 'Отделение ОГФ', {
    now: new Date('2026-12-03T12:00:00+05:00'),
  });
  assert.equal(formatIsoDateRu(priorityReport.dateFrom), '01.12.2026');
  assert.equal(formatIsoDateRu(priorityReport.dateTo), '03.12.2026');

  // 3. Команды админа /ogf_reports и /ogf_delete N (с подтверждением кнопкой «Да, удалить»)
  const config = makeTestConfig({ adminIds: [1001] });
  const accessStore = new InMemoryAccessStore();
  await accessStore.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await accessStore.setUserOgfAccess({ telegramId: 5001, ogfAccess: true });

  const storedReports = [
    {
      id: 7,
      date_from: '2026-12-01',
      date_to: '2026-12-03',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-12-03T03:00:00.000Z', // 08:00 Asia/Almaty
      items_count: 145,
    },
    {
      id: 8,
      date_from: '2026-12-04',
      date_to: '2026-12-04',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-12-04T04:15:00.000Z', // 09:15 Asia/Almaty
      items_count: 150,
    },
  ];
  const ledgerRowsByReport = new Map<number, number>([
    [7, 145],
    [8, 150],
  ]);

  const bot = createBot(
    config,
    { store: accessStore },
    {
      ogf: {
        async saveReport() {
          throw new Error('not used');
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async setSearchMode() {},
        async saveOgfUserState() {},
        async getLowDays() {
          return 7;
        },
        async setLowDays() {},
        async getConsumption() {
          return [];
        },
        async listCategories() {
          return [];
        },
        async getDaily() {
          return [];
        },
        async searchAllItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getStatsItemMeta() {
          return null;
        },
        async saveOgfStatsUserState() {},
        async listReports() {
          return [...storedReports].sort((a, b) => b.id - a.id);
        },
        async getReportById(id) {
          return storedReports.find((r) => r.id === id) ?? null;
        },
        async deleteReport(id) {
          const idx = storedReports.findIndex((r) => r.id === id);
          if (idx === -1) return null;
          const [removed] = storedReports.splice(idx, 1);
          ledgerRowsByReport.delete(id); // имитация ON DELETE CASCADE
          return removed;
        },
      },
    },
  );
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // Обычный пользователь даже с ogf_access не имеет доступа к /ogf_reports и /ogf_delete
  await bot.handleUpdate(makeMessageUpdate(950, 5001, '/ogf_reports'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/i);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(951, 5001, '/ogf_delete 7'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/i);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(952, 5001, 'ogfdel:yes:7'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/i);
  assert.equal(storedReports.length, 2);

  // Админ запрашивает /ogf_reports
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(953, 1001, '/ogf_reports'));
  const reportsListText = String(calls.at(-1)?.payload.text);
  assert.match(reportsListText, /<b>№8<\/b> · 04\.12\.2026–04\.12\.2026 \(1 дн\.\) · 150 поз\. · 04\.12\.2026 09:15/);
  assert.match(reportsListText, /<b>№7<\/b> · 01\.12\.2026–03\.12\.2026 \(3 дн\.\) · 145 поз\. · 03\.12\.2026 08:00/);

  // Неверный аргумент / несуществующий номер
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(954, 1001, '/ogf_delete'));
  assert.match(String(calls.at(-1)?.payload.text), /Пример: \/ogf_delete/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(955, 1001, '/ogf_delete 999'));
  assert.match(String(calls.at(-1)?.payload.text), /№999 не найден/);

  // Отмена удаления по кнопке «Отмена» сохраняет отчёт
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(956, 1001, '/ogf_delete 7'));
  const confirmPayload = calls.at(-1)?.payload as {
    text: string;
    reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  };
  assert.match(confirmPayload.text, /Удалить отчёт ОГФ <b>№7<\/b>\?/);
  const confirmButtons = confirmPayload.reply_markup?.inline_keyboard.flat() ?? [];
  assert.deepEqual(
    confirmButtons.map((b) => ({ text: b.text, data: b.callback_data })),
    [
      { text: 'Да, удалить', data: 'ogfdel:yes:7' },
      { text: 'Отмена', data: 'ogfdel:no:7' },
    ],
  );

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(957, 1001, 'ogfdel:no:7'));
  assert.match(String(calls.find((c) => c.method === 'editMessageText')?.payload.text), /отменено/);
  assert.equal(storedReports.length, 2);

  // Подтверждение кнопкой «Да, удалить» удаляет отчёт и каскадно его ledger
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(958, 1001, 'ogfdel:yes:7'));
  assert.match(
    String(calls.find((c) => c.method === 'editMessageText')?.payload.text),
    /Отчёт ОГФ <b>№7<\/b> \(01\.12\.2026–03\.12\.2026, 3 дн\., 145 поз\.\) удалён/,
  );
  assert.equal(storedReports.length, 1);
  assert.equal(ledgerRowsByReport.has(7), false);
});

test('OGF daily summary: formatting, anomaly detection, subscription, auto-push with guards, /ogf_summary & cron stale reminder', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const {
    buildOgfSummaryMessages,
    computeOgfAnomalyBadge,
    evaluateOgfStaleReminder,
    parseOgfSummaryDateArg,
  } = await import('./ogfSummary');

  // 1. Парсер аргумента /ogf_summary и проверка устаревания отчёта ОГФ
  assert.deepEqual(parseOgfSummaryDateArg('/ogf_summary'), { ok: true, dateIso: null });
  assert.deepEqual(parseOgfSummaryDateArg('/ogf_summary 03.12.2026'), {
    ok: true,
    dateIso: '2026-12-03',
  });
  assert.deepEqual(parseOgfSummaryDateArg('/ogf_summary 31.02.2026'), { ok: false });
  assert.deepEqual(parseOgfSummaryDateArg('/ogf_summary abc'), { ok: false });

  assert.equal(evaluateOgfStaleReminder('2026-12-03', '2026-12-05'), null); // позавчера ещё не просрочено
  assert.equal(evaluateOgfStaleReminder('2026-12-04', '2026-12-05'), null);
  const staleRes = evaluateOgfStaleReminder('2026-12-02', '2026-12-05');
  assert.deepEqual(staleRes, {
    staleDays: 3,
    lastDateRu: '02.12.2026',
    message: 'Отчёт ОГФ не загружался 3 дн. Последний: 02.12.2026',
  });

  // 2. Детектор аномалий: требует >= 5 однодневных отчётов, > 2x среднего и ненулевой прошлый расход
  assert.equal(
    computeOgfAnomalyBadge({
      isSingleDayReport: true,
      code: 'A1',
      expenseQty: 100,
      prevHistory: {
        singleDayReportsCount: 4,
        prevExpenseByCode: { A1: { sum: 40, count: 4 } },
      },
    }),
    null,
  );
  assert.equal(
    computeOgfAnomalyBadge({
      isSingleDayReport: true,
      code: 'A2',
      expenseQty: 100,
      prevHistory: {
        singleDayReportsCount: 5,
        prevExpenseByCode: { A2: { sum: 0, count: 5 } },
      },
    }),
    null,
  );
  assert.equal(
    computeOgfAnomalyBadge({
      isSingleDayReport: true,
      code: 'A1',
      expenseQty: 105,
      prevHistory: {
        singleDayReportsCount: 6,
        prevExpenseByCode: { A1: { sum: 210, count: 6 } }, // среднее 35 -> ровно 3x
      },
    }),
    '↑ в 3 раза выше обычного',
  );

  // 3. Формирование текста сводки (админ vs обычный, NBSP, 3 знака, "меньше 1 дн.", приход и обрезка <= 4000)
  const sampleRows = [
    {
      code: 'A1',
      name: 'Цефтриаксон пор д/ин 1г №1 длинное наименование сверх пятидесяти символов для проверки',
      unit: 'фл',
      category: 'Антибиотики',
      expense_qty: 105.5,
      expense_sum: 211_000,
      receipt_qty: 200,
      closing_qty: 1200.25,
    },
    {
      code: 'A2',
      name: 'Натрия хлорид 0,9% 200 мл',
      unit: 'фл',
      category: 'Растворы',
      expense_qty: 40,
      expense_sum: 40_000,
      receipt_qty: 0,
      closing_qty: 15,
    },
    {
      code: 'A3',
      name: 'Мелкий остаток с нулевым расходом',
      unit: 'амп',
      category: 'Прочее',
      expense_qty: 0,
      expense_sum: 0,
      receipt_qty: 12,
      closing_qty: 10,
    },
  ];
  const sampleConsumption30 = [
    {
      code: 'A2',
      name: 'Натрия хлорид 0,9% 200 мл',
      unit: 'фл',
      category: 'Растворы',
      mnn: null,
      expense_qty: 600,
      expense_sum: 600_000,
      closing_qty: 15,
      closing_sum: 15_000,
      covered_days: 15,
      avg_daily: 40,
      supply_days: 0.375, // < 1 дня
      report_days: 15,
      period_from: '2026-11-19',
      period_to: '2026-12-03',
    },
    {
      code: 'TINY',
      name: 'Расход меньше единицы не попадает',
      unit: 'табл',
      category: null,
      mnn: null,
      expense_qty: 0.5,
      expense_sum: 50,
      closing_qty: 0.1,
      closing_sum: 10,
      covered_days: 15,
      avg_daily: 0.03,
      supply_days: 0.5,
      report_days: 15,
      period_from: '2026-11-19',
      period_to: '2026-12-03',
    },
  ];

  const userSummary = buildOgfSummaryMessages({
    dateFrom: '2026-12-03',
    dateTo: '2026-12-03',
    rows: sampleRows,
    consumption30: sampleConsumption30,
    lowDays: 7,
    prevHistory: {
      singleDayReportsCount: 5,
      prevExpenseByCode: { A1: { sum: 175, count: 5 } }, // среднее 35 -> в 3 раза
    },
    isAdmin: false,
  });
  const adminSummary = buildOgfSummaryMessages({
    dateFrom: '2026-12-03',
    dateTo: '2026-12-03',
    rows: sampleRows,
    consumption30: sampleConsumption30,
    lowDays: 7,
    prevHistory: {
      singleDayReportsCount: 5,
      prevExpenseByCode: { A1: { sum: 175, count: 5 } },
    },
    isAdmin: true,
  });

  assert.equal(userSummary.length, 1);
  assert.match(userSummary[0], /^🏥 <b>ОГФ · расход за 03\.12\.2026<\/b>/);
  assert.match(userSummary[0], /<b>105\.5 фл<\/b> · ↑ в 3 раза выше обычного/);
  assert.match(userSummary[0], /Позиций с расходом: <b>2<\/b>/);
  assert.match(userSummary[0], /меньше 1 дн\./);
  assert.match(userSummary[0], /📥 <b>Пришло за день: 2 позиций<\/b>/);
  assert.equal(userSummary[0].includes('Сумма расхода'), false);
  assert.equal(userSummary[0].includes('251'), false);
  assert.equal(userSummary[0].includes('TINY'), false);
  assert.match(adminSummary[0], /Сумма расхода: <b>251\u00A0000<\/b>/);

  // Проверка разрезания > 4000 символов строго по границам позиций
  const hugeRows = Array.from({ length: 10 }, (_, idx) => ({
    code: `H${idx}`,
    name: `Длинный препарат ОГФ номер ${idx + 1}`,
    unit: 'фл',
    category: 'Тест',
    expense_qty: 100 - idx,
    expense_sum: 1000,
    receipt_qty: idx < 5 ? 50 : 0,
    closing_qty: 2,
  }));
  const hugeConsumption = Array.from({ length: 10 }, (_, idx) => ({
    code: `LC${idx}`,
    name: `Препарат с критически длинным названием ${idx + 1} для проверки разбиения`,
    unit: 'амп',
    category: 'Тест',
    mnn: null,
    expense_qty: 50,
    expense_sum: 500,
    closing_qty: 5,
    closing_sum: 50,
    covered_days: 10,
    avg_daily: 5,
    supply_days: 1,
    report_days: 10,
    period_from: '2026-11-24',
    period_to: '2026-12-03',
  }));
  const chunked = buildOgfSummaryMessages({
    dateFrom: '2026-12-01',
    dateTo: '2026-12-03',
    rows: hugeRows,
    consumption30: hugeConsumption,
    lowDays: 7,
    isAdmin: true,
    nameMaxLen: 50,
  });
  assert.ok(chunked.every((m) => m.length <= 4000));
  assert.match(chunked[0], /за период 01\.12–03\.12/);

  // 4. End-to-end: подписки, меню, автоотправка после загрузки 1-дневного отчёта, защита дублей (push), отзыв прав, 403, /ogf_summary
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfAccess({ telegramId: 5001, ogfAccess: true });
  await store.upsertUserStatus({
    telegramId: 5002,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  }); // без ogf_access
  await store.upsertUserStatus({
    telegramId: 5003,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfAccess({ telegramId: 5003, ogfAccess: true });
  await store.setUserOgfSubscribed({ telegramId: 5003, ogfSubscribed: true });

  const metaMap = new Map<string, string>();
  const singleWb = new ExcelJS.Workbook();
  const ws = singleWb.addWorksheet('Лист1');
  ws.getCell('A2').value = 'Материальная ведомость за 3 декабря 2026 г. по счетам: 1311';
  ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  const h = ws.getRow(6);
  h.getCell(2).value = 'Номенклатура';
  h.getCell(6).value = 'Код';
  h.getCell(7).value = 'Ед.изм.';
  h.getCell(11).value = 'Начальный остаток';
  h.getCell(13).value = 'Итого приход';
  h.getCell(15).value = 'Итого расход';
  h.getCell(18).value = 'Конечный остаток';
  const sh = ws.getRow(7);
  sh.getCell(11).value = 'Количество';
  sh.getCell(12).value = 'Сумма';
  sh.getCell(13).value = 'Количество';
  sh.getCell(14).value = 'Сумма';
  sh.getCell(15).value = 'Количество';
  sh.getCell(16).value = 'Сумма';
  sh.getCell(18).value = 'Количество';
  sh.getCell(19).value = 'Сумма';
  const d = ws.getRow(8);
  d.getCell(2).value = 'Цефтриаксон 1 г';
  d.getCell(6).value = '0000101';
  d.getCell(7).value = 'фл';
  d.getCell(11).value = 200;
  d.getCell(12).value = 200000;
  d.getCell(13).value = 10;
  d.getCell(14).value = 10000;
  d.getCell(15).value = 100;
  d.getCell(16).value = 100000;
  d.getCell(18).value = 110;
  d.getCell(19).value = 110000;
  const singleDayXlsx = Buffer.from(await singleWb.xlsx.writeBuffer());

  let nextReportId = 10;
  let maxDateTo = '2026-12-03';
  const reportsDb = new Map<
    number,
    {
      id: number;
      date_from: string;
      date_to: string;
      rows: import('./ogfSummary').OgfSummaryReportRow[];
    }
  >([
    [
      9,
      {
        id: 9,
        date_from: '2026-12-02',
        date_to: '2026-12-02',
        rows: [
          {
            code: '0000101',
            name: 'Цефтриаксон 1 г',
            unit: 'фл',
            category: 'Антибиотики',
            expense_qty: 20,
            expense_sum: 20000,
            receipt_qty: 0,
            closing_qty: 200,
          },
        ],
      },
    ],
  ]);
  const sleepCalls: number[] = [];

  const bot = createBot(
    config,
    { store },
    {
      downloadDocument: async () => singleDayXlsx,
      ogf: {
        async saveReport(params) {
          const id = nextReportId++;
          reportsDb.set(id, {
            id,
            date_from: params.dateFrom,
            date_to: params.dateTo,
            rows: params.rows.map((r) => ({
              code: r.code,
              name: r.name,
              unit: r.unit,
              category: r.category,
              expense_qty: r.expense_qty,
              expense_sum: r.expense_sum,
              receipt_qty: r.receipt_qty,
              closing_qty: r.closing_qty,
            })),
          });
          return {
            report_id: id,
            replaced: false,
            items_count: params.rows.length,
            overlapped_periods: '',
          };
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async setSearchMode() {},
        async saveOgfUserState() {},
        async getLowDays() {
          return 7;
        },
        async setLowDays() {},
        async getConsumption() {
          return [
            {
              code: '0000101',
              name: 'Цефтриаксон 1 г',
              unit: 'фл',
              category: 'Антибиотики',
              mnn: null,
              expense_qty: 100,
              expense_sum: 100000,
              closing_qty: 110,
              closing_sum: 110000,
              covered_days: 2,
              avg_daily: 50,
              supply_days: 2.2,
              report_days: 2,
              period_from: '2026-12-02',
              period_to: '2026-12-03',
            },
          ];
        },
        async listCategories() {
          return [];
        },
        async getDaily() {
          return [];
        },
        async searchAllItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getStatsItemMeta() {
          return null;
        },
        async saveOgfStatsUserState() {},
        async getMeta(k) {
          return metaMap.get(k) ?? null;
        },
        async setMeta(k, v) {
          metaMap.set(k, v);
        },
        async setUserOgfSubscribed(params) {
          return store.setUserOgfSubscribed(params);
        },
        async listOgfSubscribers() {
          return store.listOgfSubscribers();
        },
        async getReportSummaryData(reportId) {
          const rec = reportsDb.get(reportId);
          if (!rec) return null;
          return {
            report: {
              id: rec.id,
              date_from: rec.date_from,
              date_to: rec.date_to,
              warehouse: 'Отделение ОГФ',
              uploaded_at: '2026-12-03T05:00:00Z',
              items_count: rec.rows.length,
            },
            rows: rec.rows,
            maxDateTo,
          };
        },
        async getLatestReport() {
          return {
            id: 10,
            date_from: '2026-12-03',
            date_to: '2026-12-03',
            warehouse: 'Отделение ОГФ',
            uploaded_at: '2026-12-03T05:00:00Z',
            items_count: 1,
          };
        },
        async getSingleDayReportByDate(isoDate) {
          for (const rec of reportsDb.values()) {
            if (rec.date_from === isoDate && rec.date_to === isoDate) {
              return {
                id: rec.id,
                date_from: rec.date_from,
                date_to: rec.date_to,
                warehouse: 'Отделение ОГФ',
                uploaded_at: '2026-12-02T05:00:00Z',
                items_count: rec.rows.length,
              };
            }
          }
          return null;
        },
        async getPreviousSingleDayHistory() {
          return {
            singleDayReportsCount: 5,
            prevExpenseByCode: { '0000101': { sum: 100, count: 5 } }, // среднее 20 -> 100 в 5 раз
          };
        },
        async sleep(ms) {
          sleepCalls.push(ms);
        },
      },
    },
  );
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const blockedChatIds = new Set<number>([5003]);
  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (
      method === 'sendMessage' &&
      blockedChatIds.has(Number((payload as { chat_id?: unknown }).chat_id))
    ) {
      const err = new Error('Forbidden: bot was blocked by the user');
      (err as unknown as { error_code: number }).error_code = 403;
      throw err;
    }
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // Проверка RBAC на /ogf_subscribe
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(970, 5002, '/ogf_subscribe'));
  assert.match(String(calls.at(-1)?.payload.text), /нет доступа к разделу ОГФ/);

  // Меню ОГФ -> нажатие «🔔 Сводка ОГФ: выкл» включает подписку и обновляет текст кнопки
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(971, 5001, KEYBOARD_BUTTONS.ogf));
  const menuButtons = (
    calls.at(-1)?.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    }
  ).inline_keyboard.flat();
  assert.ok(menuButtons.some((b) => b.text === '🔔 Сводка ОГФ: выкл' && b.callback_data === 'ogf:menu:sub'));

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(972, 5001, 'ogf:menu:sub'));
  assert.equal((await store.getBotUser(5001))?.ogf_subscribed, true);
  const updatedMarkupBtns = (
    calls.find((c) => c.method === 'editMessageReplyMarkup')?.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string }>>;
    }
  ).inline_keyboard.flat();
  assert.ok(updatedMarkupBtns.some((b) => b.text === '🔔 Сводка ОГФ: вкл'));

  // Админ подписывается через /ogf_subscribe
  await bot.handleUpdate(makeMessageUpdate(973, 1001, '/ogf_subscribe'));
  assert.equal((await store.getBotUser(1001))?.ogf_subscribed, true);

  // Также проверяем, что пользователь с отозванным ogf_access (5004), даже с ogf_subscribed = true, не получит рассылку
  await store.upsertUserStatus({
    telegramId: 5004,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfSubscribed({ telegramId: 5004, ogfSubscribed: true });

  function makeSingleDayUploadUpdate(updateId: number, caption?: string) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 1001, type: 'private' as const, first_name: 'Admin' },
        from: { id: 1001, is_bot: false, first_name: 'Admin' },
        caption,
        document: {
          file_id: `ogf_${updateId}`,
          file_unique_id: `uogf_${updateId}`,
          file_name: 'ogf_day.xlsx',
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          file_size: singleDayXlsx.length,
        },
      },
    };
  }

  // Пользователь 5005 с ogf_access + ogf_money + ogf_subscribed должен получить сумму (в учётных ценах) и аномалии
  await store.upsertUserStatus({
    telegramId: 5005,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfAccess({ telegramId: 5005, ogfAccess: true });
  await store.setUserOgfMoney({ telegramId: 5005, ogfMoney: true });
  await store.setUserOgfSubscribed({ telegramId: 5005, ogfSubscribed: true });

  // Загрузка однодневного отчёта 03.12.2026 -> пуш 1001 (с суммой), 5001 (без суммы), 5005 (с ogf_money -> с суммой), 5003 (403 -> сброс), пропуск 5004
  calls.length = 0;
  await bot.handleUpdate(makeSingleDayUploadUpdate(974));
  const summarySends = calls.filter(
    (c) =>
      c.method === 'sendMessage' &&
      String(c.payload.text).includes('ОГФ · расход за 03.12.2026'),
  );
  assert.equal(summarySends.length, 4); // 1001, 5001, 5005 и попытка 5003
  const sendToAdmin = summarySends.find((c) => c.payload.chat_id === 1001)!;
  const sendToUser = summarySends.find((c) => c.payload.chat_id === 5001)!;
  const sendToMoneyUser = summarySends.find((c) => c.payload.chat_id === 5005)!;
  assert.match(
    String(sendToAdmin.payload.text),
    /Сумма расхода: <b>100\u00A0000<\/b> \(в учётных ценах\)/,
  );
  assert.match(String(sendToAdmin.payload.text), /↑ в 5 раза выше обычного/);
  assert.match(String(sendToAdmin.payload.text), /🚨 Аномалий:/);
  assert.match(
    String(sendToMoneyUser.payload.text),
    /Сумма расхода: <b>100\u00A0000<\/b> \(в учётных ценах\)/,
  );
  assert.equal(String(sendToUser.payload.text).includes('Сумма расхода'), false);
  assert.equal(String(sendToUser.payload.text).includes('в учётных ценах'), false);
  assert.equal(summarySends.some((c) => c.payload.chat_id === 5004), false);
  assert.equal((await store.getBotUser(5003))?.ogf_subscribed, false);
  assert.equal(metaMap.get('ogf_last_pushed_date'), '2026-12-03');
  assert.ok(sleepCalls.length >= 1);

  // Повторная загрузка той же даты без push -> повторно НЕ отправляет сводку
  calls.length = 0;
  await bot.handleUpdate(makeSingleDayUploadUpdate(975));
  assert.equal(
    calls.filter((c) => String(c.payload.text ?? '').includes('ОГФ · расход за')).length,
    0,
  );

  // С подписью push -> отправляет повторно
  calls.length = 0;
  await bot.handleUpdate(makeSingleDayUploadUpdate(976, 'push'));
  assert.equal(
    calls.filter((c) => String(c.payload.text ?? '').includes('ОГФ · расход за 03.12.2026'))
      .length,
    3, // 1001, 5001 и 5005 (5003 уже отписан)
  );

  // Команда /ogf_summary 02.12.2026: только админу, только себе, не меняет ogf_last_pushed_date
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(977, 5001, '/ogf_summary 02.12.2026'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(978, 1001, '/ogf_summary 02.12.2026'));
  const manualCalls = calls.filter((c) => c.method === 'sendMessage');
  assert.equal(manualCalls.length, 1);
  assert.equal(manualCalls[0].payload.chat_id, 1001);
  assert.match(String(manualCalls[0].payload.text), /ОГФ · расход за 02\.12\.2026/);
  assert.equal(metaMap.get('ogf_last_pushed_date'), '2026-12-03');

  // /ogf_unsubscribe отключает подписку
  await bot.handleUpdate(makeMessageUpdate(979, 5001, '/ogf_unsubscribe'));
  assert.equal((await store.getBotUser(5001))?.ogf_subscribed, false);

  // 5. Cron: напоминание администраторам о неактуальности ОГФ не чаще раза в день (meta.ogf_last_reminder_date)
  const cronMeta = new Map<string, string>();
  const adminNotices: string[] = [];
  const cronRes1 = await runDigest({
    config,
    now: () => new Date('2026-12-05T03:00:00Z'), // 08:00 Asia/Almaty
    getMeta: async (k) => cronMeta.get(k) ?? null,
    setMeta: async (k, v) => {
      cronMeta.set(k, v);
    },
    getExpiringStock: async () => [],
    getLatestOgfReportDate: async () => '2026-12-02', // 3 дня назад (< позавчера 03.12)
    listSubscribers: async () => [],
    listApprovedUserIds: async () => new Set(),
    sendMessage: async (_chatId, text) => {
      adminNotices.push(text);
    },
    sendDocument: async () => {},
    sleep: async () => {},
  });
  assert.equal(cronRes1.ogfStaleDays, 3);
  assert.equal(cronRes1.ogfNotifiedAdmins, 1);
  assert.equal(cronMeta.get('ogf_last_reminder_date'), '2026-12-05');
  assert.ok(adminNotices.includes('Отчёт ОГФ не загружался 3 дн. Последний: 02.12.2026'));

  // Повторный запуск в тот же день (если сбросить digest_last_date) не шлёт второй раз напоминание ОГФ
  cronMeta.delete('digest_last_date');
  adminNotices.length = 0;
  const cronRes2 = await runDigest({
    config,
    now: () => new Date('2026-12-05T04:00:00Z'),
    getMeta: async (k) => cronMeta.get(k) ?? null,
    setMeta: async (k, v) => {
      cronMeta.set(k, v);
    },
    getExpiringStock: async () => [],
    getLatestOgfReportDate: async () => '2026-12-02',
    listSubscribers: async () => [],
    listApprovedUserIds: async () => new Set(),
    sendMessage: async (_chatId, text) => {
      adminNotices.push(text);
    },
    sendDocument: async () => {},
    sleep: async () => {},
  });
  assert.equal(cronRes2.ogfNotifiedAdmins, 0);
  assert.equal(adminNotices.length, 0);
});

test('getOgfReportSummaryData и getOgfPreviousSingleDayHistory не обращаются к ogf_ledger.id и корректно пагинируют по (report_id, code)', async () => {
  const {
    getOgfReportSummaryData,
    getOgfPreviousSingleDayHistory,
  } = await import('./db');

  interface LedgerRow {
    report_id: number;
    code: string;
    name: string;
    unit: string;
    category: string | null;
    expense_qty: number;
    expense_sum: number;
    receipt_qty: number;
    closing_qty: number;
  }

  const reportRows = [
    {
      id: 1,
      date_from: '2026-11-26',
      date_to: '2026-11-26',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-11-26T10:00:00Z',
      items_count: 1,
    },
    {
      id: 2,
      date_from: '2026-11-27',
      date_to: '2026-11-27',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-11-27T10:00:00Z',
      items_count: 1,
    },
    {
      id: 3,
      date_from: '2026-11-28',
      date_to: '2026-11-28',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-11-28T10:00:00Z',
      items_count: 1,
    },
    {
      id: 4,
      date_from: '2026-11-29',
      date_to: '2026-11-29',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-11-29T10:00:00Z',
      items_count: 1,
    },
    {
      id: 5,
      date_from: '2026-11-30',
      date_to: '2026-11-30',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-11-30T10:00:00Z',
      items_count: 1,
    },
    {
      id: 6,
      date_from: '2026-12-03',
      date_to: '2026-12-03',
      warehouse: 'Отделение ОГФ',
      uploaded_at: '2026-12-03T10:00:00Z',
      items_count: 1005,
    },
  ];

  const ledgerRows: LedgerRow[] = [];
  for (let rId = 1; rId <= 5; rId += 1) {
    ledgerRows.push({
      report_id: rId,
      code: '00001',
      name: 'Позиция 1',
      unit: 'фл',
      category: 'Антибиотики',
      expense_qty: rId * 10,
      expense_sum: rId * 100,
      receipt_qty: 0,
      closing_qty: 100,
    });
  }
  for (let i = 1; i <= 1005; i += 1) {
    ledgerRows.push({
      report_id: 6,
      code: String(i).padStart(5, '0'),
      name: `Позиция ${i}`,
      unit: 'фл',
      category: 'Антибиотики',
      expense_qty: i === 1 ? 200 : 1,
      expense_sum: 100,
      receipt_qty: 0,
      closing_qty: 50,
    });
  }

  const ledgerOrderCols: string[] = [];

  // Минимальный mock SupabaseClient, имитирующий проверку схемы ogf_ledger без колонки id
  const fakeDb = {
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      const orders: Array<{ col: string; asc: boolean }> = [];
      let selectCols = '*';
      let rangeBounds: [number, number] | null = null;
      let limitCount: number | null = null;

      const execute = async (): Promise<{
        data: Record<string, unknown>[] | null;
        error: { message: string; code?: string } | null;
      }> => {
        if (table === 'ogf_ledger') {
          if (/\bid\b/.test(selectCols) || orders.some((o) => o.col === 'id')) {
            return {
              data: null,
              error: {
                message: 'column ogf_ledger.id does not exist',
                code: '42703',
              },
            };
          }
          for (const o of orders) {
            ledgerOrderCols.push(o.col);
          }
        }

        const source: Record<string, unknown>[] =
          table === 'ogf_reports'
            ? reportRows.map((r) => ({ ...r }))
            : table === 'ogf_ledger'
              ? ledgerRows.map((r) => ({ ...r }))
              : [];

        let filtered = source.filter((row) => filters.every((fn) => fn(row)));
        if (orders.length > 0) {
          filtered = [...filtered].sort((a, b) => {
            for (const o of orders) {
              const av = a[o.col];
              const bv = b[o.col];
              let cmp = 0;
              if (typeof av === 'number' && typeof bv === 'number') {
                cmp = av - bv;
              } else {
                cmp = String(av ?? '').localeCompare(String(bv ?? ''));
              }
              if (cmp !== 0) {
                return o.asc ? cmp : -cmp;
              }
            }
            return 0;
          });
        }
        if (rangeBounds) {
          filtered = filtered.slice(rangeBounds[0], rangeBounds[1] + 1);
        } else if (limitCount !== null) {
          filtered = filtered.slice(0, limitCount);
        }
        return { data: filtered, error: null };
      };

      const builder = {
        select(cols: string) {
          selectCols = cols;
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val);
          return builder;
        },
        in(col: string, vals: unknown[]) {
          const set = new Set(vals);
          filters.push((row) => set.has(row[col]));
          return builder;
        },
        gte(col: string, val: string) {
          filters.push((row) => String(row[col] ?? '') >= val);
          return builder;
        },
        lte(col: string, val: string) {
          filters.push((row) => String(row[col] ?? '') <= val);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orders.push({ col, asc: opts?.ascending ?? true });
          return builder;
        },
        range(from: number, to: number) {
          rangeBounds = [from, to];
          return execute();
        },
        limit(count: number) {
          limitCount = count;
          return builder;
        },
        async maybeSingle() {
          const res = await execute();
          return {
            data: res.data && res.data.length > 0 ? res.data[0] : null,
            error: res.error,
          };
        },
        then<TResult1 = Awaited<ReturnType<typeof execute>>>(
          onfulfilled?:
            | ((value: Awaited<ReturnType<typeof execute>>) => TResult1 | PromiseLike<TResult1>)
            | null,
        ) {
          return execute().then(onfulfilled);
        },
      };
      return builder;
    },
  } as unknown as import('@supabase/supabase-js').SupabaseClient;

  const summaryData = await getOgfReportSummaryData(6, fakeDb);
  assert.ok(summaryData);
  assert.equal(summaryData.report.id, 6);
  assert.equal(summaryData.maxDateTo, '2026-12-03');
  assert.equal(summaryData.rows.length, 1005);
  assert.equal(summaryData.rows[0].code, '00001');
  assert.equal(summaryData.rows[1004].code, '01005');

  const history = await getOgfPreviousSingleDayHistory(
    {
      beforeDateIso: '2026-12-03',
      days: 7,
      codes: ['00001'],
    },
    fakeDb,
  );
  assert.equal(history.singleDayReportsCount, 5);
  assert.deepEqual(history.prevExpenseByCode['00001'], {
    sum: 150,
    count: 5,
  });
  assert.equal(ledgerOrderCols.includes('id'), false);
  assert.ok(ledgerOrderCols.includes('report_id'));
  assert.ok(ledgerOrderCols.includes('code'));
});

test('isTelegramBlockedError и защита cron от бесконечных повторов при постоянном sent === 0', async () => {
  const { isTelegramBlockedError } = await import('./telegramErrors');

  assert.equal(isTelegramBlockedError({ error_code: 403 }), true);
  assert.equal(
    isTelegramBlockedError(new Error('Forbidden: bot was blocked by the user')),
    true,
  );
  assert.equal(isTelegramBlockedError(new Error('ETIMEDOUT')), false);

  const config = makeTestConfig({ adminIds: [1001] });
  const metaStore = new Map<string, string>();
  const runOnce = () =>
    runDigest({
      config,
      now: () => new Date('2026-12-04T03:00:00Z'),
      getMeta: async (k) => metaStore.get(k) ?? null,
      setMeta: async (k, v) => {
        metaStore.set(k, v);
      },
      getExpiringStock: async () => [],
      listSubscribers: async () => [5001],
      listApprovedUserIds: async () => new Set([5001]),
      unsubscribeUser: async () => {},
      sleep: async () => {},
      sendMessage: async () => {
        throw new Error('502 Bad Gateway');
      },
      sendDocument: async () => {},
    });

  // 1-я и 2-я неудачи (sent === 0) допускают ретрай, но фиксируют счётчик попыток
  const a1 = await runOnce();
  assert.equal(a1.alreadySent, false);
  assert.equal(a1.отправлено, 0);
  assert.equal(a1.ошибок, 1);
  assert.equal(metaStore.get('digest_fail_attempts'), '2026-12-04:1');
  assert.equal(metaStore.has('digest_last_date'), false);

  const a2 = await runOnce();
  assert.equal(a2.alreadySent, false);
  assert.equal(a2.отправлено, 0);
  assert.equal(metaStore.get('digest_fail_attempts'), '2026-12-04:2');
  assert.equal(metaStore.has('digest_last_date'), false);

  // 3-я подряд неудача за день закрывает ретраи на сегодня через digest_last_date
  const a3 = await runOnce();
  assert.equal(a3.alreadySent, false);
  assert.equal(a3.отправлено, 0);
  assert.equal(metaStore.get('digest_fail_attempts'), '2026-12-04:3');
  assert.equal(metaStore.get('digest_last_date'), '2026-12-04');

  // 4-й запуск в тот же день останавливается защитой alreadySent
  const a4 = await runOnce();
  assert.equal(a4.alreadySent, true);
});

test('OGF calendar weeks (Asia/Almaty Mon-Sun), boundary crossing exclusion, and 5 anomaly rules', async () => {
  const {
    buildOgf8WeekBars,
    computeOgfAnalysisMetaFromReports,
    computeOgfAnomaliesFromData,
    computeOgfWeeksFromReports,
    formatOgfAnomaliesView,
    formatOgfParamsView,
    getIsoWeekStartAlmaty,
    parseOgfSetArg,
  } = await import('./ogfAnomalies');

  // 1. Проверка недели пн-вс по календарным датам
  assert.equal(getIsoWeekStartAlmaty('2026-11-30'), '2026-11-30'); // понедельник
  assert.equal(getIsoWeekStartAlmaty('2026-12-06'), '2026-11-30'); // воскресенье той же недели
  assert.equal(getIsoWeekStartAlmaty('2026-12-07'), '2026-12-07'); // следующий понедельник

  // 2. Разбор /ogf_set и форматирование /ogf_params
  assert.deepEqual(parseOgfSetArg('/ogf_set ogf_growth_ratio 2.25'), {
    ok: true,
    key: 'ogf_growth_ratio',
    value: 2.25,
    formattedValue: '2.25',
  });
  assert.deepEqual(parseOgfSetArg('/ogf_set ogf_low_days 14'), {
    ok: true,
    key: 'ogf_low_days',
    value: 14,
    formattedValue: '14',
  });
  assert.equal(parseOgfSetArg('/ogf_set unknown_key 5').ok, false);
  assert.equal(parseOgfSetArg('/ogf_set ogf_low_days 7.5').ok, false);
  assert.match(formatOgfParamsView({
    ogf_growth_ratio: 1.5,
    ogf_growth_base_floor: 2,
    ogf_growth_base_floor_sum: 2000,
    ogf_min_units: 5,
    ogf_min_sum: 5000,
    ogf_money_jump_ratio: 1.3,
    ogf_low_days: 7,
  }), /ogf_growth_base_floor_sum/);

  // 3. Недостаточная история (< 4 полных недель и < 30 дней): real_growth/new_or_revived/stop/stale/money_jump отключены, errors работает
  const shortReports = [
    { id: 1, date_from: '2026-11-02', date_to: '2026-11-08' }, // 1 полная неделя (7 дн.)
    { id: 2, date_from: '2026-11-09', date_to: '2026-11-12' }, // неполная неделя (4 дн.)
    { id: 3, date_from: '2026-11-15', date_to: '2026-11-18' }, // пересекает вс 15.11 -> пн 16.11!
  ];
  const shortLedger = [
    {
      report_id: 1,
      code: 'ERR01',
      name: 'Позиция с отрицательным остатком',
      unit: 'амп',
      category: 'Антибиотики',
      opening_qty: 10,
      receipt_qty: 0,
      expense_qty: 15,
      closing_qty: -5,
      expense_sum: 15000,
      closing_sum: -5000,
    },
    {
      report_id: 3,
      code: 'ERR01',
      name: 'Позиция с отрицательным остатком',
      unit: 'амп',
      category: 'Антибиотики',
      opening_qty: 10,
      receipt_qty: 0,
      expense_qty: 12,
      closing_qty: -2,
      expense_sum: 12000,
      closing_sum: -2000,
    },
  ];
  const shortMeta = computeOgfAnalysisMetaFromReports(shortReports);
  assert.equal(shortMeta.complete_weeks, 1);
  assert.equal(shortMeta.crossed_reports_count, 1);
  assert.equal(shortMeta.covered_days, 15);

  const shortAnomalies = computeOgfAnomaliesFromData({
    reports: shortReports,
    ledger: shortLedger,
  });
  assert.deepEqual(
    shortAnomalies.map((a) => a.anomaly_type),
    ['errors'],
  );
  assert.equal(shortAnomalies[0].error_reason, 'Отрицательный остаток');

  const shortViewUser = formatOgfAnomaliesView({
    meta: shortMeta,
    anomalies: shortAnomalies,
    canSeeMoney: false,
  });
  assert.match(shortViewUser.text, /минимум 4 полные недели, загружено 1/);
  assert.match(shortViewUser.text, /минимум 30 дней с отчётами, загружено 15/);
  assert.match(shortViewUser.text, /Отчётов на стыке недель.*: 1/);
  assert.equal(shortViewUser.text.includes('Скачок в деньгах'), false);

  // 4. Полная история (>= 4 полные недели + 1 отчёт на стыке недель + >= 30 дней) и все 5 типов аномалий
  // Недели:
  // W1: 2026-11-02..2026-11-08 (7 однодневных отчётов)
  // W2: 2026-11-09..2026-11-15 (1 недельный отчёт)
  // W3: 2026-11-16..2026-11-22 (1 недельный отчёт)
  // W4: 2026-11-23..2026-11-29 (1 недельный отчёт — последняя полная неделя)
  // Плюс пересекающий границу недели отчёт 2026-11-29..2026-12-01 (исключён из недельного расчёта!)
  // И добор >= 30 дней через более ранний период 2026-10-25..2026-10-31 (пересекающий границу 25.10->26.10, только для стажа)
  const fullReports = [
    { id: 100, date_from: '2026-10-25', date_to: '2026-10-31' }, // пересекает границу недели (вс->пн), +7 дней покрытия
    // W1 однодневные 02.11..08.11
    { id: 101, date_from: '2026-11-02', date_to: '2026-11-02' },
    { id: 102, date_from: '2026-11-03', date_to: '2026-11-03' },
    { id: 103, date_from: '2026-11-04', date_to: '2026-11-04' },
    { id: 104, date_from: '2026-11-05', date_to: '2026-11-05' },
    { id: 105, date_from: '2026-11-06', date_to: '2026-11-06' },
    { id: 106, date_from: '2026-11-07', date_to: '2026-11-07' },
    { id: 107, date_from: '2026-11-08', date_to: '2026-11-08' },
    // W2..W4 недельные отчёты
    { id: 108, date_from: '2026-11-09', date_to: '2026-11-15' },
    { id: 109, date_from: '2026-11-16', date_to: '2026-11-22' },
    { id: 110, date_from: '2026-11-23', date_to: '2026-11-29' },
    // Стыковой отчёт: НЕ должен попасть ни в ogf_weeks, ни в W4 аномалий
    { id: 111, date_from: '2026-11-29', date_to: '2026-12-01' },
  ];

  const fullLedger: import('./ogfAnomalies').OgfRawLedgerInput[] = [];
  const addLedger = (
    reportId: number,
    code: string,
    name: string,
    category: string,
    open: number,
    rec: number,
    exp: number,
    close: number,
    price = 1000,
  ) => {
    fullLedger.push({
      report_id: reportId,
      code,
      name,
      unit: 'фл',
      category,
      opening_qty: open,
      receipt_qty: rec,
      expense_qty: exp,
      closing_qty: close,
      expense_sum: exp * price,
      closing_sum: close * price,
    });
  };

  // Загружаем данные по W1 (7 однодневных суммируются) и W2, W3, W4
  for (let d = 101; d <= 107; d += 1) {
    // Реальный рост (GRW01): 2/день в W1 = 14 в неделю (>= base_floor 2, сумма 28000 >= 2000)
    addLedger(d, 'GRW01', 'Меропенем 1 г', 'Лекарства', 200, 0, 2, 198, 2000);
    // Остановка (STP01): 2/день в W1 = 14 в неделю
    addLedger(d, 'STP01', 'Амикацин 500 мг', 'Лекарства', 200, 0, 2, 198, 500);
    // Залежи (STL01): 0 расхода везде при остатке 50 на сумму 50 000
    addLedger(d, 'STL01', 'Лежалый препарат', 'Прочее', 50, 0, 0, 50, 1000);
  }
  // Низкая база (NEW01): в W1 суммарно 1 фл (1000 тг < 2000 и < 2 ед.) -> при скачке до 12 фл в W4 это «Начали часто расходовать»
  addLedger(101, 'NEW01', 'Редкий раствор', 'Лекарства', 50, 0, 1, 49, 1000);
  // W2 и W3 (недельные)
  for (const rId of [108, 109]) {
    addLedger(rId, 'GRW01', 'Меропенем 1 г', 'Лекарства', 150, 0, 14, 136, 2000);
    addLedger(rId, 'NEW01', 'Редкий раствор', 'Лекарства', 49, 0, 1, 48, 1000);
    addLedger(rId, 'STP01', 'Амикацин 500 мг', 'Лекарства', 150, 0, 14, 136, 500);
    addLedger(rId, 'STL01', 'Лежалый препарат', 'Прочее', 50, 0, 0, 50, 1000);
  }
  // W4 (последняя полная неделя): GRW01 вырос с 14 до 42 (×3), NEW01 вырос с 1 до 12 (низкая база), STP01 упал до 0 при остатке 100, STL01 без движения
  addLedger(110, 'GRW01', 'Меропенем 1 г', 'Лекарства', 136, 0, 42, 94, 2000);
  addLedger(110, 'NEW01', 'Редкий раствор', 'Лекарства', 47, 0, 12, 35, 1000);
  addLedger(110, 'STP01', 'Амикацин 500 мг', 'Лекарства', 100, 0, 0, 100, 500);
  addLedger(110, 'STL01', 'Лежалый препарат', 'Прочее', 50, 0, 0, 50, 1000);
  // Стыковой отчёт (id=111): если бы попал в W4, испортил бы расчёт остановки (exp=100 для STP01) и дал бы ошибку баланса в последнем отчёте для ERR02
  addLedger(111, 'GRW01', 'Меропенем 1 г', 'Лекарства', 94, 0, 0, 94, 2000);
  addLedger(111, 'NEW01', 'Редкий раствор', 'Лекарства', 35, 0, 0, 35, 1000);
  addLedger(111, 'STP01', 'Амикацин 500 мг', 'Лекарства', 100, 0, 0, 100, 500);
  addLedger(111, 'STL01', 'Лежалый препарат', 'Прочее', 50, 0, 0, 50, 1000);
  addLedger(111, 'ERR02', 'Ошибка расхода', 'Лекарства', 5, 0, 12, 0, 1000); // расход 12 > 5 + 0

  const fullMeta = computeOgfAnalysisMetaFromReports(fullReports);
  assert.equal(fullMeta.complete_weeks, 4);
  assert.equal(fullMeta.crossed_reports_count, 2);
  assert.ok(fullMeta.covered_days >= 30);
  assert.equal(fullMeta.last_complete_week_start, '2026-11-23');
  assert.equal(fullMeta.last_complete_week_end, '2026-11-29');

  const weeks = computeOgfWeeksFromReports(fullReports, fullLedger, 8);
  const w1Grw = weeks.find((w) => w.week_start === '2026-11-02' && w.code === 'GRW01');
  const w4Grw = weeks.find((w) => w.week_start === '2026-11-23' && w.code === 'GRW01');
  assert.equal(w1Grw?.expense_qty, 14);
  assert.equal(w1Grw?.is_complete, true);
  assert.equal(w4Grw?.expense_qty, 42); // стыковой отчёт 111 исключён

  const anomalies = computeOgfAnomaliesFromData({
    reports: fullReports,
    ledger: fullLedger,
  });
  const types = new Set(anomalies.map((a) => a.anomaly_type));
  assert.ok(types.has('real_growth'));
  assert.ok(types.has('new_or_revived'));
  assert.ok(types.has('stop'));
  assert.ok(types.has('stale'));
  assert.ok(types.has('errors'));
  assert.ok(types.has('money_jump'));

  const grw = anomalies.find((a) => a.anomaly_type === 'real_growth' && a.code === 'GRW01')!;
  assert.equal(grw.baseline_qty, 14);
  assert.equal(grw.current_qty, 42);
  assert.equal(grw.ratio, 3);

  const newRev = anomalies.find((a) => a.anomaly_type === 'new_or_revived' && a.code === 'NEW01')!;
  assert.equal(newRev.baseline_qty, 1);
  assert.equal(newRev.current_qty, 12);

  const jumpAll = anomalies.find((a) => a.anomaly_type === 'money_jump' && a.code === '__ALL__')!;
  assert.ok((jumpAll.ratio ?? 0) > 2);

  // Для пользователя без ogf_money скрываются money_jump, знак ₸ и «в учётных ценах»,
  // но в остальном формат — понятные человеческие фразы
  const viewNoMoney = formatOgfAnomaliesView({
    meta: fullMeta,
    anomalies,
    canSeeMoney: false,
  });
  assert.equal(viewNoMoney.text.includes('Скачок в деньгах'), false);
  assert.equal(viewNoMoney.text.includes('в учётных ценах'), false);
  assert.equal(viewNoMoney.text.includes('₸'), false);
  assert.equal(viewNoMoney.text.includes('50\u00A0000'), false);
  assert.match(viewNoMoney.text, /Рост: <b>1<\/b> · Начали расходовать: <b>1<\/b>/);
  assert.match(viewNoMoney.text, /Расход вырос\./);
  assert.match(viewNoMoney.text, /Начали часто расходовать\./);
  assert.match(viewNoMoney.text, /обычно ~14 фл\/нед, на прошлой неделе 0\./);
  assert.match(viewNoMoney.text, /остаток <b>50 фл<\/b>, не расходуется/);

  const viewWithMoney = formatOgfAnomaliesView({
    meta: fullMeta,
    anomalies,
    canSeeMoney: true,
  });
  assert.match(viewWithMoney.text, /Скачок в деньгах: <b>/);
  assert.match(viewWithMoney.text, /₸/);
  assert.match(viewWithMoney.text, /в учётных ценах/);
  assert.match(viewWithMoney.text, /остаток на <b>50\u00A0000 ₸<\/b>, не расходуется/);

  // 8-недельный график для позиции
  const bars = buildOgf8WeekBars({
    weeklyRows: weeks.filter((w) => w.code === 'GRW01'),
    weekCoverages: fullMeta.week_coverages,
    endDateIso: '2026-11-30',
    unit: 'фл',
  });
  assert.equal(bars.hasAnyData, true);
  assert.equal(bars.lines.length, 8);
  assert.ok(bars.lines.some((l) => l.includes('████████ <b>42 фл</b>')));
  assert.ok(bars.lines.some((l) => l.includes('нет отчётов')));
});

test('OGF rebuilt menu, /ogf_money_grant/revoke, /ogf_params/set, Anomalies pagination, Position 8-week chart & safe errors', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const config = makeTestConfig({ adminIds: [1001] });
  const store = new InMemoryAccessStore();
  await store.upsertUserStatus({
    telegramId: 5001,
    status: 'approved',
    decidedBy: 1001,
    decidedAt: '2026-12-01T00:00:00.000Z',
  });
  await store.setUserOgfAccess({ telegramId: 5001, ogfAccess: true });

  const metaValues = new Map<string, string>();
  let simulateSqlError = false;

  const sampleMeta: import('./ogfAnomalies').OgfAnalysisMeta = {
    complete_weeks: 5,
    covered_days: 35,
    crossed_reports_count: 1,
    last_complete_week_start: '2026-11-23',
    last_complete_week_end: '2026-11-29',
    max_date_to: '2026-12-03',
    week_coverages: [
      { week_start: '2026-11-23', covered_days: 7, is_complete: true },
      { week_start: '2026-11-16', covered_days: 7, is_complete: true },
    ],
  };

  // Генерируем 22 аномалии real_growth чтобы проверить ограничение обзора до 3 строк, кнопку «Показать 22: Рост» (отдельным сообщением) и пагинацию по 20 позиций
  const sampleAnomalies: import('./ogfAnomalies').OgfAnomalyRow[] = [
    ...Array.from({ length: 22 }, (_, i) => ({
      anomaly_type: 'real_growth' as const,
      code: i === 0 ? 'ITEM1' : `GR_${i}`,
      name: i === 0 ? 'Меропенем 1 г' : `Препарат роста ${i + 1}`,
      unit: 'фл',
      category: 'Лекарства',
      week_start: '2026-11-23',
      week_end: '2026-11-29',
      current_qty: 60 - i,
      baseline_qty: 10,
      ratio: (60 - i) / 10,
      diff_qty: 50 - i,
      current_sum: (60 - i) * 1000,
      baseline_sum: 10_000,
      diff_sum: (50 - i) * 1000,
      closing_qty: 50,
      closing_sum: 50_000,
      days_without_expense: null,
      error_reason: null,
      report_date: null,
    })),
    {
      anomaly_type: 'money_jump',
      code: '__ALL__',
      name: 'Все позиции',
      unit: '',
      category: null,
      week_start: '2026-11-23',
      week_end: '2026-11-29',
      current_qty: 0,
      baseline_qty: 0,
      ratio: 1.8,
      diff_qty: 0,
      current_sum: 540_000,
      baseline_sum: 300_000,
      diff_sum: 240_000,
      closing_qty: 0,
      closing_sum: 0,
      days_without_expense: null,
      error_reason: null,
      report_date: null,
    },
  ];

  const bot = createBot(
    config,
    { store },
    {
      search: {
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardRows() {
          return [];
        },
        async getUserState() {
          return null;
        },
        async saveUserState() {},
        async getLastSync() {
          return null;
        },
        async getDigestDays() {
          return 90;
        },
      },
      ogf: {
        async saveReport() {
          throw new Error('not used');
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async setSearchMode() {},
        async saveOgfUserState() {},
        async getLowDays() {
          return 7;
        },
        async setLowDays() {},
        async getConsumption() {
          return [];
        },
        async listCategories() {
          return [];
        },
        async getDaily() {
          return [
            {
              report_id: 1,
              date_from: '2026-12-03',
              date_to: '2026-12-03',
              period_days: 1,
              is_single_day: true,
              expense_qty: 12,
              expense_sum: 24_000,
              receipt_qty: 0,
              receipt_sum: 0,
              closing_qty: 50,
              closing_sum: 100_000,
              avg_daily: 12,
              summary_line: null,
            },
          ];
        },
        async searchAllItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getStatsItemMeta() {
          return {
            code: 'ITEM1',
            name: 'Меропенем 1 г',
            unit: 'фл',
            category: 'Лекарства',
            mnn: 'Меропенем',
            closing_qty: 50,
            latest_date_to: '2026-12-03',
          };
        },
        async saveOgfStatsUserState() {},
        async getWeeks() {
          return [
            {
              week_start: '2026-11-23',
              code: 'ITEM1',
              name: 'Меропенем 1 г',
              unit: 'фл',
              category: 'Лекарства',
              expense_qty: 40,
              expense_sum: 40_000,
              covered_days: 7,
              is_complete: true,
            },
            {
              week_start: '2026-11-16',
              code: 'ITEM1',
              name: 'Меропенем 1 г',
              unit: 'фл',
              category: 'Лекарства',
              expense_qty: 10,
              expense_sum: 10_000,
              covered_days: 7,
              is_complete: true,
            },
          ];
        },
        async getAnalysisMeta() {
          if (simulateSqlError) {
            throw new Error(`Ошибка PostgreSQL: https://secret.supabase.co/${config.supabaseServiceRoleKey}`);
          }
          return sampleMeta;
        },
        async getAnomalies() {
          return sampleAnomalies;
        },
        async getOgfParams() {
          return {
            ogf_growth_ratio: Number(metaValues.get('ogf_growth_ratio') ?? 1.5),
            ogf_growth_base_floor: Number(metaValues.get('ogf_growth_base_floor') ?? 2),
            ogf_growth_base_floor_sum: Number(metaValues.get('ogf_growth_base_floor_sum') ?? 2000),
            ogf_min_units: Number(metaValues.get('ogf_min_units') ?? 5),
            ogf_min_sum: Number(metaValues.get('ogf_min_sum') ?? 5000),
            ogf_money_jump_ratio: Number(metaValues.get('ogf_money_jump_ratio') ?? 1.3),
            ogf_low_days: Number(metaValues.get('ogf_low_days') ?? 7),
          };
        },
        async setOgfParam(key, val) {
          metaValues.set(key, String(val));
        },
      },
    },
  );
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // 1. /ogf_params и /ogf_set доступны только админам
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(980, 5001, '/ogf_params'));
  assert.match(String(calls.at(-1)?.payload.text), /только администраторам/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(981, 1001, '/ogf_set ogf_growth_ratio 1.8'));
  assert.equal(metaValues.get('ogf_growth_ratio'), '1.8');
  assert.match(String(calls.at(-1)?.payload.text), /1\.8/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(982, 1001, '/ogf_params'));
  assert.match(String(calls.at(-1)?.payload.text), /ogf_growth_ratio<\/code> = <b>1\.8<\/b>/);

  // 2. Пользователь 5001 (ogf_access=true, ogf_money=false) видит сводку + до 3 позиций без ₸ и без money_jump
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(983, 5001, 'ogf:menu:anomalies'));
  const anonNoMoneyPayload = calls.find((c) => c.method === 'editMessageText')?.payload;
  const anonNoMoney = String(anonNoMoneyPayload?.text);
  assert.match(anonNoMoney, /Данные: <b>5<\/b> полных недель, <b>35<\/b> дней с отчётами/);
  assert.match(anonNoMoney, /Рост: <b>22<\/b> · Начали расходовать: <b>0<\/b>/);
  assert.match(anonNoMoney, /1\. Меропенем 1 г/);
  assert.match(anonNoMoney, /3\. Препарат роста 3/);
  assert.equal(anonNoMoney.includes('4. Препарат роста 4'), false);
  assert.equal(anonNoMoney.includes('Скачок в деньгах'), false);
  assert.equal(anonNoMoney.includes('в учётных ценах'), false);
  assert.equal(anonNoMoney.includes('₸'), false);
  const overviewBtns = (
    anonNoMoneyPayload?.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }
  ).inline_keyboard.flat().map((b) => b.text);
  assert.ok(overviewBtns.includes('Показать 22: Рост'));

  // Нажатие «Показать 22: Рост» (ogfa:sec:real_growth:1) из обзора отправляет отдельное сообщение (sendMessage) с первыми 20 позициями
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(9830, 5001, 'ogfa:sec:real_growth:1'));
  const growthP1Payload = calls.find((c) => c.method === 'sendMessage')?.payload;
  assert.ok(growthP1Payload);
  assert.equal(calls.some((c) => c.method === 'editMessageText'), false);
  const growthP1 = String(growthP1Payload.text);
  assert.match(growthP1, /1\. Меропенем 1 г/);
  assert.match(growthP1, /20\. Препарат роста 20/);
  assert.equal(growthP1.includes('21. Препарат роста 21'), false);

  // Пагинация 2-й страницы внутри раздела (ogfa:sec:real_growth:2) -> позиции 21..22
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(984, 5001, 'ogfa:sec:real_growth:2'));
  const growthP2Payload = calls.find((c) => c.method === 'editMessageText')?.payload;
  const growthP2 = String(growthP2Payload?.text);
  assert.match(growthP2, /21\. Препарат роста 21/);
  assert.match(growthP2, /22\. Препарат роста 22/);
  const growthP2Btns = (
    growthP2Payload?.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }
  ).inline_keyboard.flat().map((b) => b.text);
  assert.ok(growthP2Btns.includes('Стр. 2/2'));

  // Попытка открыть денежный раздел напрямую без ogf_money блокируется
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(985, 5001, 'ogfa:sec:money_jump:1'));
  assert.match(String(calls.at(-1)?.payload.text), /нет доступа к денежным показателям/i);

  // Excel по позиции для 5001 без ogf_money — только 6 колонок (без сумм)
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(986, 5001, 'ogfsx:ITEM1'));
  const docNoMoney = calls.find((c) => c.method === 'sendDocument')?.payload.document as {
    fileData: Uint8Array;
  };
  const wbNoMoney = new ExcelJS.Workbook();
  await wbNoMoney.xlsx.load(Buffer.from(docNoMoney.fileData).buffer as unknown as ArrayBuffer);
  assert.equal(wbNoMoney.getWorksheet('Расход по дням')!.columnCount, 6);

  // 3. Админ выдаёт денежный доступ /ogf_money_grant 5001
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(987, 1001, '/ogf_money_grant 5001'));
  assert.equal((await store.getBotUser(5001))?.ogf_money, true);
  assert.match(String(calls.at(-1)?.payload.text), /Доступ к денежным суммам ОГФ выдан пользователю 5001/);

  // Теперь 5001 видит «Скачок в деньгах», суммы «в учётных ценах», 8-недельный график и аномалию в карточке «Позиция», и 9 колонок в Excel
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(988, 5001, 'ogf:menu:anomalies'));
  const anonWithMoney = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(anonWithMoney, /Скачок в деньгах/);
  assert.match(anonWithMoney, /в учётных ценах/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(989, 5001, 'ogfsi:ITEM1'));
  const posCard = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(posCard, /Расход за 8 недель:/);
  assert.match(posCard, /█/);
  assert.match(posCard, /🚨 <b>Аномалии по позиции:<\/b>/);
  assert.match(posCard, /в учётных ценах/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(990, 5001, 'ogfsx:ITEM1'));
  const docWithMoney = calls.find((c) => c.method === 'sendDocument')?.payload.document as {
    fileData: Uint8Array;
  };
  const wbWithMoney = new ExcelJS.Workbook();
  await wbWithMoney.xlsx.load(Buffer.from(docWithMoney.fileData).buffer as unknown as ArrayBuffer);
  assert.equal(wbWithMoney.getWorksheet('Расход по дням')!.columnCount, 9);

  // Отзыв денежного доступа /ogf_money_revoke 5001
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(991, 1001, '/ogf_money_revoke 5001'));
  assert.equal((await store.getBotUser(5001))?.ogf_money, false);

  // 4. Ошибки БД: пользователь видит нейтральное сообщение, админ — безопасную причину без утечки токенов/URL
  simulateSqlError = true;
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(992, 5001, 'ogf:menu:anomalies'));
  const userErrText = String(calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text);
  assert.equal(userErrText, 'Не удалось загрузить аномалии ОГФ. Попробуйте позже.');

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(993, 1001, 'ogf:menu:anomalies'));
  const adminErrText = String(calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text);
  assert.match(adminErrText, /Не удалось загрузить аномалии ОГФ/);
  assert.match(adminErrText, /Причина:/);
  assert.equal(adminErrText.includes(config.supabaseServiceRoleKey), false);
});

test('server.ts entrypoint exports requestListener and matches package.json/tsconfig.json', async () => {
  assert.equal(rootServerHandler, requestListener);
  assert.equal(
    isExecutedDirectly(new URL('../server.ts', import.meta.url).href),
    false,
  );
  assert.equal(
    isExecutedDirectly(
      new URL('../scripts/dev-server.ts', import.meta.url).href,
    ),
    false,
  );

  const pkg = JSON.parse(
    readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
  ) as { main?: string };
  assert.equal(pkg.main, 'server.ts');

  const tsconfig = JSON.parse(
    readFileSync(resolve(process.cwd(), 'tsconfig.json'), 'utf8'),
  ) as { include?: string[] };
  assert.ok(tsconfig.include?.includes('server.ts'));

  const state: {
    statusCode: number;
    headers: Record<string, string>;
    body: unknown;
    writableEnded: boolean;
  } = {
    statusCode: 200,
    headers: {},
    body: undefined,
    writableEnded: false,
  };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(code: number) {
      state.statusCode = code;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = value;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') {
        state.body = JSON.parse(chunk);
      }
      state.writableEnded = true;
    },
  } as unknown as Parameters<typeof rootServerHandler>[1];

  await rootServerHandler(
    { url: '/health', method: 'GET', headers: { host: 'localhost' } } as never,
    res,
  );
  assert.equal(state.statusCode, 200);
  assert.equal((state.body as { ok: boolean }).ok, true);
});

test('OGF Dynamics: 8 complete weeks, category filters, % change, <pre> bars and <3 complete weeks note', async () => {
  const {
    computeOgfDynamics,
    formatOgfDynamicsView,
    matchesOgfDynamicsCategory,
    normalizeCategory,
  } = await import('./ogfFinance');
  const { addDaysIso } = await import('./digest');

  assert.equal(normalizeCategory('1311_Лексредства ГЗ (239/052/102)'), 'Лекарства');
  assert.equal(normalizeCategory('Лекарственные препараты'), 'Лекарства');
  assert.equal(normalizeCategory('Перчатки медицинские (ИМН)'), 'ИМН');
  assert.equal(normalizeCategory('Изделия мед. назначения'), 'ИМН');
  assert.equal(normalizeCategory('Дезинфицирующие р-ры'), 'Дезсредства');
  assert.equal(normalizeCategory('Расходные материалы'), 'Прочее');
  assert.equal(normalizeCategory(null), 'Прочее');

  assert.equal(matchesOgfDynamicsCategory('Лекарства', 'drugs'), true);
  assert.equal(matchesOgfDynamicsCategory('Лексредства ГЗ', 'drugs'), true);
  assert.equal(matchesOgfDynamicsCategory('ИМН', 'imn'), true);
  assert.equal(matchesOgfDynamicsCategory('Изделия медназначения', 'imn'), true);
  assert.equal(matchesOgfDynamicsCategory('Дезсредства', 'dis'), true);
  assert.equal(matchesOgfDynamicsCategory('Дезинфицирующие р-ры', 'dis'), true);
  assert.equal(matchesOgfDynamicsCategory('Лекарства', 'imn'), false);
  assert.equal(matchesOgfDynamicsCategory(null, 'all'), true);

  // 10 полных недель (берем последние 8, а 9-я даёт базу для %) + 1 неполная неделя (исключается)
  const baseStart = '2026-09-28';
  const weeks: import('./ogfAnomalies').OgfWeekEntry[] = [];
  for (let w = 0; w < 10; w += 1) {
    const ws = addDaysIso(baseStart, w * 7);
    weeks.push(
      {
        week_start: ws,
        covered_days: 7,
        is_complete: true,
        code: 'D1',
        name: 'Цефтриаксон',
        unit: 'фл',
        category: 'Лекарства',
        expense_qty: 100,
        expense_sum: (w + 1) * 10_000,
      },
      {
        week_start: ws,
        covered_days: 7,
        is_complete: true,
        code: 'I1',
        name: 'Шприц 5 мл',
        unit: 'шт',
        category: 'ИМН',
        expense_qty: 200,
        expense_sum: 5_000,
      },
      {
        week_start: ws,
        covered_days: 7,
        is_complete: true,
        code: 'S1',
        name: 'Аламинол',
        unit: 'л',
        category: 'Дезсредства',
        expense_qty: 5,
        expense_sum: 2_000,
      },
    );
  }
  const incompleteWs = addDaysIso(baseStart, 10 * 7);
  weeks.push({
    week_start: incompleteWs,
    covered_days: 3,
    is_complete: false,
    code: 'D1',
    name: 'Цефтриаксон',
    unit: 'фл',
    category: 'Лекарства',
    expense_qty: 999,
    expense_sum: 999_000,
  });

  const allRes = computeOgfDynamics({ weeks, filter: 'all' });
  assert.equal(allRes.totalCompleteWeeks, 10);
  assert.equal(allRes.hasEnoughWeeks, true);
  assert.equal(allRes.weeks.length, 8);
  // Самая первая показанная неделя (индекс 2 из 0..9: 30000+5000+2000=37000) к 9-й с конца (20000+5000+2000=27000) -> +37%
  assert.equal(allRes.weeks[0].expenseSum, 37_000);
  assert.equal(allRes.weeks[0].changePct, 37);
  assert.equal(allRes.weeks[7].expenseSum, 107_000);
  assert.equal(allRes.maxWeek?.expenseSum, 107_000);
  assert.equal(allRes.minWeek?.expenseSum, 37_000);

  const drugsRes = computeOgfDynamics({ weeks, filter: 'drugs' });
  assert.equal(drugsRes.weeks[0].expenseSum, 30_000);
  assert.equal(drugsRes.weeks[7].expenseSum, 100_000);

  const disRes = computeOgfDynamics({ weeks, filter: 'dis' });
  assert.equal(disRes.averageSum, 2_000);
  assert.equal(disRes.weeks[0].changePct, 0);

  const view = formatOgfDynamicsView(drugsRes);
  assert.match(view.text, /<pre>[\s\S]*█[\s\S]*<\/pre>/);
  assert.match(view.text, /в учётных ценах/);
  assert.match(view.text, /Среднее за 8 нед\./);
  assert.match(view.text, /Самая дорогая:/);
  assert.match(view.text, /Самая дешёвая:/);
  const dynBtns = view.replyMarkup.inline_keyboard
    .flat()
    .map((b) => ('text' in b ? b.text : ''));
  assert.ok(dynBtns.includes('✓ Лекарства'));

  const fewRes = computeOgfDynamics({
    weeks: weeks.slice(0, 6),
    filter: 'all',
  });
  assert.equal(fewRes.totalCompleteWeeks, 2);
  assert.equal(fewRes.hasEnoughWeeks, false);
  const fewView = formatOgfDynamicsView(fewRes);
  assert.match(fewView.text, /Загружено полных недель \(пн–вс\): <b>2<\/b>/);
  assert.match(fewView.text, /минимум <b>3 полные недели<\/b>/);
});

test('OGF Money & ABC and custom period parser: MNN grouping, category filter, ABC 80/95, decline/stopped & one-off rules', async () => {
  const {
    computeOgfPeriodAnalytics,
    formatOgfKeyDisplayLabel,
    formatOgfMoneyMainView,
    formatOgfMoneyReportView,
    normalizeOgfComparisonKey,
    parseCustomPeriodRu,
    resolvePresetPeriodRange,
  } = await import('./ogfFinance');

  assert.deepEqual(parseCustomPeriodRu('01.11.2026 - 30.11.2026'), {
    ok: true,
    dateFrom: '2026-11-01',
    dateTo: '2026-11-30',
  });
  assert.deepEqual(parseCustomPeriodRu('с 1.12.2026г. по 7.12.2026 г.'), {
    ok: true,
    dateFrom: '2026-12-01',
    dateTo: '2026-12-07',
  });
  assert.equal(parseCustomPeriodRu('31.02.2026 - 05.03.2026').ok, false);
  assert.equal(parseCustomPeriodRu('15.12.2026 - 01.12.2026').ok, false);
  assert.equal(parseCustomPeriodRu('01.01.2025 - 31.12.2026').ok, false);

  assert.deepEqual(normalizeOgfComparisonKey('  Альбумин\u00A0  раствор  ', 'A1'), {
    mapKey: 'mnn:альбумин раствор',
    key: 'альбумин раствор',
    isMnnKey: true,
  });
  assert.deepEqual(normalizeOgfComparisonKey('   ', '  C99 '), {
    mapKey: 'code:C99',
    key: 'C99',
    isMnnKey: false,
  });

  const reports = [
    // Пред. период: 2026-11-23..2026-11-29 (отчёт 1)
    { id: 1, date_from: '2026-11-23', date_to: '2026-11-29', warehouse: 'ОГФ', uploaded_at: '2026-11-30T08:00:00Z', items_count: 3 },
    // Выбранный период: 2026-11-30..2026-12-06 (однодневные 30.11 и 01.12–02.12 — покрытие 3 из 7 дн.)
    { id: 2, date_from: '2026-11-30', date_to: '2026-11-30', warehouse: 'ОГФ', uploaded_at: '2026-11-30T18:00:00Z', items_count: 3 },
    { id: 3, date_from: '2026-12-01', date_to: '2026-12-02', warehouse: 'ОГФ', uploaded_at: '2026-12-02T18:00:00Z', items_count: 3 },
    // Отчёт пересекает границу выбранного периода -> должен быть исключён
    { id: 4, date_from: '2026-12-05', date_to: '2026-12-08', warehouse: 'ОГФ', uploaded_at: '2026-12-08T18:00:00Z', items_count: 1 },
  ];

  const ledger: import('./ogfFinance').OgfFinanceLedgerInput[] = [
    // Пред. период
    { report_id: 1, code: 'A1', name: 'Альбумин 20%', unit: 'фл', category: 'Лекарства', mnn: 'Альбумин', expense_qty: 10, expense_sum: 200_000 },
    { report_id: 1, code: 'B1', name: 'Системы ПР', unit: 'шт', category: 'ИМН', mnn: null, expense_qty: 100, expense_sum: 200_000 },
    { report_id: 1, code: 'C1', name: 'Хлоргексидин', unit: 'фл', category: 'Дезсредства', mnn: 'Хлоргексидин', expense_qty: 50, expense_sum: 100_000 },
    // Текущий период (A1=700_000 -> 73.7% = A; B1=200_000 -> 94.7% = B; C1=50_000 -> 100% = C)
    { report_id: 2, code: 'A1', name: 'Альбумин 20%', unit: 'фл', category: 'Лекарства', mnn: 'Альбумин', expense_qty: 20, expense_sum: 400_000 },
    { report_id: 3, code: 'A1', name: 'Альбумин 20%', unit: 'фл', category: 'Лекарства', mnn: 'Альбумин', expense_qty: 15, expense_sum: 300_000 },
    { report_id: 2, code: 'B1', name: 'Системы ПР', unit: 'шт', category: 'ИМН', mnn: null, expense_qty: 100, expense_sum: 200_000 },
    { report_id: 3, code: 'C1', name: 'Хлоргексидин', unit: 'фл', category: 'Дезсредства', mnn: 'Хлоргексидин', expense_qty: 25, expense_sum: 50_000 },
    // Пересекающий отчёт — игнорируется
    { report_id: 4, code: 'A1', name: 'Альбумин 20%', unit: 'фл', category: 'Лекарства', mnn: 'Альбумин', expense_qty: 99, expense_sum: 9_999_999 },
  ];

  const presetRange = resolvePresetPeriodRange({ preset: '1w', reports });
  assert.deepEqual(presetRange, { dateFrom: '2026-11-23', dateTo: '2026-11-29' });

  const analytics = computeOgfPeriodAnalytics({
    dateFrom: '2026-11-30',
    dateTo: '2026-12-06',
    reports,
    ledger,
  });

  assert.equal(analytics.periodDays, 7);
  assert.equal(analytics.coveredDays, 3);
  assert.equal(analytics.isIncomplete, true);
  assert.equal(analytics.crossedCurReportsCount, 1);
  assert.equal(analytics.totalExpenseSum, 950_000);
  assert.equal(analytics.prevTotalExpenseSum, 500_000);
  assert.equal(analytics.totalChangePct, 90);
  assert.equal(analytics.items.find((i) => i.code === 'A1')?.abcClass, 'A');
  assert.equal(analytics.items.find((i) => i.code === 'B1')?.abcClass, 'B');
  assert.equal(analytics.items.find((i) => i.code === 'C1')?.abcClass, 'C');
  assert.equal(analytics.topGrowth[0]?.key, 'альбумин');
  assert.deepEqual(analytics.topGrowth[0]?.codes, ['A1']);
  assert.equal(analytics.topGrowth[0]?.diffSum, 500_000);
  assert.equal(analytics.topDecline[0]?.key, 'хлоргексидин');
  assert.deepEqual(analytics.topDecline[0]?.codes, ['C1']);
  assert.equal(analytics.topDecline[0]?.diffSum, -50_000);
  assert.equal(analytics.stoppedCount, 0);
  // На листе «По дням» только однодневный 2026-11-30, а двухдневный 01.12–02.12 не попадает туда
  assert.deepEqual(analytics.singleDayDates, ['2026-11-30']);

  const mainView = formatOgfMoneyMainView(analytics, 2, { activePreset: '1w' });
  assert.ok(mainView.text.split('\n').length <= 12);
  assert.match(mainView.text, /Расход за период:.*в учётных ценах/);
  assert.match(mainView.text, /Основная нагрузка:.*группа A/);
  assert.match(mainView.text, /Растёт:/);
  assert.match(mainView.text, /Падает:/);
  assert.match(mainView.text, /Расход прекратился: <b>0<\/b> позиций/);
  assert.match(mainView.text, /Аномалий: <b>2<\/b>/);

  const moneyView = formatOgfMoneyReportView(analytics, { activePreset: '1w' });
  assert.match(moneyView.text, /Данные за 3 дн\. из 7/);
  assert.match(moneyView.text, /в учётных ценах/);
  assert.match(moneyView.text, /Группа <b>A<\/b>/);
  assert.match(moneyView.text, /Топ-1 группы A/);
  assert.match(moneyView.text, /Топ роста в деньгах/);
  assert.match(moneyView.text, /Топ снижения в деньгах/);
  assert.ok(moneyView.text.length <= 4096);

  const truncated = formatOgfKeyDisplayLabel(
    {
      baseName: 'Очень длинное наименование лекарственного препарата 500 мг раствор для инфузий',
      displayName: 'Очень длинное наименование лекарственного препарата 500 мг раствор для инфузий (3 форм)',
      formsCount: 3,
    },
    40,
  );
  assert.ok(truncated.length <= 40);
  assert.match(truncated, /\(3 форм\)$/);
});

test('OGF MNN grouping, ogf_items category fallback, category split, decline >=20% & ogf_min_sum, stopped & one-off rules', async () => {
  const {
    computeOgfPeriodAnalytics,
    formatOgfMoneyMainView,
    formatOgfMoneyReportView,
  } = await import('./ogfFinance');

  const reports = [
    // Прошлый период: 2 недели (пн 09.11–вс 15.11 и пн 16.11–вс 22.11)
    { id: 1, date_from: '2026-11-09', date_to: '2026-11-15', warehouse: 'ОГФ', uploaded_at: '2026-11-16T08:00:00Z', items_count: 6 },
    { id: 2, date_from: '2026-11-16', date_to: '2026-11-22', warehouse: 'ОГФ', uploaded_at: '2026-11-23T08:00:00Z', items_count: 6 },
    // Текущий период: 2 недели (23.11–29.11 и 30.11–06.12)
    { id: 3, date_from: '2026-11-23', date_to: '2026-11-29', warehouse: 'ОГФ', uploaded_at: '2026-11-30T08:00:00Z', items_count: 6 },
    { id: 4, date_from: '2026-11-30', date_to: '2026-12-06', warehouse: 'ОГФ', uploaded_at: '2026-12-07T08:00:00Z', items_count: 6 },
  ];

  // Каталог ogf_items подстраховывает пустые category и mnn
  const itemsCatalog: import('./ogfFinance').OgfCatalogItemMeta[] = [
    { code: 'CEF1', category: 'Лекарства', mnn: '  Цефтриаксон  ' },
    { code: 'CEF2', category: 'Лекарства', mnn: 'цефтриаксон' },
    { code: 'PAR1', category: 'Лекарства', mnn: 'Парацетамол' },
    { code: 'VAN1', category: 'Лекарства', mnn: 'Ванкомицин' },
    { code: 'SMALL', category: 'Лекарства', mnn: 'Аскорбинка' },
    { code: 'STOP1', category: 'Лекарства', mnn: 'Меропенем' },
    { code: 'IMN1', category: 'ИМН', mnn: null },
  ];

  const ledger: import('./ogfFinance').OgfFinanceLedgerInput[] = [
    // Прошлый период, неделя 1
    { report_id: 1, code: 'CEF1', name: 'Цефтриаксон 1г', unit: 'фл', category: null, mnn: null, expense_qty: 100, expense_sum: 100_000 },
    { report_id: 1, code: 'CEF2', name: 'Цефтриаксон 0,5г', unit: 'фл', category: '', mnn: null, expense_qty: 50, expense_sum: 50_000 },
    // Ванкомицин был ТОЛЬКО в 1-й неделе прошлого периода (из 2 недель) -> «разовый расход»
    { report_id: 1, code: 'VAN1', name: 'Ванкомицин 1г', unit: 'фл', category: 'Лекарства', mnn: 'Ванкомицин', expense_qty: 20, expense_sum: 40_000 },
    // Меропенем тоже только в 1-й неделе прошлого периода и полностью обнулился в текущем -> «Расход прекратился» + «разовый расход»
    { report_id: 1, code: 'STOP1', name: 'Меропенем 1г', unit: 'фл', category: 'Лекарства', mnn: 'Меропенем', expense_qty: 10, expense_sum: 60_000 },
    // Мелкое падение < 5000 (было 4000, стало 1000: -75%, но -3000 < ogf_min_sum=5000) -> НЕ попадает в Топ снижения
    { report_id: 1, code: 'SMALL', name: 'Аскорбинка 50мг', unit: 'уп', category: 'Лекарства', mnn: 'Аскорбинка', expense_qty: 10, expense_sum: 4_000 },
    // Парацетамол: был 100_000 (50k + 50k), стал 90_000 -> -10% (< 20%) -> НЕ попадает в Топ снижения
    { report_id: 1, code: 'PAR1', name: 'Парацетамол 500мг', unit: 'уп', category: 'Лекарства', mnn: 'Парацетамол', expense_qty: 100, expense_sum: 50_000 },
    { report_id: 1, code: 'IMN1', name: 'Шприц 5мл', unit: 'шт', category: null, mnn: null, expense_qty: 200, expense_sum: 20_000 },

    // Прошлый период, неделя 2
    { report_id: 2, code: 'CEF1', name: 'Цефтриаксон 1г', unit: 'фл', category: null, mnn: null, expense_qty: 100, expense_sum: 100_000 },
    { report_id: 2, code: 'PAR1', name: 'Парацетамол 500мг', unit: 'уп', category: 'Лекарства', mnn: 'Парацетамол', expense_qty: 100, expense_sum: 50_000 },
    { report_id: 2, code: 'IMN1', name: 'Шприц 5мл', unit: 'шт', category: null, mnn: null, expense_qty: 200, expense_sum: 20_000 },

    // Текущий период: Цефтриаксон вырос с 250k до 500k (2 формы: CEF1 и CEF2), Ванкомицин упал с 40k до 10k (-75%, -30k)
    { report_id: 3, code: 'CEF1', name: 'Цефтриаксон 1г', unit: 'фл', category: null, mnn: null, expense_qty: 200, expense_sum: 200_000 },
    { report_id: 3, code: 'CEF2', name: 'Цефтриаксон 0,5г', unit: 'фл', category: '', mnn: null, expense_qty: 100, expense_sum: 100_000 },
    { report_id: 3, code: 'PAR1', name: 'Парацетамол 500мг', unit: 'уп', category: 'Лекарства', mnn: 'Парацетамол', expense_qty: 90, expense_sum: 45_000 },
    { report_id: 3, code: 'VAN1', name: 'Ванкомицин 1г', unit: 'фл', category: 'Лекарства', mnn: 'Ванкомицин', expense_qty: 5, expense_sum: 10_000 },
    { report_id: 3, code: 'SMALL', name: 'Аскорбинка 50мг', unit: 'уп', category: 'Лекарства', mnn: 'Аскорбинка', expense_qty: 2, expense_sum: 1_000 },
    { report_id: 3, code: 'IMN1', name: 'Шприц 5мл', unit: 'шт', category: null, mnn: null, expense_qty: 300, expense_sum: 30_000 },

    { report_id: 4, code: 'CEF1', name: 'Цефтриаксон 1г', unit: 'фл', category: null, mnn: null, expense_qty: 200, expense_sum: 200_000 },
    { report_id: 4, code: 'PAR1', name: 'Парацетамол 500мг', unit: 'уп', category: 'Лекарства', mnn: 'Парацетамол', expense_qty: 90, expense_sum: 45_000 },
  ];

  // Отдельный анализ только по «Лекарства» (IMN1 исключён, категории подтянуты из ogf_items)
  const drugsAnalytics = computeOgfPeriodAnalytics({
    dateFrom: '2026-11-23',
    dateTo: '2026-12-06',
    reports,
    ledger,
    categoryFilter: 'drugs',
    itemsCatalog,
    ogfMinSum: 5000,
  });

  assert.equal(drugsAnalytics.totalExpenseSum, 601_000);
  assert.equal(drugsAnalytics.items.some((i) => i.code === 'IMN1'), false);

  const cefRow = drugsAnalytics.mnnRows.find((r) => r.key === 'цефтриаксон');
  assert.ok(cefRow);
  assert.equal(cefRow.formsCount, 2);
  assert.equal(cefRow.expenseSum, 500_000);
  assert.equal(cefRow.prevExpenseSum, 250_000);
  assert.equal(cefRow.baseName, 'Цефтриаксон 1г'); // чаще встречался (3 строки против 2 и выше сумма)
  assert.equal(cefRow.displayName, 'Цефтриаксон 1г (2 форм)');
  assert.equal(cefRow.abcClass, 'A');

  // Топ снижения: только VAN1 (PAR1 < 20%, SMALL < 5000, STOP1 === 0)
  assert.deepEqual(
    drugsAnalytics.topDecline.map((d) => d.key),
    ['ванкомицин'],
  );
  assert.equal(drugsAnalytics.topDecline[0]?.isOneOffPrevExpense, true);

  // Расход прекратился: STOP1 (Меропенем)
  assert.equal(drugsAnalytics.stoppedCount, 1);
  assert.deepEqual(
    drugsAnalytics.stoppedItems.map((s) => s.key),
    ['меропенем'],
  );
  assert.equal(drugsAnalytics.stoppedItems[0]?.isOneOffPrevExpense, true);

  const mainView = formatOgfMoneyMainView(drugsAnalytics, 3, { activePreset: '4w' });
  const mainLines = mainView.text.split('\n');
  assert.ok(mainLines.length <= 12);
  assert.match(mainView.text, /Цефтриаксон 1г \(2 форм\)/);
  assert.match(mainView.text, /Ванкомицин 1г.*разовый расход/);
  assert.match(mainView.text, /Расход прекратился: <b>1<\/b> позиций/);
  assert.match(mainView.text, /Аномалий: <b>3<\/b>/);

  const detailView = formatOgfMoneyReportView(drugsAnalytics, { activePreset: '4w' });
  assert.match(detailView.text, /Расход прекратился/);
  assert.match(detailView.text, /возможно, разовая закупка, см\. 8 недель/);
  assert.match(detailView.text, /разовый расход/);
  assert.match(detailView.text, /Меропенем 1г/);

  // Отдельный анализ только по «ИМН»
  const imnAnalytics = computeOgfPeriodAnalytics({
    dateFrom: '2026-11-23',
    dateTo: '2026-12-06',
    reports,
    ledger,
    categoryFilter: 'imn',
    itemsCatalog,
  });
  assert.equal(imnAnalytics.totalExpenseSum, 30_000);
  assert.equal(imnAnalytics.mnnRows.length, 1);
  assert.equal(imnAnalytics.mnnRows[0]?.key, 'IMN1');
});

test('OGF 7-sheet Excel export: По МНН sheet, frozen row 1, numeric formats, dataBars, single-day filter, no unit mixing', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const { computeOgfPeriodAnalytics } = await import('./ogfFinance');
  const { buildOgfAnalyticsExcelBuffer } = await import('./ogfExcel');

  const reports = [
    { id: 10, date_from: '2026-12-01', date_to: '2026-12-01', warehouse: 'Отделение ОГФ', uploaded_at: '2026-12-01T18:00:00Z', items_count: 3 },
    { id: 11, date_from: '2026-12-02', date_to: '2026-12-03', warehouse: 'Отделение ОГФ', uploaded_at: '2026-12-03T18:00:00Z', items_count: 3 },
  ];
  const ledger: import('./ogfFinance').OgfFinanceLedgerInput[] = [
    { report_id: 10, code: 'K1', name: 'Меропенем 1г', unit: 'фл', category: 'Лекарства', mnn: 'Меропенем', expense_qty: 10, expense_sum: 50_000 },
    { report_id: 10, code: 'K3', name: 'Меропенем 0,5г', unit: 'фл', category: 'Лекарства', mnn: 'меропенем', expense_qty: 5, expense_sum: 20_000 },
    { report_id: 10, code: 'K2', name: 'Перчатки', unit: 'уп', category: 'ИМН', mnn: null, expense_qty: 4, expense_sum: 12_000 },
    { report_id: 11, code: 'K1', name: 'Меропенем 1г', unit: 'фл', category: 'Лекарства', mnn: 'Меропенем', expense_qty: 20, expense_sum: 100_000 },
    { report_id: 11, code: 'K2', name: 'Перчатки', unit: 'уп', category: 'ИМН', mnn: null, expense_qty: 6, expense_sum: 18_000 },
  ];

  const analytics = computeOgfPeriodAnalytics({
    dateFrom: '2026-11-30',
    dateTo: '2026-12-06',
    reports,
    ledger,
  });

  const { buffer, filename } = await buildOgfAnalyticsExcelBuffer({
    analytics,
    allReports: reports,
    anomalies: [
      {
        anomaly_type: 'money_jump',
        code: 'K1',
        name: 'Меропенем 1г',
        unit: 'фл',
        category: 'Лекарства',
        week_start: '2026-11-30',
        week_end: '2026-12-06',
        report_date: null,
        baseline_qty: 5,
        current_qty: 30,
        diff_qty: 25,
        ratio: 6,
        baseline_sum: 25_000,
        current_sum: 150_000,
        diff_sum: 125_000,
        closing_qty: 15,
        closing_sum: 75_000,
        days_without_expense: null,
        error_reason: null,
      },
    ],
    analysisMeta: {
      complete_weeks: 1,
      covered_days: 3,
      crossed_reports_count: 0,
      max_date_to: '2026-12-03',
      last_complete_week_start: null,
      last_complete_week_end: null,
      week_coverages: [],
    },
  });

  assert.match(filename, /^ogf_report_2026-11-30_2026-12-06\.xlsx$/);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer.buffer as unknown as ArrayBuffer);

  assert.deepEqual(
    wb.worksheets.map((ws) => ws.name),
    ['Сводка', 'По позициям', 'По МНН', 'По неделям', 'По дням', 'Аномалии', 'Примечания'],
  );

  for (const ws of wb.worksheets) {
    assert.equal(ws.views[0]?.state, 'frozen');
    assert.equal(ws.views[0]?.ySplit, 1);
  }

  const wsItems = wb.getWorksheet('По позициям')!;
  assert.equal(wsItems.getCell(2, 7).value, 150_000);
  assert.equal(wsItems.getCell(2, 7).numFmt, '#,##0.00');
  assert.equal(wsItems.getCell(2, 8).numFmt, '0.0%');
  // Строка ИТОГО (5-я при 3 позициях): колонки количества (6 и 10) пустые
  assert.equal(wsItems.getCell(5, 6).value, null);
  assert.equal(wsItems.getCell(5, 10).value, null);
  assert.equal(wsItems.getCell(5, 7).value, 200_000);
  const cfsItems = (wsItems as unknown as { conditionalFormattings?: Array<{ rules: Array<{ type: string }> }> }).conditionalFormattings ?? [];
  assert.ok(cfsItems.some((cf) => cf.rules.some((r) => r.type === 'dataBar')));

  // Проверка 7-го добавленного листа «По МНН»
  const wsMnn = wb.getWorksheet('По МНН')!;
  assert.equal(wsMnn.getCell(1, 1).value, 'Ключ (МНН / код)');
  assert.equal(wsMnn.getCell(1, 2).value, 'Названия');
  assert.equal(wsMnn.getCell(1, 3).value, 'Число форм');
  assert.equal(wsMnn.getCell(1, 4).value, 'Расход (в учётных ценах)');
  assert.equal(wsMnn.getCell(1, 5).value, 'Доля (%)');
  assert.equal(wsMnn.getCell(1, 6).value, 'Класс ABC');
  assert.equal(wsMnn.getCell(1, 7).value, 'Расход прошлого периода (в учётных ценах)');
  assert.equal(wsMnn.getCell(1, 8).value, 'Изменение (в учётных ценах)');
  assert.equal(wsMnn.getCell(1, 9).value, 'Изменение (%)');

  assert.equal(wsMnn.getCell(2, 1).value, 'меропенем');
  assert.match(String(wsMnn.getCell(2, 2).value), /Меропенем 0,5г; Меропенем 1г/);
  assert.equal(wsMnn.getCell(2, 3).value, 2);
  assert.equal(wsMnn.getCell(2, 4).value, 170_000);
  assert.equal(wsMnn.getCell(2, 4).numFmt, '#,##0.00');
  assert.equal(wsMnn.getCell(2, 5).numFmt, '0.0%');
  assert.equal(wsMnn.getCell(2, 6).value, 'A');
  const cfsMnn = (wsMnn as unknown as { conditionalFormattings?: Array<{ rules: Array<{ type: string }> }> }).conditionalFormattings ?? [];
  assert.ok(cfsMnn.some((cf) => cf.rules.some((r) => r.type === 'dataBar')));

  // Лист «По дням»: 4 базовые + 1 однодневный (01.12.2026) + 1 Итого = 6 колонок; многодневного 02.12–03.12 нет
  const wsDays = wb.getWorksheet('По дням')!;
  assert.equal(wsDays.columnCount, 6);
  assert.match(String(wsDays.getCell(1, 5).value), /01\.12\.2026/);

  const wsNotes = wb.getWorksheet('Примечания')!;
  const notesText = wsNotes
    .getSheetValues()
    .flat()
    .filter(Boolean)
    .map(String)
    .join('\n');
  assert.match(notesText, /в учётных ценах/);
  assert.match(notesText, /Данные за 3 дн\. из 7/);
  assert.match(notesText, /Отчёт №10/);
});

test('OGF schema & formatOgfUploadReport: ogf_items table, backfill, uncategorized count', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { formatOgfUploadReport } = await import('./ogfImport');

  const schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase/schema.sql'), 'utf8');
  assert.match(schemaSql, /create table if not exists (?:public\.)?ogf_items/i);
  assert.match(schemaSql, /insert into public\.ogf_items[\s\S]*on conflict \(code\) do update[\s\S]*coalesce\(nullif\(btrim\(excluded\.category\), ''\), ogf_items\.category\)/i);
  assert.match(schemaSql, /'uncategorized_count'/i);

  const reportMock: import('./ogfImport').OgfImportReport = {
    dateFrom: '2026-12-03',
    dateTo: '2026-12-03',
    warehouse: 'Отделение ОГФ',
    rows: [
      {
        code: 'A1',
        name: 'Натрия хлорид',
        unit: 'фл',
        category: 'Лекарства',
        mnn: 'Натрия хлорид',
        price: 10,
        opening_qty: 10,
        opening_sum: 100,
        receipt_qty: 0,
        receipt_sum: 0,
        expense_qty: 2,
        expense_sum: 20,
        closing_qty: 8,
        closing_sum: 80,
      },
      {
        code: 'A2',
        name: 'Бинт',
        unit: 'шт',
        category: null,
        mnn: null,
        price: 10,
        opening_qty: 5,
        opening_sum: 50,
        receipt_qty: 0,
        receipt_sum: 0,
        expense_qty: 1,
        expense_sum: 10,
        closing_qty: 4,
        closing_sum: 40,
      },
    ],
    itemsCount: 2,
    skippedNonItemCount: 0,
    withExpenseCount: 2,
    withReceiptCount: 0,
    fractionalCount: 0,
    formulaMismatchCount: 0,
    totalsCheck: {
      totalRowFound: true,
      matched: true,
      mismatches: [],
      computedTotals: {
        opening_qty: 15,
        opening_sum: 150,
        receipt_qty: 0,
        receipt_sum: 0,
        expense_qty: 3,
        expense_sum: 30,
        closing_qty: 12,
        closing_sum: 120,
      },
      fileTotals: {
        opening_qty: 15,
        opening_sum: 150,
        receipt_qty: 0,
        receipt_sum: 0,
        expense_qty: 3,
        expense_sum: 30,
        closing_qty: 12,
        closing_sum: 120,
      },
    },
  };

  const withExplicitZero = formatOgfUploadReport(reportMock, {
    replaced: false,
    uncategorized_count: 0,
  });
  assert.match(withExplicitZero, /• Позиций без категории: 0/);

  const withFallbackCount = formatOgfUploadReport(reportMock, { replaced: true });
  assert.match(withFallbackCount, /• Позиций без категории: 1/);
});

test('Bot OGF flows for Dynamics, Money & ABC (category picker -> Главное/Подробно), Excel, custom period mode, ogf_money access & error safety', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const { addDaysIso } = await import('./digest');
  const store = new InMemoryAccessStore();
  store.users.set(5001, {
    telegram_id: 5001,
    first_name: 'Сотрудник',
    username: 'staff',
    status: 'approved',
    ogf_access: true,
    ogf_money: false,
    ogf_subscribed: false,
    created_at: '2026-12-01T00:00:00Z',
    decided_at: '2026-12-01T00:00:00Z',
    decided_by: 1001,
    last_admin_notified_at: '2026-12-01T00:00:00Z',
  });

  const config = makeTestConfig({
    adminIds: [1001],
    supabaseServiceRoleKey: 'SECRET_KEY_MUST_NOT_LEAK',
  });
  const states = new Map<number, import('./db').UserSearchState>();
  const mainQueries: string[] = [];
  let simulateError = false;

  const baseStart = '2026-10-05';
  const reports: import('./db').OgfReportSummary[] = [];
  const weekRows: import('./ogfAnomalies').OgfWeekEntry[] = [];
  const ledgerRows: import('./ogfFinance').OgfFinanceLedgerInput[] = [];

  for (let w = 0; w < 9; w += 1) {
    const ws = addDaysIso(baseStart, w * 7);
    const we = addDaysIso(ws, 6);
    const repId = w + 1;
    reports.push({
      id: repId,
      date_from: ws,
      date_to: we,
      warehouse: 'Отделение ОГФ',
      uploaded_at: `${we}T18:00:00Z`,
      items_count: 2,
    });
    weekRows.push(
      {
        week_start: ws,
        covered_days: 7,
        is_complete: true,
        code: 'M1',
        name: 'Цефтриаксон 1 г',
        unit: 'фл',
        category: 'Лекарства',
        expense_qty: 100,
        expense_sum: (w + 2) * 100_000,
      },
      {
        week_start: ws,
        covered_days: 7,
        is_complete: true,
        code: 'I1',
        name: 'Шприц 10 мл',
        unit: 'шт',
        category: 'ИМН',
        expense_qty: 500,
        expense_sum: 25_000,
      },
    );
    ledgerRows.push(
      {
        report_id: repId,
        code: 'M1',
        name: 'Цефтриаксон 1 г',
        unit: 'фл',
        category: 'Лекарства',
        mnn: 'Цефтриаксон',
        expense_qty: 100,
        expense_sum: (w + 2) * 100_000,
      },
      {
        report_id: repId,
        code: 'I1',
        name: 'Шприц 10 мл',
        unit: 'шт',
        category: null,
        mnn: null,
        expense_qty: 500,
        expense_sum: 25_000,
      },
    );
  }
  // Плюс один однодневный отчёт в последней неделе
  reports.push({
    id: 99,
    date_from: '2026-12-06',
    date_to: '2026-12-06',
    warehouse: 'Отделение ОГФ',
    uploaded_at: '2026-12-06T18:00:00Z',
    items_count: 1,
  });
  ledgerRows.push({
    report_id: 99,
    code: 'M1',
    name: 'Цефтриаксон 1 г',
    unit: 'фл',
    category: 'Лекарства',
    mnn: 'Цефтриаксон',
    expense_qty: 5,
    expense_sum: 5_000,
  });

  const bot = createBot(
    config,
    { store },
    {
      search: {
        async searchItems({ query }) {
          mainQueries.push(query);
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardRows() {
          return [];
        },
        async getUserState(id) {
          return states.get(id) ?? null;
        },
        async saveUserState({ telegramId, lastQuery, lastPage }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: 'main' as const,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-06T00:00:00Z',
          };
          cur.last_query = lastQuery;
          cur.last_page = lastPage ?? 1;
          cur.search_mode = 'main';
          states.set(telegramId, cur);
        },
        async getLastSync() {
          return null;
        },
        async getDigestDays() {
          return 90;
        },
      },
      ogf: {
        async saveReport() {
          throw new Error('unused');
        },
        async searchItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getCardEntry() {
          return null;
        },
        async setSearchMode({ telegramId, mode }) {
          const cur = states.get(telegramId) ?? {
            telegram_id: telegramId,
            last_query: null,
            last_page: 1,
            search_mode: mode,
            ogf_last_query: null,
            ogf_last_page: 1,
            ogf_stats_last_query: null,
            ogf_stats_last_page: 1,
            updated_at: '2026-12-06T00:00:00Z',
          };
          cur.search_mode = mode;
          states.set(telegramId, cur);
        },
        async saveOgfUserState() {},
        async getLowDays() {
          return 7;
        },
        async setLowDays() {},
        async getConsumption() {
          return [];
        },
        async listCategories() {
          return ['Лекарства', 'ИМН'];
        },
        async getDaily() {
          return [];
        },
        async searchAllItems() {
          return { items: [], totalCount: 0, isFuzzy: false };
        },
        async getStatsItemMeta() {
          return null;
        },
        async saveOgfStatsUserState() {},
        async getWeeks() {
          if (simulateError) {
            throw new Error(`column fail https://example.supabase.co ${config.supabaseServiceRoleKey}`);
          }
          return weekRows;
        },
        async getAnalysisMeta() {
          return {
            complete_weeks: 9,
            covered_days: 63,
            crossed_reports_count: 0,
            max_date_to: '2026-12-06',
            last_complete_week_start: '2026-11-30',
            last_complete_week_end: '2026-12-06',
            week_coverages: [],
          };
        },
        async getAnomalies() {
          return [];
        },
        async listAllReports() {
          if (simulateError) {
            throw new Error('db fail');
          }
          return reports;
        },
        async getLedgerByReportIds(reportIds) {
          const set = new Set(reportIds);
          return ledgerRows.filter((r) => set.has(r.report_id));
        },
        async listItems() {
          return [
            {
              code: 'I1',
              name: 'Шприц 10 мл',
              unit: 'шт',
              category: 'ИМН',
              mnn: null,
              updated_at: '2026-12-06T00:00:00Z',
            },
            {
              code: 'M1',
              name: 'Цефтриаксон 1 г',
              unit: 'фл',
              category: 'Лекарства',
              mnn: 'Цефтриаксон',
              updated_at: '2026-12-06T00:00:00Z',
            },
          ];
        },
      },
    },
  );

  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PharmacyBot',
    username: 'pharmacy_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const calls: RecordedApiCall[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: calls.length } } as never;
  });

  // 1. Пользователь 5001 с ogf_money = false получает «Раздел доступен руководству» на всех 3 разделах и под-callback'ах
  for (const [idx, cb] of [
    'ogf:menu:dynamics',
    'ogf:menu:money',
    'ogf:menu:excel',
    'ogfd:cat:drugs',
    'ogfm:c:drugs',
    'ogfm:m:d:drugs:4w',
    'ogfm:p:1w',
    'ogfe:p:custom',
  ].entries()) {
    calls.length = 0;
    await bot.handleUpdate(makeCallbackUpdate(1100 + idx, 5001, cb));
    const ans = calls.find((c) => c.method === 'answerCallbackQuery')?.payload;
    assert.equal(ans?.text, 'Раздел доступен руководству');
  }

  // 2. Выдаём ogf_money пользователю 5001 -> открываются Динамика, Деньги и ABC (категория -> Главное -> Подробно), Excel
  store.users.get(5001)!.ogf_money = true;

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1110, 5001, 'ogf:menu:dynamics'));
  const dynAll = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(dynAll, /<pre>[\s\S]*█[\s\S]*<\/pre>/);
  assert.match(dynAll, /в учётных ценах/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1111, 5001, 'ogfd:cat:drugs'));
  const dynDrugs = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(dynDrugs, /<b>Лекарства<\/b>/);

  // Деньги и ABC: сначала выбор категории -> ИМН (по умолчанию 8 недель, «Главное») -> Лекарства (4 недели, «Главное») -> «Подробно» -> произвольный период
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1112, 5001, 'ogf:menu:money'));
  const catPickerText = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(catPickerText, /Выберите категорию для анализа/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1113, 5001, 'ogfm:c:imn'));
  const imnMain = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(imnMain, /ИМН/);
  // По умолчанию для ИМН — 8 недель (12.10.2026–06.12.2026)
  assert.match(imnMain, /12\.10\.2026–06\.12\.2026/);
  assert.match(imnMain, /Шприц 10 мл/);
  assert.doesNotMatch(imnMain, /Цефтриаксон/);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1114, 5001, 'ogfm:c:drugs'));
  const drugsMain = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(drugsMain, /Лекарства/);
  // По умолчанию для Лекарств — 4 недели (09.11.2026–06.12.2026)
  assert.match(drugsMain, /09\.11\.2026–06\.12\.2026/);
  assert.match(drugsMain, /Основная нагрузка/);
  assert.doesNotMatch(drugsMain, /Шприц 10 мл/);

  // Переключение на «Подробно»
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1115, 5001, 'ogfm:m:d:drugs:4w'));
  const drugsDetail = String(calls.find((c) => c.method === 'editMessageText')?.payload.text);
  assert.match(drugsDetail, /Деньги и ABC \(ОГФ\)/);
  assert.match(drugsDetail, /Лекарства/);
  assert.match(drugsDetail, /Группа <b>A<\/b>/);

  // Пресет ogfm:p:1w сохраняет совместимость
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1116, 5001, 'ogfm:p:1w'));
  assert.match(
    String(calls.find((c) => c.method === 'editMessageText')?.payload.text),
    /Расход за период:/,
  );

  // Произвольный период с сохранением категории drugs
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1117, 5001, 'ogfm:p:drugs:custom'));
  assert.equal(states.get(5001)?.search_mode, 'ogf_money_period:drugs');

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(1118, 5001, 'неверный формат'));
  assert.match(String(calls.at(-1)?.payload.text), /Не удалось распознать период/);
  assert.equal(states.get(5001)?.search_mode, 'ogf_money_period:drugs');

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(1119, 5001, '23.11.2026 - 06.12.2026'));
  assert.equal(states.get(5001)?.search_mode, 'main');
  const customDrugsText = String(calls.at(-1)?.payload.text);
  assert.match(customDrugsText, /Лекарства/);
  assert.match(customDrugsText, /23\.11\.2026–06\.12\.2026/);

  // Отчёт Excel: пресет 1w присылает документ с 7 листами (включая «По МНН»), а кнопка «🔍 Поиск» сбрасывает произвольный ввод
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1120, 5001, 'ogfe:p:custom'));
  assert.equal(states.get(5001)?.search_mode, 'ogf_excel_period');

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(1121, 5001, KEYBOARD_BUTTONS.search));
  assert.equal(states.get(5001)?.search_mode, 'main');
  await bot.handleUpdate(makeMessageUpdate(1122, 5001, 'парацетамол'));
  assert.deepEqual(mainQueries, ['парацетамол']);

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1123, 1001, 'ogfe:p:1w'));
  const docCall = calls.find((c) => c.method === 'sendDocument')?.payload.document as {
    fileData: Uint8Array;
  };
  assert.ok(docCall);
  const wbExcel = new ExcelJS.Workbook();
  await wbExcel.xlsx.load(Buffer.from(docCall.fileData).buffer as unknown as ArrayBuffer);
  assert.deepEqual(
    wbExcel.worksheets.map((ws) => ws.name),
    ['Сводка', 'По позициям', 'По МНН', 'По неделям', 'По дням', 'Аномалии', 'Примечания'],
  );

  // 3. Обработка ошибок: пользователь с ogf_money видит нейтральный текст, админ — безопасную причину
  simulateError = true;
  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1124, 5001, 'ogf:menu:dynamics'));
  assert.equal(
    calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text,
    'Не удалось загрузить динамику ОГФ. Попробуйте позже.',
  );

  calls.length = 0;
  await bot.handleUpdate(makeCallbackUpdate(1125, 1001, 'ogf:menu:dynamics'));
  const adminDynErr = String(
    calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text,
  );
  assert.match(adminDynErr, /Причина:/);
  assert.equal(adminDynErr.includes(config.supabaseServiceRoleKey), false);
});

test('OGF Part A/B/E: merged col A categories without reset, >10 categories list, schema normalize_category, and «Прочее» weight in Главное/Подробно', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const ExcelJS = (await import('exceljs')).default;
  const { parseOgfXlsxFile, formatOgfUploadReport } = await import('./ogfImport');
  const { computeOgfPeriodAnalytics, formatOgfMoneyMainView, formatOgfMoneyReportView } = await import('./ogfFinance');

  // 1. Заголовок категории в объединённой колонке A (A:G), строка склада, «_Склады медсестер», группа без префикса и «Итого» не перетирают currentCategory
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.getCell('A2').value = 'Материальная ведомость за 3 декабря 2026 г. по счетам: 1311';
  ws.mergeCells('A2:S2');
  ws.getCell('A4').value = 'Склад Равно "Отделение ОГФ"';
  ws.mergeCells('A4:S4');

  const h = ws.getRow(6);
  h.getCell(2).value = 'Номенклатура';
  h.getCell(5).value = 'Счет учета';
  h.getCell(6).value = 'Код';
  h.getCell(7).value = 'Ед.изм.';
  h.getCell(9).value = 'Классификатор (МНН)';
  h.getCell(11).value = 'Начальный остаток';
  h.getCell(13).value = 'Итого приход';
  h.getCell(15).value = 'Итого расход';
  h.getCell(18).value = 'Конечный остаток';
  const sh = ws.getRow(7);
  sh.getCell(11).value = 'Количество';
  sh.getCell(12).value = 'Сумма';
  sh.getCell(13).value = 'Количество';
  sh.getCell(14).value = 'Сумма';
  sh.getCell(15).value = 'Количество';
  sh.getCell(16).value = 'Сумма';
  sh.getCell(18).value = 'Количество';
  sh.getCell(19).value = 'Сумма';

  // Строка склада в колонке A (merged)
  ws.getCell('A8').value = 'Отделение ОГФ';
  ws.mergeCells('A8:E8');
  // Строка категории 1311_... в колонке A (merged A:E)
  ws.getCell('A9').value = '1311_Лексредства ГЗ (239/052/102)';
  ws.mergeCells('A9:E9');
  // Служебная и обычная подгруппа без числового префикса не должны сбросить currentCategory
  ws.getCell('A10').value = '_Склады медсестер';
  ws.getCell('B11').value = 'Антибактериальная группа';

  const item1 = ws.getRow(12);
  item1.getCell(2).value = 'Цефтриаксон 1г';
  item1.getCell(6).value = '0000111';
  item1.getCell(7).value = 'фл';
  item1.getCell(11).value = 20;
  item1.getCell(12).value = 20_000;
  item1.getCell(13).value = 0;
  item1.getCell(14).value = 0;
  item1.getCell(15).value = 5;
  item1.getCell(16).value = 5_000;
  item1.getCell(18).value = 15;
  item1.getCell(19).value = 15_000;

  ws.getCell('A13').value = '1312_Дезсредства';
  const item2 = ws.getRow(14);
  item2.getCell(2).value = 'Хлоргексидин 0,05%';
  item2.getCell(6).value = '0000222';
  item2.getCell(7).value = 'фл';
  item2.getCell(11).value = 10;
  item2.getCell(12).value = 1_000;
  item2.getCell(13).value = 0;
  item2.getCell(14).value = 0;
  item2.getCell(15).value = 2;
  item2.getCell(16).value = 200;
  item2.getCell(18).value = 8;
  item2.getCell(19).value = 800;

  ws.getCell('A15').value = 'Итого';
  ws.getRow(15).getCell(15).value = 7;

  const parsed = await parseOgfXlsxFile(Buffer.from(await wb.xlsx.writeBuffer()), 'Отделение ОГФ');
  assert.equal(parsed.rows[0].category, 'Лексредства ГЗ');
  assert.equal(parsed.rows[1].category, 'Дезсредства');
  assert.deepEqual(parsed.categoriesFound, ['Лексредства ГЗ', 'Дезсредства']);
  assert.equal(parsed.rows.filter((r) => !r.category).length, 0);

  // Проверка усечения > 10 категорий в formatOgfUploadReport
  const manyCatReport = {
    ...parsed,
    categoriesFound: Array.from({ length: 12 }, (_, i) => `Кат_${i + 1}`),
  };
  const manyCatText = formatOgfUploadReport(manyCatReport, { replaced: false, uncategorized_count: 0 });
  assert.match(manyCatText, /• Категорий найдено: 12 \(Кат_1, [\s\S]*Кат_10, …и ещё 2\)/);
  assert.match(manyCatText, /• Позиций без категории: 0/);

  // 2. Проверка SQL-схемы (normalize_category, ogf_consumption, ogf_anomalies с real_growth/new_or_revived и README)
  const schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase/schema.sql'), 'utf8');
  assert.match(schemaSql, /create or replace function public\.normalize_category\(/i);
  assert.match(schemaSql, /public\.normalize_category\(lm\.item_category\)/i);
  assert.match(schemaSql, /ogf_growth_base_floor/);
  assert.match(schemaSql, /ogf_growth_base_floor_sum/);
  assert.match(schemaSql, /'real_growth'::text/);
  assert.match(schemaSql, /'new_or_revived'::text/);

  const readmeMd = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
  assert.match(readmeMd, /Перезалейте боту все ранее загруженные отчёты ОГФ/i);

  // 3. Проверка заметного веса категории «Прочее» в «Главное» (<= 12 строк) и «Подробно»
  const reps = [
    { id: 1, date_from: '2026-11-23', date_to: '2026-11-29' },
    { id: 2, date_from: '2026-11-30', date_to: '2026-12-06' },
  ];
  const led = [
    { report_id: 1, code: 'D1', name: 'Цефтриаксон 1г', unit: 'фл', category: 'Лексредства ГЗ', mnn: 'Цефтриаксон', expense_qty: 10, expense_sum: 80_000 },
    { report_id: 1, code: 'O1', name: 'Банка стеклянная', unit: 'шт', category: 'Тара прочая', mnn: null, expense_qty: 50, expense_sum: 10_000 },
    { report_id: 2, code: 'D1', name: 'Цефтриаксон 1г', unit: 'фл', category: 'Лексредства ГЗ', mnn: 'Цефтриаксон', expense_qty: 15, expense_sum: 120_000 },
    { report_id: 2, code: 'O1', name: 'Банка стеклянная', unit: 'шт', category: 'Тара прочая', mnn: null, expense_qty: 100, expense_sum: 30_000 },
  ];
  const analytics = computeOgfPeriodAnalytics({
    dateFrom: '2026-11-30',
    dateTo: '2026-12-06',
    reports: reps,
    ledger: led,
  });
  assert.equal(analytics.otherCategoryStats.isNoticeable, true);
  assert.equal(analytics.otherCategoryStats.itemsCount, 1);
  assert.equal(analytics.otherCategoryStats.expenseSum, 30_000);

  const mainV = formatOgfMoneyMainView(analytics, 1, { activePreset: '1w' });
  assert.ok(mainV.text.split('\n').length <= 12);
  assert.match(mainV.text, /Прочее: <b>1<\/b> поз\., сумма <b>30\u00A0000<\/b> \(в учётных ценах\)/);

  const detailV = formatOgfMoneyReportView(analytics, { activePreset: '1w' });
  assert.match(detailV.text, /Прочее: <b>1<\/b> поз\., сумма <b>30\u00A0000<\/b> \(в учётных ценах/);
});




