import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getConfig } from './config';
import { addDaysIso } from './digest';
import type { OgfLedgerRowInput } from './ogfImport';
import {
  OGF_LOW_DEFAULT_DAYS,
  OGF_LOW_MAX_DAYS,
  OGF_LOW_MIN_DAYS,
  type OgfCardEntry,
  type OgfConsumptionItem,
  type OgfDailyEntry,
  type OgfSearchItemsPage,
  type OgfSearchItemSummary,
  type OgfStatsItemMeta,
} from './ogfSearch';
import type {
  OgfPreviousExpenseAggregate,
  OgfPreviousExpenseHistory,
  OgfSummaryReportRow,
} from './ogfSummary';
import {
  DEFAULT_OGF_PARAMS,
  OGF_PARAM_DEFS,
  OGF_PARAM_KEYS,
  type OgfAnalysisMeta,
  type OgfAnomalyRow,
  type OgfAnomalyType,
  type OgfParamKey,
  type OgfParams,
  type OgfWeekCoverage,
  type OgfWeekEntry,
} from './ogfAnomalies';
import type { OgfFinanceLedgerInput } from './ogfFinance';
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
  ogf_money?: boolean;
  ogf_subscribed?: boolean;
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
 * Активный режим текстового ввода пользователя: основной склад, остатки ОГФ, статистика ОГФ
 * или ввод произвольного периода для «Деньги и ABC» / «Отчёт Excel».
 */
export type UserSearchMode =
  | 'main'
  | 'ogf'
  | 'ogf_stats'
  | 'ogf_money_period'
  | 'ogf_money_period:all'
  | 'ogf_money_period:drugs'
  | 'ogf_money_period:imn'
  | 'ogf_money_period:dis'
  | 'ogf_excel_period';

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
  ogf_stats_last_query?: string | null;
  ogf_stats_last_page?: number;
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
  uncategorized_count?: number;
}

/**
 * Позиция каталога номенклатуры ОГФ из таблицы ogf_items.
 */
export interface OgfCatalogItem {
  code: string;
  name: string;
  unit: string;
  category: string | null;
  mnn: string | null;
  updated_at: string;
}

/**
 * Краткая информация о загруженном отчёте ОГФ из таблицы ogf_reports.
 */
