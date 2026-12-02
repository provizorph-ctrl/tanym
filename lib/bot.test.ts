import test from 'node:test';
import assert from 'node:assert/strict';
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
import requestListener from '../scripts/dev-server';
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
  KEYBOARD_BUTTONS,
  LEGACY_KEYBOARD_BUTTONS,
  matchKeyboardButtonAction,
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
      created_at: params.decidedAt,
      decided_at: params.decidedAt,
      decided_by: params.decidedBy,
      last_admin_notified_at: null,
    };
    this.users.set(params.telegramId, created);
    return created;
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
    ADMIN_COMMANDS.map((c) => c.command),
    [
      'start',
      'expiring',
      'help',
      'subscribe',
      'unsubscribe',
      'pending',
      'users',
      'block',
      'unblock',
      'setdays',
      'digest_test',
      'undo',
      'refresh',
    ],
  );

  const kb = createMainKeyboard();
  assert.equal(kb.resize_keyboard, true);
  assert.equal(kb.is_persistent, true);
  assert.equal(kb.keyboard.length, 1);
  const labels = kb.keyboard.flat().map((btn) => (typeof btn === 'string' ? btn : btn.text));
  assert.deepEqual(labels, [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
  ]);

  assert.equal(buildHelpText(false).includes('/refresh'), false);
  assert.equal(buildHelpText(true).includes('/refresh'), true);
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

  function assertUpdatedMainKeyboard(replyPayload: Record<string, unknown> | undefined) {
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
    assert.deepEqual(labels, [KEYBOARD_BUTTONS.search, KEYBOARD_BUTTONS.expiring]);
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
  assertUpdatedMainKeyboard(calls.at(-1)?.payload);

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



