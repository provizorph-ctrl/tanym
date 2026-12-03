import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getConfig } from './config';
import type { OgfLedgerRowInput } from './ogfImport';
import type { OgfCardEntry, OgfSearchItemsPage, OgfSearchItemSummary } from './ogfSearch';
import type { StockRowInput } from './stockImport';

/**
 * Допустимые статусы пользователя в таблице bot_users.
 */
export type BotUserStatus = 'pending' | 'approved' | 'blocked';

/**
 * Запись пользователя Telegram в таблице bot_users.
 */
export interface BotUser {
  telegram_id: number;
  first_name: string | null;
  username: string | null;
  status: BotUserStatus;
  ogf_access: boolean;
  created_at: string;
  decided_at: string | null;
  decided_by: number | null;
  last_admin_notified_at: string | null;
}

/**
 * Запись остатка аптеки в таблице stock.
 */
export interface StockItem {
  id: number;
  code: string | null;
  nomenclature: string;
  series: string | null;
  expiry_date: string | null;
  quantity: number | null;
  amount: number | null;
}

/**
 * Результат транзакционной замены остатков RPC replace_stock.
 */
export interface ReplaceStockResult {
  previous_count: number;
  new_count: number;
  last_sync: string;
}

/**
 * Результат отката остатков RPC undo_stock.
 */
export interface UndoStockResult {
  restored_count: number;
  previous_count: number;
  restored_from: string | null;
}

/**
 * Запись метаданных в таблице meta.
 */
export interface MetaEntry {
  key: string;
  value: string | null;
}

/**
 * Подписчик утренней рассылки в таблице subscribers.
 */
export interface Subscriber {
  telegram_id: number;
}

/**
 * Сгруппированная позиция из RPC search_items.
 */
export interface SearchItemSummary {
  item_key: string;
  code: string | null;
  nomenclature: string;
  total_quantity: number;
  nearest_expiry: string | null;
  is_fuzzy: boolean;
}

/**
 * Страница результатов поиска с общим числом найденных позиций и флагом нечёткого поиска.
 */
export interface SearchItemsPage {
  items: SearchItemSummary[];
  totalCount: number;
  isFuzzy: boolean;
}

/**
 * Строка серии для карточки препарата (без amount).
 */
export interface StockSeriesEntry {
  code: string | null;
  nomenclature: string;
  series: string | null;
  expiry_date: string | null;
  quantity: number;
}

/**
 * Активный режим текстового поиска пользователя (основной склад или склад ОГФ).
 */
export type UserSearchMode = 'main' | 'ogf';

/**
 * Состояние последнего поиска пользователя в таблице user_state.
 */
export interface UserSearchState {
  telegram_id: number;
  last_query: string | null;
  last_page: number;
  search_mode?: UserSearchMode;
  ogf_last_query?: string | null;
  ogf_last_page?: number;
  updated_at: string;
}

/**
 * Результат транзакционного сохранения отчёта ОГФ RPC ogf_save_report.
 */
export interface SaveOgfReportResult {
  report_id: number;
  replaced: boolean;
  items_count: number;
  overlapped_periods: string;
}

let cachedClient: SupabaseClient | null = null;

/**
 * Возвращает серверный клиент Supabase с ключом service_role.
 * Ключ service_role используется исключительно на сервере и никогда не передаётся клиенту.
 */
export function getDb(): SupabaseClient {
  if (!cachedClient) {
    const config = getConfig();
    cachedClient = createClient(
      config.supabaseUrl,
      config.supabaseServiceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );
  }
  return cachedClient;
}

/**
 * Получает пользователя по Telegram ID из таблицы bot_users.
 */