export interface OgfReportSummary {
  id: number;
  date_from: string;
  date_to: string;
  warehouse: string;
  uploaded_at: string;
  items_count: number;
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
 * Выдаёт или отзывает доступ пользователя к денежным суммам ОГФ (колонка ogf_money в bot_users).
 */
export async function setUserOgfMoney(
  params: {
    telegramId: number;
    ogfMoney: boolean;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser | null> {
  const { data, error } = await db
    .from('bot_users')
    .update({ ogf_money: params.ogfMoney })
    .eq('telegram_id', params.telegramId)
    .select('*')
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка обновления ogf_money в bot_users', error);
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
    /PGRST202|Could not find the function .*?(replace_stock|undo_stock|ogf_save_report|ogf_search_items|ogf_consumption|ogf_daily|ogf_search_all_items|ogf_weeks|ogf_analysis_meta|ogf_anomalies)|function .*?(replace_stock|undo_stock|ogf_save_report|ogf_search_items|ogf_consumption|ogf_daily|ogf_search_all_items|ogf_weeks|ogf_analysis_meta|ogf_anomalies).*? does not exist/i.test(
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
      'telegram_id, last_query, last_page, search_mode, ogf_last_query, ogf_last_page, ogf_stats_last_query, ogf_stats_last_page, updated_at',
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
  let searchMode: UserSearchMode = 'main';
  if (
    row.search_mode === 'ogf' ||
    row.search_mode === 'ogf_stats' ||
    row.search_mode === 'ogf_money_period' ||
    row.search_mode === 'ogf_money_period:all' ||
    row.search_mode === 'ogf_money_period:drugs' ||
    row.search_mode === 'ogf_money_period:imn' ||
    row.search_mode === 'ogf_money_period:dis' ||
    row.search_mode === 'ogf_excel_period'
  ) {
    searchMode = row.search_mode;
  }

  return {
    telegram_id: Number(row.telegram_id),
    last_query: row.last_query ? String(row.last_query) : null,
    last_page: Math.max(1, Number(row.last_page) || 1),
    search_mode: searchMode,
    ogf_last_query: row.ogf_last_query ? String(row.ogf_last_query) : null,
    ogf_last_page: Math.max(1, Number(row.ogf_last_page) || 1),
    ogf_stats_last_query: row.ogf_stats_last_query
      ? String(row.ogf_stats_last_query)
      : null,
    ogf_stats_last_page: Math.max(1, Number(row.ogf_stats_last_page) || 1),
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
 * Переключает режим текстового поиска пользователя (main, ogf или ogf_stats), не затрагивая сохранённые запросы.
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
 * Сохраняет или обновляет последний поисковый запрос и страницу раздела «Статистика» ОГФ в user_state.
 */
export async function saveOgfStatsUserState(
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
      search_mode: 'ogf_stats',
      ogf_stats_last_query: params.lastQuery,
      ogf_stats_last_page: safePage,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'telegram_id' },
  );

  if (error) {
    throw formatDbError('Ошибка записи состояния статистики ОГФ в user_state', error);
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

/**
 * Читает порог «Скоро закончится» для ОГФ (meta.ogf_low_days), по умолчанию 7 дней.
 */
export async function getOgfLowDays(
  db: SupabaseClient = getDb(),
): Promise<number> {
  const raw = await getMetaValue('ogf_low_days', db);
  if (!raw) {
    return OGF_LOW_DEFAULT_DAYS;
  }
  const parsed = Number(raw.trim());
  if (
    !Number.isFinite(parsed) ||
    parsed < OGF_LOW_MIN_DAYS ||
    parsed > OGF_LOW_MAX_DAYS
  ) {
    return OGF_LOW_DEFAULT_DAYS;
  }
  return Math.floor(parsed);
}

/**
 * Возвращает агрегированный расход по ОГФ за окно дней через RPC ogf_consumption.
 */
export async function getOgfConsumption(
  params: {
    days: number | null;
    category?: string | null;
  },
  db: SupabaseClient = getDb(),
): Promise<OgfConsumptionItem[]> {
  const batchSize = 1000;
  const result: OgfConsumptionItem[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .rpc('ogf_consumption', {
        p_days: params.days,
        p_category: params.category ?? null,
      })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка ogf_consumption', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      result.push({
        code: String(row.code ?? ''),
        name: String(row.name ?? ''),
        unit: String(row.unit ?? ''),
        category: row.category ? String(row.category) : null,
        mnn: row.mnn ? String(row.mnn) : null,
        expense_qty: Number(row.expense_qty) || 0,
        expense_sum: Number(row.expense_sum) || 0,
        closing_qty: Number(row.closing_qty) || 0,
        closing_sum: Number(row.closing_sum) || 0,
        covered_days: Number(row.covered_days) || 0,
        avg_daily: Number(row.avg_daily) || 0,
        supply_days:
          row.supply_days === null || row.supply_days === undefined
            ? null
            : Number(row.supply_days),
        report_days: Number(row.report_days) || 0,
        period_from: row.period_from ? String(row.period_from) : null,
        period_to: row.period_to ? String(row.period_to) : null,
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
 * Возвращает список уникальных категорий из загруженных отчётов ОГФ (ogf_ledger.category).
 */
export async function listOgfCategories(
  db: SupabaseClient = getDb(),
): Promise<string[]> {
  const items = await getOgfConsumption({ days: null, category: null }, db);
  const categories = new Set<string>();
  for (const item of items) {
    const clean = item.category?.trim();
    if (clean) {
      categories.add(clean);
    }
  }
  return Array.from(categories).sort((a, b) => a.localeCompare(b, 'ru'));
}

/**
 * Возвращает дневную и периодную динамику расхода по коду через RPC ogf_daily.
 */
export async function getOgfDaily(
  params: {
    code: string;
    days?: number | null;
  },
  db: SupabaseClient = getDb(),
): Promise<OgfDailyEntry[]> {
  const batchSize = 1000;
  const result: OgfDailyEntry[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .rpc('ogf_daily', {
        code: params.code,
        days: params.days ?? null,
      })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка ogf_daily', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      result.push({
        report_id: Number(row.report_id) || 0,
        date_from: String(row.date_from ?? ''),
        date_to: String(row.date_to ?? ''),
        period_days: Math.max(1, Number(row.period_days) || 1),
        is_single_day: Boolean(row.is_single_day),
        expense_qty: Number(row.expense_qty) || 0,
        expense_sum: Number(row.expense_sum) || 0,
        receipt_qty: Number(row.receipt_qty) || 0,
        receipt_sum: Number(row.receipt_sum) || 0,
        closing_qty: Number(row.closing_qty) || 0,
        closing_sum: Number(row.closing_sum) || 0,
        avg_daily: Number(row.avg_daily) || 0,
        summary_line: row.summary_line ? String(row.summary_line) : null,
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
 * Поиск по всем загруженным позициям ОГФ (включая нулевые текущие остатки) для раздела «Статистика».
 */
export async function searchOgfAllItems(
  params: {
    query: string;
    limit?: number;
    offset?: number;
  },
  db: SupabaseClient = getDb(),
): Promise<OgfSearchItemsPage> {
  const lim = params.limit ?? 5;
  const off = params.offset ?? 0;

  const { data, error } = await db.rpc('ogf_search_all_items', {
    q: params.query,
    lim,
    off,
  });

  if (error) {
    throw formatDbError('Ошибка ogf_search_all_items', error);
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

  // Подтягиваем расход и границы последнего отчёта только для найденных кодов
  const { data: latestReport, error: latestErr } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to')
    .order('date_to', { ascending: false })
    .order('date_from', { ascending: false })
    .order('uploaded_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestErr) {
    throw formatDbError('Ошибка чтения последнего отчёта ogf_reports', latestErr);
  }

  const expenseByCode = new Map<string, number>();
  let latestDateFrom: string | null = null;
  let latestDateTo: string | null = null;

  if (latestReport) {
    const rep = latestReport as { id: number; date_from: string; date_to: string };
    latestDateFrom = rep.date_from;
    latestDateTo = rep.date_to;
    const codes = rows.map((r) => r.code);

    const { data: ledgerExtra, error: ledgerErr } = await db
      .from('ogf_ledger')
      .select('code, expense_qty')
      .eq('report_id', rep.id)
      .in('code', codes);

    if (ledgerErr) {
      throw formatDbError('Ошибка чтения расхода ogf_ledger', ledgerErr);
    }

    for (const row of (ledgerExtra ?? []) as Array<Record<string, unknown>>) {
      const code = String(row.code ?? '');
      if (code) {
        expenseByCode.set(code, Number(row.expense_qty) || 0);
      }
    }
  }

  const items: OgfSearchItemSummary[] = rows.map((row) => ({
    code: row.code,
    name: row.name,
    unit: row.unit,
    closing_qty: Number(row.closing_qty) || 0,
    mnn: row.mnn ?? null,
    is_fuzzy: Boolean(row.is_fuzzy),
    expense_qty: expenseByCode.get(row.code) ?? 0,
    date_from: latestDateFrom,
    date_to: latestDateTo,
  }));

  return { items, totalCount, isFuzzy };
}

/**
 * Возвращает реквизиты позиции для карточки статистики ОГФ (без цен и сумм).
 */
export async function getOgfStatsItemMeta(
  code: string,
  db: SupabaseClient = getDb(),
): Promise<OgfStatsItemMeta | null> {
  const { data: latestReport, error: repErr } = await db
    .from('ogf_reports')
    .select('id, date_to')
    .order('date_to', { ascending: false })
    .order('date_from', { ascending: false })
    .order('uploaded_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (repErr) {
    throw formatDbError('Ошибка чтения ogf_reports', repErr);
  }
  if (!latestReport) {
    return null;
  }

  const globalLatest = latestReport as { id: number; date_to: string };

  const { data: ledgerRows, error: ledErr } = await db
    .from('ogf_ledger')
    .select(
      'report_id, code, name, unit, category, mnn, closing_qty, ogf_reports!inner(date_to, date_from, uploaded_at)',
    )
    .eq('code', code)
    .order('report_id', { ascending: false })
    .limit(50);

  if (ledErr) {
    throw formatDbError('Ошибка чтения ogf_ledger для статистики', ledErr);
  }

  const rows = (ledgerRows ?? []) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return null;
  }

  rows.sort((a, b) => {
    const repA = a.ogf_reports as {
      date_to?: string;
      date_from?: string;
      uploaded_at?: string;
    };
    const repB = b.ogf_reports as {
      date_to?: string;
      date_from?: string;
      uploaded_at?: string;
    };
    const dTo = String(repB?.date_to ?? '').localeCompare(String(repA?.date_to ?? ''));
    if (dTo !== 0) return dTo;
    const dFrom = String(repB?.date_from ?? '').localeCompare(
      String(repA?.date_from ?? ''),
    );
    if (dFrom !== 0) return dFrom;
    return Number(b.report_id ?? 0) - Number(a.report_id ?? 0);
  });

  const latestForItem = rows[0];
  const rowInGlobalLatest = rows.find(
    (r) => Number(r.report_id) === globalLatest.id,
  );

  let resolvedCategory = latestForItem.category
    ? String(latestForItem.category)
    : null;
  let resolvedMnn = latestForItem.mnn ? String(latestForItem.mnn) : null;

  // Подстраховка категории и МНН из каталога ogf_items, если в строках ведомости они пусты
  if (!resolvedCategory || !resolvedMnn) {
    const { data: itemCatalogRow, error: itemCatalogErr } = await db
      .from('ogf_items')
      .select('category, mnn')
      .eq('code', code)
      .maybeSingle();

    if (itemCatalogErr) {
      throw formatDbError('Ошибка чтения ogf_items для карточки статистики', itemCatalogErr);
    }

    if (itemCatalogRow) {
      const catRec = itemCatalogRow as Record<string, unknown>;
      if (!resolvedCategory && catRec.category) {
        resolvedCategory = String(catRec.category);
      }
      if (!resolvedMnn && catRec.mnn) {
        resolvedMnn = String(catRec.mnn);
      }
    }
  }

  return {
    code: String(latestForItem.code ?? ''),
    name: String(latestForItem.name ?? ''),
    unit: String(latestForItem.unit ?? ''),
    category: resolvedCategory,
    mnn: resolvedMnn,
    closing_qty: rowInGlobalLatest ? Number(rowInGlobalLatest.closing_qty) || 0 : 0,
    latest_date_to: globalLatest.date_to,
  };
}

/**
 * Возвращает список загруженных отчётов ОГФ (от новых периодов к старым).
 */
export async function listOgfReports(
  limit = 50,
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary[]> {
  const safeLimit = Math.max(1, Math.min(Math.floor(limit), 200));
  const { data, error } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
    .order('date_to', { ascending: false })
    .order('date_from', { ascending: false })
    .order('id', { ascending: false })
    .limit(safeLimit);

  if (error) {
    throw formatDbError('Ошибка чтения списка отчётов ogf_reports', error);
  }

  return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
    warehouse: String(row.warehouse ?? ''),
    uploaded_at: String(row.uploaded_at ?? ''),
    items_count: Number(row.items_count) || 0,
  }));
}

/**
 * Возвращает один отчёт ОГФ по его номеру (id) или null, если не найден.
 */
export async function getOgfReportById(
  id: number,
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary | null> {
  const { data, error } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка чтения отчёта ogf_reports', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    id: Number(row.id) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
    warehouse: String(row.warehouse ?? ''),
    uploaded_at: String(row.uploaded_at ?? ''),
    items_count: Number(row.items_count) || 0,
  };
}

/**
 * Удаляет отчёт ОГФ по номеру (id); строки в ogf_ledger удаляются каскадно по внешнему ключу.
 */
export async function deleteOgfReport(
  id: number,
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary | null> {
  const { data, error } = await db
    .from('ogf_reports')
    .delete()
    .eq('id', id)
    .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка удаления отчёта ogf_reports', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    id: Number(row.id) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
    warehouse: String(row.warehouse ?? ''),
    uploaded_at: String(row.uploaded_at ?? ''),
    items_count: Number(row.items_count) || 0,
  };
}

/**
 * Включает или выключает подписку пользователя на сводку ОГФ (колонка ogf_subscribed в bot_users).
 * Для администраторов из ADMIN_IDS при отсутствии строки в bot_users создаёт запись со статусом approved.
 */
export async function setUserOgfSubscribed(
  params: {
    telegramId: number;
    ogfSubscribed: boolean;
    upsertApproved?: boolean;
  },
  db: SupabaseClient = getDb(),
): Promise<BotUser | null> {
  const { data, error } = await db
    .from('bot_users')
    .update({ ogf_subscribed: params.ogfSubscribed })
    .eq('telegram_id', params.telegramId)
    .select('*')
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка обновления ogf_subscribed в bot_users', error);
  }

  if (data || !params.upsertApproved) {
    return data as BotUser | null;
  }

  const { data: upserted, error: upsertError } = await db
    .from('bot_users')
    .upsert(
      {
        telegram_id: params.telegramId,
        status: 'approved',
        ogf_access: true,
        ogf_subscribed: params.ogfSubscribed,
      },
      { onConflict: 'telegram_id' },
    )
    .select('*')
    .maybeSingle();

  if (upsertError) {
    throw formatDbError(
      'Ошибка создания записи администратора для ogf_subscribed в bot_users',
      upsertError,
    );
  }

  return upserted as BotUser | null;
}

/**
 * Возвращает список всех пользователей с включённой подпиской ogf_subscribed = true.
 */
export async function listOgfSubscribers(
  db: SupabaseClient = getDb(),
): Promise<BotUser[]> {
  const batchSize = 1000;
  const users: BotUser[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('bot_users')
      .select('*')
      .eq('ogf_subscribed', true)
      .order('telegram_id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения подписчиков ОГФ из bot_users', error);
    }

    const batch = (data ?? []) as BotUser[];
    users.push(...batch);

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return users;
}

/**
 * Возвращает список Telegram ID одобренных пользователей с доступом к ОГФ (ogf_access = true).
 */
export async function listOgfAccessUserIds(
  db: SupabaseClient = getDb(),
): Promise<number[]> {
  const batchSize = 1000;
  const ids: number[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('bot_users')
      .select('telegram_id')
      .eq('status', 'approved')
      .eq('ogf_access', true)
      .order('telegram_id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения пользователей ОГФ из bot_users', error);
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
 * Возвращает последний загруженный отчёт ОГФ (с максимальным date_to) или null.
 */
export async function getLatestOgfReport(
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary | null> {
  const { data, error } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
    .order('date_to', { ascending: false })
    .order('date_from', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка чтения последнего отчёта ogf_reports', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    id: Number(row.id) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
    warehouse: String(row.warehouse ?? ''),
    uploaded_at: String(row.uploaded_at ?? ''),
    items_count: Number(row.items_count) || 0,
  };
}

/**
 * Находит однодневный отчёт ОГФ (date_from = date_to = isoDate) или возвращает null.
 */
export async function getSingleDayOgfReportByDate(
  isoDate: string,
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary | null> {
  const { data, error } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
    .eq('date_from', isoDate)
    .eq('date_to', isoDate)
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw formatDbError('Ошибка поиска однодневного отчёта ogf_reports', error);
  }

  if (!data) {
    return null;
  }

  const row = data as Record<string, unknown>;
  return {
    id: Number(row.id) || 0,
    date_from: String(row.date_from ?? ''),
    date_to: String(row.date_to ?? ''),
    warehouse: String(row.warehouse ?? ''),
    uploaded_at: String(row.uploaded_at ?? ''),
    items_count: Number(row.items_count) || 0,
  };
}

/**
 * Загружает метаданные отчёта ОГФ, все его позиции (ogf_ledger) и максимальную дату среди всех отчётов.
 */
export async function getOgfReportSummaryData(
  reportId: number,
  db: SupabaseClient = getDb(),
): Promise<{
  report: OgfReportSummary;
  rows: OgfSummaryReportRow[];
  maxDateTo: string | null;
} | null> {
  const report = await getOgfReportById(reportId, db);
  if (!report) {
    return null;
  }

  const latest = await getLatestOgfReport(db);
  const maxDateTo = latest?.date_to ?? report.date_to;

  const batchSize = 1000;
  const rows: OgfSummaryReportRow[] = [];
  const seenKeys = new Set<string>();
  let offset = 0;

  while (true) {
    // В таблице ogf_ledger нет колонки id — используем составной первичный ключ (report_id, code).
    const { data, error } = await db
      .from('ogf_ledger')
      .select(
        'report_id, code, name, unit, category, expense_qty, expense_sum, receipt_qty, closing_qty',
      )
      .eq('report_id', reportId)
      .order('report_id', { ascending: true })
      .order('code', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения позиций ogf_ledger для сводки', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const r of batch) {
      const code = String(r.code ?? '');
      // Уникальный идентификатор строки строится как пара report_id + code.
      const rowKey = `${Number(r.report_id ?? reportId)}:${code}`;
      if (seenKeys.has(rowKey)) {
        continue;
      }
      seenKeys.add(rowKey);
      rows.push({
        code,
        name: String(r.name ?? ''),
        unit: String(r.unit ?? ''),
        category: r.category ? String(r.category) : null,
        expense_qty: Number(r.expense_qty) || 0,
        expense_sum: Number(r.expense_sum) || 0,
        receipt_qty: Number(r.receipt_qty) || 0,
        closing_qty: Number(r.closing_qty) || 0,
      });
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  // Для позиций без категории в строках ведомости добираем категорию из каталога ogf_items
  const missingCategoryCodes = Array.from(
    new Set(rows.filter((r) => !r.category).map((r) => r.code)),
  );
  if (missingCategoryCodes.length > 0) {
    const catalogCategories = new Map<string, string>();
    const codeChunkSize = 200;
    for (let i = 0; i < missingCategoryCodes.length; i += codeChunkSize) {
      const chunk = missingCategoryCodes.slice(i, i + codeChunkSize);
      const { data: catData, error: catErr } = await db
        .from('ogf_items')
        .select('code, category')
        .in('code', chunk);
      if (catErr) {
        throw formatDbError('Ошибка чтения категорий из ogf_items для сводки', catErr);
      }
      for (const rec of (catData ?? []) as Array<Record<string, unknown>>) {
        const c = String(rec.code ?? '');
        const cat = rec.category ? String(rec.category).trim() : '';
        if (c && cat) {
          catalogCategories.set(c, cat);
        }
      }
    }
    for (const row of rows) {
      if (!row.category) {
        const fallbackCat = catalogCategories.get(row.code);
        if (fallbackCat) {
          row.category = fallbackCat;
        }
      }
    }
  }

  return { report, rows, maxDateTo };
}

/**
 * Собирает историю расхода по кодам за предыдущие N дней (по умолчанию 7)
 * исключительно по однодневным отчётам (date_from = date_to) до указанной даты.
 */
export async function getOgfPreviousSingleDayHistory(
  params: {
    beforeDateIso: string;
    days?: number;
    codes: string[];
  },
  db: SupabaseClient = getDb(),
): Promise<OgfPreviousExpenseHistory> {
  const days = params.days ?? 7;
  const fromIso = addDaysIso(params.beforeDateIso, -days);
  const toIso = addDaysIso(params.beforeDateIso, -1);

  const { data: reportsData, error: repErr } = await db
    .from('ogf_reports')
    .select('id, date_from, date_to')
    .gte('date_from', fromIso)
    .lte('date_to', toIso)
    .order('id', { ascending: true });

  if (repErr) {
    throw formatDbError(
      'Ошибка чтения предыдущих отчётов ogf_reports для анализа аномалий',
      repErr,
    );
  }

  const singleDayIds = ((reportsData ?? []) as Array<Record<string, unknown>>)
    .filter(
      (r) =>
        String(r.date_from ?? '') === String(r.date_to ?? '') &&
        String(r.date_from ?? '') >= fromIso &&
        String(r.date_to ?? '') <= toIso,
    )
    .map((r) => Number(r.id))
    .filter((id) => Number.isSafeInteger(id) && id > 0);

  if (singleDayIds.length < 5 || params.codes.length === 0) {
    return {
      singleDayReportsCount: singleDayIds.length,
      prevExpenseByCode: {},
    };
  }

  const uniqueCodes = Array.from(new Set(params.codes));
  const prevExpenseByCode: Record<string, OgfPreviousExpenseAggregate> = {};
  const seenKeys = new Set<string>();
  const batchSize = 1000;
  let offset = 0;

  while (true) {
    // В таблице ogf_ledger нет колонки id — сортируем и пагинируем по составному ключу (report_id, code).
    const { data: ledgerData, error: ledErr } = await db
      .from('ogf_ledger')
      .select('report_id, code, expense_qty')
      .in('report_id', singleDayIds)
      .in('code', uniqueCodes)
      .order('report_id', { ascending: true })
      .order('code', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (ledErr) {
      throw formatDbError(
        'Ошибка чтения предыдущих расходов ogf_ledger для анализа аномалий',
        ledErr,
      );
    }

    const batch = (ledgerData ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const code = String(row.code ?? '');
      if (!code) {
        continue;
      }
      // Исключаем возможные дубли на границах страниц пагинации по паре report_id + code.
      if (row.report_id !== undefined && row.report_id !== null) {
        const rowKey = `${Number(row.report_id)}:${code}`;
        if (seenKeys.has(rowKey)) {
          continue;
        }
        seenKeys.add(rowKey);
      }
      const qty = Number(row.expense_qty) || 0;
      const prev = prevExpenseByCode[code] ?? { sum: 0, count: 0 };
      prev.sum += qty;
      prev.count += 1;
      prevExpenseByCode[code] = prev;
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return {
    singleDayReportsCount: singleDayIds.length,
    prevExpenseByCode,
  };
}

/**
 * Возвращает недельный расход по ОГФ (пн–вс) через RPC ogf_weeks.
 */
export async function getOgfWeeks(
  params: { weeks?: number } = {},
  db: SupabaseClient = getDb(),
): Promise<OgfWeekEntry[]> {
  const n = params.weeks ?? 8;
  const batchSize = 1000;
  const result: OgfWeekEntry[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .rpc('ogf_weeks', { p_n: n })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка ogf_weeks', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      result.push({
        week_start: String(row.week_start ?? ''),
        code: String(row.code ?? ''),
        name: String(row.name ?? ''),
        unit: String(row.unit ?? ''),
        category: row.category ? String(row.category) : null,
        expense_qty: Number(row.expense_qty) || 0,
        expense_sum: Number(row.expense_sum) || 0,
        covered_days: Number(row.covered_days) || 0,
        is_complete: Boolean(row.is_complete),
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
 * Возвращает метаданные покрытия неделями и днями через RPC ogf_analysis_meta.
 */
export async function getOgfAnalysisMeta(
  db: SupabaseClient = getDb(),
): Promise<OgfAnalysisMeta> {
  const { data, error } = await db.rpc('ogf_analysis_meta');
  if (error) {
    throw formatDbError('Ошибка ogf_analysis_meta', error);
  }

  const rows = (data ?? []) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return {
      complete_weeks: 0,
      covered_days: 0,
      crossed_reports_count: 0,
      last_complete_week_start: null,
      last_complete_week_end: null,
      max_date_to: null,
      week_coverages: [],
    };
  }

  const row = rows[0];
  const rawCoverages = Array.isArray(row.week_coverages) ? row.week_coverages : [];
  const weekCoverages: OgfWeekCoverage[] = rawCoverages
    .map((item) => {
      const rec = item as Record<string, unknown>;
      return {
        week_start: String(rec.week_start ?? ''),
        covered_days: Number(rec.covered_days) || 0,
        is_complete: Boolean(rec.is_complete),
      };
    })
    .filter((w) => w.week_start !== '');

  return {
    complete_weeks: Number(row.complete_weeks) || 0,
    covered_days: Number(row.covered_days) || 0,
    crossed_reports_count: Number(row.crossed_reports_count) || 0,
    last_complete_week_start: row.last_complete_week_start
      ? String(row.last_complete_week_start)
      : null,
    last_complete_week_end: row.last_complete_week_end
      ? String(row.last_complete_week_end)
      : null,
    max_date_to: row.max_date_to ? String(row.max_date_to) : null,
    week_coverages: weekCoverages,
  };
}

/**
 * Возвращает список всех аномалий ОГФ из SQL-функции ogf_anomalies.
 */
export async function getOgfAnomalies(
  db: SupabaseClient = getDb(),
): Promise<OgfAnomalyRow[]> {
  const batchSize = 1000;
  const result: OgfAnomalyRow[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .rpc('ogf_anomalies')
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка ogf_anomalies', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      result.push({
        anomaly_type: String(row.anomaly_type ?? 'errors') as OgfAnomalyType,
        code: String(row.code ?? ''),
        name: String(row.name ?? ''),
        unit: String(row.unit ?? ''),
        category: row.category ? String(row.category) : null,
        week_start: row.week_start ? String(row.week_start) : null,
        week_end: row.week_end ? String(row.week_end) : null,
        current_qty: Number(row.current_qty) || 0,
        baseline_qty: Number(row.baseline_qty) || 0,
        ratio:
          row.ratio === null || row.ratio === undefined
            ? null
            : Number(row.ratio),
        diff_qty: Number(row.diff_qty) || 0,
        current_sum: Number(row.current_sum) || 0,
        baseline_sum: Number(row.baseline_sum) || 0,
        diff_sum: Number(row.diff_sum) || 0,
        closing_qty: Number(row.closing_qty) || 0,
        closing_sum: Number(row.closing_sum) || 0,
        days_without_expense:
          row.days_without_expense === null || row.days_without_expense === undefined
            ? null
            : Number(row.days_without_expense),
        error_reason: row.error_reason ? String(row.error_reason) : null,
        report_date: row.report_date ? String(row.report_date) : null,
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
 * Читает все настраиваемые параметры анализа ОГФ из таблицы meta со значениями по умолчанию.
 */
export async function getOgfParams(
  db: SupabaseClient = getDb(),
): Promise<OgfParams> {
  const { data, error } = await db
    .from('meta')
    .select('key, value')
    .in('key', [...OGF_PARAM_KEYS]);

  if (error) {
    throw formatDbError('Ошибка чтения параметров ОГФ из meta', error);
  }

  const params: OgfParams = { ...DEFAULT_OGF_PARAMS };
  for (const row of (data ?? []) as MetaEntry[]) {
    if (!(row.key in OGF_PARAM_DEFS) || !row.value) {
      continue;
    }
    const key = row.key as OgfParamKey;
    const def = OGF_PARAM_DEFS[key];
    const parsed = Number(row.value.trim().replace(',', '.'));
    if (
      Number.isFinite(parsed) &&
      parsed >= def.min &&
      parsed <= def.max &&
      (!def.integerOnly || Number.isInteger(parsed))
    ) {
      params[key] = def.integerOnly ? Math.trunc(parsed) : parsed;
    }
  }

  return params;
}

/**
 * Сохраняет значение одного настраиваемого параметра ОГФ в таблице meta.
 */
export async function setOgfParam(
  key: OgfParamKey,
  value: number,
  db: SupabaseClient = getDb(),
): Promise<void> {
  await setMetaValue(key, String(value), db);
}

/**
 * Загружает полный список отчётов ОГФ из ogf_reports с пагинацией.
 */
export async function listAllOgfReports(
  db: SupabaseClient = getDb(),
): Promise<OgfReportSummary[]> {
  const batchSize = 1000;
  const result: OgfReportSummary[] = [];
  const seenIds = new Set<number>();
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('ogf_reports')
      .select('id, date_from, date_to, warehouse, uploaded_at, items_count')
      .order('date_to', { ascending: false })
      .order('date_from', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения всех отчётов ogf_reports', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const id = Number(row.id) || 0;
      if (!id || seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);
      result.push({
        id,
        date_from: String(row.date_from ?? ''),
        date_to: String(row.date_to ?? ''),
        warehouse: String(row.warehouse ?? ''),
        uploaded_at: String(row.uploaded_at ?? ''),
        items_count: Number(row.items_count) || 0,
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
 * Загружает строки ogf_ledger по списку ID отчётов без обращения к несуществующей колонке id
 * (сортировка и дедупликация строго по составному ключу report_id + code).
 */
export async function getOgfLedgerByReportIds(
  reportIds: number[],
  db: SupabaseClient = getDb(),
): Promise<OgfFinanceLedgerInput[]> {
  const cleanIds = Array.from(
    new Set(reportIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ).sort((a, b) => a - b);

  if (cleanIds.length === 0) {
    return [];
  }

  const reportChunkSize = 50;
  const pageBatchSize = 1000;
  const rows: OgfFinanceLedgerInput[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < cleanIds.length; i += reportChunkSize) {
    const chunkIds = cleanIds.slice(i, i + reportChunkSize);
    let offset = 0;

    while (true) {
      // В таблице ogf_ledger составной ключ (report_id, code), колонки id нет.
      const { data, error } = await db
        .from('ogf_ledger')
        .select(
          'report_id, code, name, unit, category, mnn, expense_qty, expense_sum, closing_qty, closing_sum',
        )
        .in('report_id', chunkIds)
        .order('report_id', { ascending: true })
        .order('code', { ascending: true })
        .range(offset, offset + pageBatchSize - 1);

      if (error) {
        throw formatDbError(
          'Ошибка чтения строк ogf_ledger для финансовой аналитики',
          error,
        );
      }

      const batch = (data ?? []) as Array<Record<string, unknown>>;
      for (const r of batch) {
        const repId = Number(r.report_id) || 0;
        const code = String(r.code ?? '');
        if (!repId || !code) {
          continue;
        }
        const key = `${repId}:${code}`;
        if (seenKeys.has(key)) {
          continue;
        }
        seenKeys.add(key);

        rows.push({
          report_id: repId,
          code,
          name: String(r.name ?? ''),
          unit: String(r.unit ?? ''),
          category: r.category ? String(r.category) : null,
          mnn: r.mnn ? String(r.mnn) : null,
          expense_qty: Number(r.expense_qty) || 0,
          expense_sum: Number(r.expense_sum) || 0,
          closing_qty: Number(r.closing_qty) || 0,
          closing_sum: Number(r.closing_sum) || 0,
        });
      }

      if (batch.length < pageBatchSize) {
        break;
      }
      offset += pageBatchSize;
    }
  }

  return rows;
}

/**
 * Загружает весь каталог номенклатуры ОГФ из таблицы ogf_items (код, название, ед.изм., категория, МНН).
 */
export async function listOgfItems(
  db: SupabaseClient = getDb(),
): Promise<OgfCatalogItem[]> {
  const batchSize = 1000;
  const items: OgfCatalogItem[] = [];
  const seenCodes = new Set<string>();
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('ogf_items')
      .select('code, name, unit, category, mnn, updated_at')
      .order('code', { ascending: true })
      .range(offset, offset + batchSize - 1);

    if (error) {
      throw formatDbError('Ошибка чтения каталога номенклатуры ogf_items', error);
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const code = String(row.code ?? '').trim();
      if (!code || seenCodes.has(code)) {
        continue;
      }
      seenCodes.add(code);
      items.push({
        code,
        name: String(row.name ?? ''),
        unit: String(row.unit ?? ''),
        category: row.category ? String(row.category) : null,
        mnn: row.mnn ? String(row.mnn) : null,
        updated_at: String(row.updated_at ?? ''),
      });
    }

    if (batch.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return items;
}







