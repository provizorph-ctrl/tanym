import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getConfig } from './config';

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
  nomenclature: string;
  series: string | null;
  expiry_date: string | null;
  quantity: number | null;
  amount: number | null;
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