export async function getBotUser(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<BotUser | null> {
  const { data, error } = await db
    .from('bot_users')
    .select('*')
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (error) {
    throw new Error(`Ошибка чтения bot_users: ${error.message}`);
  }

  return data as BotUser | null;
}

/**
 * Создаёт нового пользователя со статусом pending.
 * Если запись уже успела появиться в параллельном запросе, возвращает существующую запись.
 */
export async function createPendingUser(
  params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser> {
  const { data, error } = await db
    .from('bot_users')
    .insert({
      telegram_id: params.telegramId,
      first_name: params.firstName,
      username: params.username,
      status: 'pending',
      last_admin_notified_at: params.notifiedAt,
    })
    .select('*')
    .single();

  if (error) {
    // При гонке двух одновременных запросов от нового пользователя возвращаем существующую запись
    if (error.code === '23505') {
      const existing = await getBotUser(params.telegramId, db);
      if (existing) {
        return existing;
      }
    }
    throw new Error(`Ошибка создания заявки в bot_users: ${error.message}`);
  }

  return data as BotUser;
}

/**
 * Обновляет время последнего уведомления администраторов и профиль pending-пользователя.
 */
export async function updateLastAdminNotifiedAt(
  params: {
    telegramId: number;
    firstName: string | null;
    username: string | null;
    notifiedAt: string;
  },
  db: SupabaseClient = getDb(),
): Promise<void> {
  const { error } = await db
    .from('bot_users')
    .update({
      first_name: params.firstName,
      username: params.username,
      last_admin_notified_at: params.notifiedAt,
    })
    .eq('telegram_id', params.telegramId)
    .eq('status', 'pending');

  if (error) {
    throw new Error(
      `Ошибка обновления last_admin_notified_at в bot_users: ${error.message}`,
    );
  }
}

/**
 * Обновляет решение администратора по пользователю (approved или blocked).
 */
export async function setUserDecision(
  params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser | null> {
  const { data, error } = await db
    .from('bot_users')
    .update({
      status: params.status,
      decided_by: params.decidedBy,
      decided_at: params.decidedAt,
    })
    .eq('telegram_id', params.telegramId)
    .select('*')
    .maybeSingle();

  if (error) {
    throw new Error(`Ошибка обновления статуса в bot_users: ${error.message}`);
  }

  return data as BotUser | null;
}

/**
 * Создаёт или обновляет статус пользователя (используется командами /block ID и /unblock ID).
 */
export async function upsertUserStatus(
  params: {
    telegramId: number;
    status: 'approved' | 'blocked';
    decidedBy: number;
    decidedAt: string;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser> {
  const { data, error } = await db
    .from('bot_users')
    .upsert(
      {
        telegram_id: params.telegramId,
        status: params.status,
        decided_by: params.decidedBy,
        decided_at: params.decidedAt,
      },
      { onConflict: 'telegram_id' },
    )
    .select('*')
    .single();

  if (error) {
    throw new Error(`Ошибка сохранения статуса в bot_users: ${error.message}`);
  }

  return data as BotUser;
}

/**
 * Выдаёт или отзывает доступ пользователя к модулю ОГФ (колонка ogf_access в bot_users).
 */
export async function setUserOgfAccess(
  params: {
    telegramId: number;
    ogfAccess: boolean;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser | null> {
  const { data, error } = await db
    .from('bot_users')
    .update({ ogf_access: params.ogfAccess })
    .eq('telegram_id', params.telegramId)
    .select('*')
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка обновления ogf_access в bot_users', error);
  }

  return data as BotUser | null;
}

/**
 * Возвращает список пользователей с указанным статусом.
 */
export async function listUsersByStatus(
  status: BotUserStatus,
  limit = 50,
  db: SupabaseClient = getDb(),
): Promise<BotUser[]> {
  const { data, error } = await db
    .from('bot_users')
    .select('*')
    .eq('status', status)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Ошибка получения списка bot_users: ${error.message}`);
  }

  return (data ?? []) as BotUser[];
}

/**
 * Читает строковое значение из таблицы meta по ключу.
 */
export async function getMetaValue(
  key: string,
  db: SupabaseClient = getDb(),
): Promise<string | null> {
  const { data, error } = await db
    .from('meta')
    .select('value')
    .eq('key', key)
    .maybeSingle();

  if (error) {
    throw new Error(`Ошибка чтения meta (${key}): ${error.message}`);
  }

  return (data as MetaEntry | null)?.value ?? null;
}

/**
 * Сохраняет или обновляет значение в таблице meta по ключу.
 */
export async function setMetaValue(
  key: string,
  value: string,
  db: SupabaseClient = getDb(),
): Promise<void> {
  const { error } = await db
    .from('meta')
    .upsert({ key, value }, { onConflict: 'key' });

  if (error) {
    throw new Error(`Ошибка записи meta (${key}): ${error.message}`);
  }
}

/**
 * Проверяет, подписан ли пользователь на утреннюю рассылку.
 */
export async function isSubscriber(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<boolean> {
  const { data, error } = await db
    .from('subscribers')
    .select('telegram_id')
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (error) {
    throw new Error(`Ошибка проверки подписки subscribers: ${error.message}`);
  }

  return Boolean(data);
}

/**
 * Добавляет пользователя в таблицу subscribers (утренняя рассылка).
 */
export async function subscribeUser(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<void> {
  const { error } = await db
    .from('subscribers')
    .upsert({ telegram_id: telegramId }, { onConflict: 'telegram_id' });

  if (error) {
    throw new Error(`Ошибка добавления подписки subscribers: ${error.message}`);
  }
}

/**
 * Удаляет пользователя из таблицы subscribers.
 */
export async function unsubscribeUser(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<void> {
  const { error } = await db
    .from('subscribers')
    .delete()
    .eq('telegram_id', telegramId);

  if (error) {
    throw new Error(`Ошибка удаления подписки subscribers: ${error.message}`);
  }
}

/**
 * Переключает состояние подписки пользователя и возвращает новый статус (true = подписан).
 */
export async function toggleSubscriber(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<boolean> {
  const subscribed = await isSubscribedSafe(telegramId, db);
  if (subscribed) {
    await unsubscribeUser(telegramId, db);
    return false;
  }
  await subscribeUser(telegramId, db);
  return true;
}

async function isSubscribedSafe(
  telegramId: number,
  db: SupabaseClient,
): Promise<boolean> {
  return isSubscriber(telegramId, db);
}

interface PostgrestLikeError {
  message: string;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
}

/**
 * Форматирует ошибку Supabase/PostgREST с кодом, деталями и подсказкой для диагностики.
 */
function formatDbError(prefix: string, error: PostgrestLikeError): Error {
  const parts = [error.message];
  if (error.code) {
    parts.push(`code=${error.code}`);
  }
  if (error.details) {
    parts.push(`details=${error.details}`);
  }
  if (error.hint) {
    parts.push(`hint=${error.hint}`);
  }
  return new Error(`${prefix}: ${parts.join(' | ')}`);
}

/**
 * Преобразует ошибку базы данных в понятное администратору сообщение с подсказкой
 * по исправлению, предварительно очистив возможные секреты и URL-токены.
 */
export function formatSafeDbErrorForAdmin(
  error: unknown,
  secretsToMask: string[] = [],
): string {
  let raw = error instanceof Error ? error.message : String(error);

  for (const secret of secretsToMask) {
    if (secret && secret.length >= 6) {
      raw = raw.split(secret).join('[HIDDEN]');
    }
  }
  raw = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[HIDDEN]')
    .replace(/\s+/g, ' ')
    .trim();

  const shortReason = raw.length > 350 ? `${raw.slice(0, 347)}...` : raw;

  if (
    /PGRST202|Could not find the function .*?(replace_stock|undo_stock|ogf_save_report|ogf_search_items)|function .*?(replace_stock|undo_stock|ogf_save_report|ogf_search_items).*? does not exist/i.test(
      raw,
    )
  ) {
    return (
      'Ошибка базы данных: в Supabase не найдена SQL-функция обновления или поиска (или не обновился кэш схемы).\n' +
      'Выполните актуальный файл supabase/schema.sql в SQL Editor вашего проекта Supabase и повторите попытку.\n' +
      `Причина: ${shortReason}`
    );
  }

  if (
    /42P01|42703|Could not find the table|relation .*? does not exist|column .*? does not exist/i.test(
      raw,
    )
  ) {
    return (
      'Ошибка базы данных: структура таблиц в Supabase не соответствует текущей версии бота.\n' +
      'Выполните актуальный файл supabase/schema.sql в SQL Editor Supabase и повторите попытку.\n' +
      `Причина: ${shortReason}`
    );
  }

  if (/57014|statement timeout|canceling statement/i.test(raw)) {
    return (
      'Ошибка базы данных: превышено время ожидания записи в Supabase (statement timeout).\n' +
      'Выполните обновлённый supabase/schema.sql (где установлен таймаут 60s) и повторите загрузку.\n' +
      `Причина: ${shortReason}`
    );
  }

  if (/42501|permission denied/i.test(raw)) {
    return (
      'Ошибка базы данных: недостаточно прав для выполнения операции.\n' +
      'Проверьте, что в переменной SUPABASE_SERVICE_ROLE_KEY указан ключ service_role (не anon), и выполнен supabase/schema.sql.\n' +
      `Причина: ${shortReason}`
    );
  }

  return `Причина: ${shortReason}`;
}

/**
 * Вызывает SQL-функцию replace_stock для транзакционной замены таблицы stock
 * с созданием резервной копии в stock_backup и записью метаданных в meta.
 */
export async function replaceStock(
  params: {
    rows: StockRowInput[];
    uploadedBy: number;
    force?: boolean;
  },
  db: SupabaseClient = getDb(),
): Promise<ReplaceStockResult> {
  const { data, error } = await db.rpc('replace_stock', {
    rows: params.rows,
    uploaded_by: params.uploadedBy,
    force: Boolean(params.force),
  });

  if (error) {
    throw formatDbError('Ошибка replace_stock', error);
  }

  return data as ReplaceStockResult;
}

/**
 * Вызывает SQL-функцию undo_stock, меняющую местами таблицы stock и stock_backup.
 */
export async function undoStock(
  restoredBy: number,
  db: SupabaseClient = getDb(),
): Promise<UndoStockResult> {
  const { data, error } = await db.rpc('undo_stock', {
    restored_by: restoredBy,
  });

  if (error) {
    throw formatDbError('Ошибка undo_stock', error);
  }

  return data as UndoStockResult;
}

/**
 * Читает значение порога «скоро истекает» (digest_days) из таблицы meta, по умолчанию 90.
 */
export async function getDigestDays(
  db: SupabaseClient = getDb(),
): Promise<number> {
  const raw = await getMetaValue('digest_days', db);
  if (!raw) {
    return 90;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 90;
  }
  return Math.floor(parsed);
}

/**
 * Читает сохранённый поисковый запрос, режим поиска и страницу пользователя из таблицы user_state.
 */
export async function getUserState(
  telegramId: number,
  db: SupabaseClient = getDb(),
): Promise<UserSearchState | null> {
  const { data, error } = await db
    .from('user_state')
    .select(
      'telegram_id, last_query, last_page, search_mode, ogf_last_query, ogf_last_page, updated_at',
    )
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка чтения user_state', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    telegram_id: Number(row.telegram_id),
    last_query: row.last_query ? String(row.last_query) : null,
    last_page: Math.max(1, Number(row.last_page) || 1),
    search_mode: row.search_mode === 'ogf' ? 'ogf' : 'main',
    ogf_last_query: row.ogf_last_query ? String(row.ogf_last_query) : null,
    ogf_last_page: Math.max(1, Number(row.ogf_last_page) || 1),
    updated_at: String(row.updated_at ?? ''),
  };
}

/**
 * Сохраняет или обновляет последний поисковый запрос и текущую страницу основного склада в user_state.
 */
export async function saveUserState(
  params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  },
  db: SupabaseClient = getDb(),
): Promise<void> {
  const safePage = Math.max(1, Math.floor(params.lastPage ?? 1));
  const { error } = await db.from('user_state').upsert(
    {
      telegram_id: params.telegramId,
      last_query: params.lastQuery,
      last_page: safePage,
      search_mode: 'main',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'telegram_id' },
  );

  if (error) {
    throw formatDbError('Ошибка записи user_state', error);
  }
}

/**
 * Переключает режим текстового поиска пользователя (main или ogf), не затрагивая сохранённые запросы.
 */
export async function setUserSearchMode(
  params: {
    telegramId: number;
    mode: UserSearchMode;
  },
  db: SupabaseClient = getDb(),
): Promise<void> {
  const { error } = await db.from('user_state').upsert(
    {
      telegram_id: params.telegramId,
      search_mode: params.mode,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'telegram_id' },
  );

  if (error) {
    throw formatDbError('Ошибка переключения search_mode в user_state', error);
  }
}

/**
 * Сохраняет или обновляет последний поисковый запрос и страницу склада ОГФ в user_state.
 */
export async function saveOgfUserState(
  params: {
    telegramId: number;
    lastQuery: string;
    lastPage?: number;
  },
  db: SupabaseClient = getDb(),
): Promise<void> {
  const safePage = Math.max(1, Math.floor(params.lastPage ?? 1));
  const { error } = await db.from('user_state').upsert(
    {
      telegram_id: params.telegramId,
      search_mode: 'ogf',
      ogf_last_query: params.lastQuery,
      ogf_last_page: safePage,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'telegram_id' },
  );

  if (error) {
    throw formatDbError('Ошибка записи ОГФ-состояния в user_state', error);
  }
}

/**
 * Вызывает SQL-функцию search_items и возвращает позиции на текущей странице + общее количество.
 */
export async function searchStockItems(
  params: {
    query: string;
    limit?: number;
    offset?: number;
  },
  db: SupabaseClient = getDb(),
): Promise<SearchItemsPage> {
  const lim = params.limit ?? 8;
  const off = params.offset ?? 0;

  const { data, error } = await db.rpc('search_items', {
    q: params.query,
    lim,
    off,
  });

  if (error) {
    throw formatDbError('Ошибка search_items', error);
  }

  const rows = (data ?? []) as Array<{
    item_key: string;
    code: string | null;
    nomenclature: string;
    total_quantity: number | string;
    nearest_expiry: string | null;
    is_fuzzy?: boolean;
    total_count: number | string;
  }>;

  if (rows.length === 0) {
    return { items: [], totalCount: 0, isFuzzy: false };
  }

  const totalCount = Number(rows[0].total_count) || 0;
  const isFuzzy = rows.some((row) => Boolean(row.is_fuzzy));
  const items: SearchItemSummary[] = rows.map((row) => ({
    item_key: row.item_key,
    code: row.code ?? null,
    nomenclature: row.nomenclature,
    total_quantity: Number(row.total_quantity) || 0,
    nearest_expiry: row.nearest_expiry ?? null,
    is_fuzzy: Boolean(row.is_fuzzy),
  }));

  return { items, totalCount, isFuzzy };
}

/**
 * Возвращает список всех активных серий (quantity > 0) для карточки позиции по code/item_key.
 * Поле amount намеренно не запрашивается.
 */
export async function getStockCardRows(
  itemKey: string,
  db: SupabaseClient = getDb(),
): Promise<StockSeriesEntry[]> {
  if (itemKey.startsWith('~')) {
    const { data, error } = await db
      .from('stock')
      .select('code, nomenclature, series, expiry_date, quantity')
      .or('code.is.null,code.eq.')
      .gt('quantity', 0);

    if (error) {
      throw formatDbError('Ошибка чтения карточки stock (без кода)', error);
    }

    const crypto = await import('node:crypto');
    // Нормализация должна полностью совпадать с SQL-функцией norm_text
    const normalize = (val: string) =>
      val
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^0-9a-zа-яәіңғүұқөһ]+/g, ' ')
        .trim();

    return ((data ?? []) as Array<Record<string, unknown>>)
      .filter((row) => {
        const nom = String(row.nomenclature ?? '');
        const hash = crypto
          .createHash('md5')
          .update(normalize(nom), 'utf8')
          .digest('hex')
          .slice(0, 16);
        return `~${hash}` === itemKey;
      })
      .map((row) => ({
        code: null,
        nomenclature: String(row.nomenclature ?? ''),
        series: row.series ? String(row.series) : null,
        expiry_date: row.expiry_date ? String(row.expiry_date) : null,
        quantity: Number(row.quantity) || 0,
      }));
  }

  const { data, error } = await db
    .from('stock')
    .select('code, nomenclature, series, expiry_date, quantity')
    .eq('code', itemKey)
    .gt('quantity', 0);

  if (error) {
    throw formatDbError('Ошибка чтения карточки stock', error);
  }

  return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    code: row.code ? String(row.code) : null,
    nomenclature: String(row.nomenclature ?? ''),
    series: row.series ? String(row.series) : null,
    expiry_date: row.expiry_date ? String(row.expiry_date) : null,
    quantity: Number(row.quantity) || 0,
  }));
}

/**
 * Возвращает все активные серии (quantity > 0) с непустым сроком годности не позже cutoffIsoDate.
 * Поле amount намеренно не запрашивается.
 */
export async function getExpiringStockRows(
  cutoffIsoDate: string,
  db: SupabaseClient = getDb(),
): Promise<StockSeriesEntry[]> {
  const batchSize = 1000;
  const result: StockSeriesEntry[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('stock')
      .select('code, nomenclature, series, expiry_date, quantity')
      .gt('quantity', 0)
      .not('expiry_date', 'is', null)
      .lte('expiry_date', cutoffIsoDate)
      .order('expiry_date', { ascending: true })
      .order('nomenclature', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения истекающих позиций stock', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      result.push({
        code: row.code ? String(row.code) : null,
        nomenclature: String(row.nomenclature ?? ''),
        series: row.series ? String(row.series) : null,
        expiry_date: row.expiry_date ? String(row.expiry_date) : null,
        quantity: Number(row.quantity) || 0,
      });
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return result;
}

/**
 * Возвращает список всех Telegram ID из таблицы subscribers.
 */
export async function listSubscribers(
  db: SupabaseClient = getDb(),
): Promise<number[]> {
  const batchSize = 1000;
  const ids: number[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('subscribers')
      .select('telegram_id')
      .order('telegram_id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения подписчиков subscribers', error);
    }

    const batch = (data ?? []) as Array<{ telegram_id: number | string }>;
    for (const row of batch) {
      const id = Number(row.telegram_id);
      if (Number.isSafeInteger(id) && id > 0) {
        ids.push(id);
      }
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return ids;
}

/**
 * Возвращает множество Telegram ID пользователей со статусом approved в таблице bot_users.
 */
export async function listApprovedUserIds(
  db: SupabaseClient = getDb(),
): Promise<Set<number>> {
  const batchSize = 1000;
  const ids = new Set<number>();
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('bot_users')
      .select('telegram_id')
      .eq('status', 'approved')
      .order('telegram_id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения одобренных пользователей bot_users', error);
    }

    const batch = (data ?? []) as Array<{ telegram_id: number | string }>;
    for (const row of batch) {
      const id = Number(row.telegram_id);
      if (Number.isSafeInteger(id) && id > 0) {
        ids.add(id);
      }
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return ids;
}

/**
 * Транзакционно сохраняет отчёт «Материальная ведомость» ОГФ через RPC ogf_save_report.
 */
export async function saveOgfReport(
  params: {
    dateFrom: string;
    dateTo: string;
    warehouse: string;
    uploadedBy: number;
    rows: OgfLedgerRowInput[];
    force?: boolean;
  },
  db: SupabaseClient = getDb(),
): Promise<SaveOgfReportResult> {
  const { data, error } = await db.rpc('ogf_save_report', {
    p_date_from: params.dateFrom,
    p_date_to: params.dateTo,
    p_warehouse: params.warehouse,
    p_uploaded_by: params.uploadedBy,
    p_rows: params.rows,
    p_force: Boolean(params.force),
  });

  if (error) {
    throw formatDbError('Ошибка ogf_save_report', error);
  }

  return data as SaveOgfReportResult;
}

/**
 * Выполняет поиск по остаткам склада ОГФ (RPC ogf_search_items) и обогащает расходом/периодом
 * без выборки цен и сумм.
 */
export async function searchOgfItems(
  params: {
    query: string;
    limit?: number;
    offset?: number;
  },
  db: SupabaseClient = getDb(),
): Promise<OgfSearchItemsPage> {
  const lim = params.limit ?? 5;
  const off = params.offset ?? 0;

  const { data, error } = await db.rpc('ogf_search_items', {
    q: params.query,
    lim,
    off,
  });

  if (error) {
    throw formatDbError('Ошибка ogf_search_items', error);
  }

  const rows = (data ?? []) as Array<{
    code: string;
    name: string;
    unit: string;
    closing_qty: number | string;
    mnn: string | null;
    is_fuzzy?: boolean;
    total_count: number | string;
  }>;

  if (rows.length === 0) {
    return { items: [], totalCount: 0, isFuzzy: false };
  }

  const totalCount = Number(rows[0].total_count) || 0;
  const isFuzzy = rows.some((row) => Boolean(row.is_fuzzy));

  // Дочитываем только расход и границы периода для найденных кодов (цены и суммы не запрашиваются)
  const codes = rows.map((r) => r.code);
  const { data: extraData, error: extraError } = await db
    .from('ogf_stock_current')
    .select('code, expense_qty, date_from, date_to')
    .in('code', codes);

  if (extraError) {
    throw formatDbError('Ошибка чтения периода/расхода ogf_stock_current', extraError);
  }

  const extraByCode = new Map<
    string,
    { expense_qty: number; date_from: string | null; date_to: string | null }
  >();
  for (const row of (extraData ?? []) as Array<Record<string, unknown>>) {
    const code = String(row.code ?? '');
    if (code) {
      extraByCode.set(code, {
        expense_qty: Number(row.expense_qty) || 0,
        date_from: row.date_from ? String(row.date_from) : null,
        date_to: row.date_to ? String(row.date_to) : null,
      });
    }
  }

  const items: OgfSearchItemSummary[] = rows.map((row) => {
    const extra = extraByCode.get(row.code);
    return {
      code: row.code,
      name: row.name,
      unit: row.unit,
      closing_qty: Number(row.closing_qty) || 0,
      mnn: row.mnn ?? null,
      is_fuzzy: Boolean(row.is_fuzzy),
      expense_qty: extra?.expense_qty ?? 0,
      date_from: extra?.date_from ?? null,
      date_to: extra?.date_to ?? null,
    };
  });

  return { items, totalCount, isFuzzy };
}

/**
 * Возвращает данные одной позиции склада ОГФ для карточки по коду (цены и суммы не запрашиваются).
 */
export async function getOgfCardEntry(
  code: string,
  db: SupabaseClient = getDb(),
): Promise<OgfCardEntry | null> {
  const { data, error } = await db
    .from('ogf_stock_current')
    .select(
      'code, name, unit, category, mnn, expense_qty, closing_qty, date_from, date_to',
    )
    .eq('code', code)
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка чтения карточки ogf_stock_current', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    code: String(row.code ?? ''),
    name: String(row.name ?? ''),
    unit: String(row.unit ?? ''),
    category: row.category ? String(row.category) : null,
    mnn: row.mnn ? String(row.mnn) : null,
    expense_qty: Number(row.expense_qty) || 0,
    closing_qty: Number(row.closing_qty) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
  };
}



