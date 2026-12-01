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
import cronHandler from '../api/cron/digest';
import botHandler from '../api/bot';
import requestListener from '../scripts/dev-server';
import { getBotLogoSvg, renderBotLogoPng } from './botLogo';
import {
  ADMIN_COMMANDS,
  BOT_PROFILE,
  buildHelpText,
  createMainKeyboard,
  KEYBOARD_BUTTONS,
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
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    ADMIN_IDS: ' 1001 , 1002, 1001 ',
    CRON_SECRET: 'c',
  });
  assert.deepEqual(cfg.adminIds, [1001, 1002]);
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
          headers: { host: 'localhost', authorization: 'Bearer cron-secret-xyz' },
        } as never,
        res,
      );
      assert.equal(state.statusCode, 200);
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
    ['start', 'help', 'subscribe', 'unsubscribe'],
  );
  assert.deepEqual(
    ADMIN_COMMANDS.map((c) => c.command),
    [
      'start',
      'help',
      'subscribe',
      'unsubscribe',
      'pending',
      'users',
      'block',
      'unblock',
      'refresh',
    ],
  );

  const kb = createMainKeyboard();
  assert.equal(kb.resize_keyboard, true);
  assert.equal(kb.is_persistent, true);
  const labels = kb.keyboard.flat().map((btn) => (typeof btn === 'string' ? btn : btn.text));
  assert.deepEqual(labels, [
    KEYBOARD_BUTTONS.search,
    KEYBOARD_BUTTONS.expiring,
    KEYBOARD_BUTTONS.subscribe,
    KEYBOARD_BUTTONS.help,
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
  assert.equal(calls.at(-1)?.payload.text, 'Раздел в разработке');

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(103, 5001, KEYBOARD_BUTTONS.search));
  assert.match(String(calls.at(-1)?.payload.text), /Напишите название препарата/);

  // Переключение подписки кнопкой
  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(104, 5001, KEYBOARD_BUTTONS.subscribe));
  assert.equal(subscribers.has(5001), true);
  assert.match(String(calls.at(-1)?.payload.text), /Подписка включена/);

  calls.length = 0;
  await bot.handleUpdate(makeMessageUpdate(105, 5001, KEYBOARD_BUTTONS.subscribe));
  assert.equal(subscribers.has(5001), false);
  assert.match(String(calls.at(-1)?.payload.text), /Подписка отключена/);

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

