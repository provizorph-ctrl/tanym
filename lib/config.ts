import crypto from 'node:crypto';

/**
 * Конфигурация приложения, загружаемая из переменных окружения.
 */
export interface AppConfig {
  botToken: string;
  telegramWebhookSecret: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  adminIds: number[];
  adminIdSet: ReadonlySet<number>;
  cronSecret: string;
  showPrices: boolean;
  ogfWarehouseName: string;
}

const REQUIRED_ENV_KEYS = [
  'BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ADMIN_IDS',
  'CRON_SECRET',
] as const;

let cachedConfig: AppConfig | null = null;

/**
 * Разбирает и валидирует переменные окружения.
 * Если отсутствует хотя бы одна обязательная переменная или формат некорректен,
 * выбрасывает понятную ошибку.
 */
export function parseConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const missing: string[] = [];

  for (const key of REQUIRED_ENV_KEYS) {
    const value = env[key]?.trim();
    if (!value) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Отсутствуют обязательные переменные окружения: ${missing.join(', ')}`,
    );
  }

  const botToken = env.BOT_TOKEN!.trim();
  const telegramWebhookSecret = env.TELEGRAM_WEBHOOK_SECRET!.trim();
  const supabaseUrl = env.SUPABASE_URL!.trim();
  const supabaseServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY!.trim();
  const adminIdsRaw = env.ADMIN_IDS!.trim();
  const cronSecret = env.CRON_SECRET!.trim();

  // Проверяем корректность URL Supabase
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error(
      'Переменная SUPABASE_URL должна содержать корректный URL (например, https://xyz.supabase.co).',
    );
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      'Переменная SUPABASE_URL должна использовать протокол http или https.',
    );
  }

  if (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') {
    throw new Error(
      'Переменная SUPABASE_URL должна содержать только базовый URL проекта без пути (например, https://xyz.supabase.co, без /rest/v1 и без ссылки на dashboard).',
    );
  }

  const normalizedSupabaseUrl = parsedUrl.origin;

  // Разбираем список Telegram ID администраторов через запятую
  const parts = adminIdsRaw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    throw new Error(
      'Переменная ADMIN_IDS должна содержать хотя бы один числовой Telegram ID.',
    );
  }

  const adminIds: number[] = [];
  const seen = new Set<number>();

  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new Error(
        `Некорректный Telegram ID в ADMIN_IDS: "${part}". Укажите положительные целые числа через запятую.`,
      );
    }
    const id = Number(part);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(
        `Некорректный Telegram ID в ADMIN_IDS: "${part}". Значение вне допустимого диапазона.`,
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      adminIds.push(id);
    }
  }

  const showPrices = env.SHOW_PRICES?.trim().toLowerCase() === 'true';
  const ogfWarehouseName =
    env.OGF_WAREHOUSE_NAME?.trim() || 'Отделение ОГФ';

  return {
    botToken,
    telegramWebhookSecret,
    supabaseUrl: normalizedSupabaseUrl,
    supabaseServiceRoleKey,
    adminIds,
    adminIdSet: seen,
    cronSecret,
    showPrices,
    ogfWarehouseName,
  };
}

/**
 * Возвращает провалидированную конфигурацию из process.env с кешированием на время жизни инстанса.
 */
export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = parseConfig(process.env);
  }
  return cachedConfig;
}

/**
 * Сбрасывает кеш конфигурации (удобно для модульных тестов).
 */
export function resetConfigCache(): void {
  cachedConfig = null;
}

/**
 * Сравнивает две строки за постоянное время для защиты от атак по времени
 * при проверке webhook-секретов и CRON_SECRET.
 */
export function timingSafeEqualStrings(
  actual: string | undefined,
  expected: string,
): boolean {
  if (typeof actual !== 'string') {
    return false;
  }

  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
