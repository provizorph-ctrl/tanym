import crypto from 'node:crypto';
import { Api, InputFile } from 'grammy';
import type { BotCommand, ChatAdministratorRights, MenuButton } from 'grammy/types';
import { getBotLogoSvg, renderBotLogoJpeg, renderBotLogoPng } from './botLogo';
import {
  ADMIN_COMMANDS,
  BOT_PROFILE,
  OGF_USER_COMMANDS,
  USER_COMMANDS,
  type BotProfileConfig,
} from './botProfile';
import { getConfig, type AppConfig } from './config';
import { getMetaValue, listOgfAccessUserIds, setMetaValue } from './db';

export const PROFILE_HASH_META_KEY = 'profile_hash';

/**
 * Результат выполнения одного шага автонастройки бота.
 */
export interface SetupStepResult {
  step: string;
  ok: boolean;
  detail?: string;
}

/**
 * Итоговый отчёт синхронизации профиля (шаги b–g).
 */
export interface ProfileSyncReport {
  skipped: boolean;
  hash: string;
  hashUpdated: boolean;
  results: SetupStepResult[];
}

/**
 * Минимальный интерфейс Telegram Bot API для настройки профиля и webhook.
 */
export interface BotSetupApi {
  setWebhook(
    url: string,
    other?: {
      secret_token?: string;
      allowed_updates?: readonly string[];
    },
  ): Promise<true>;
  setMyDescription(description: string): Promise<true>;
  setMyShortDescription(shortDescription: string): Promise<true>;
  setMyCommands(
    commands: readonly BotCommand[],
    other?: {
      scope?:
        | { type: 'default' }
        | { type: 'chat'; chat_id: number };
    },
  ): Promise<true>;
  deleteMyCommands?(other?: {
    scope?:
      | { type: 'default' }
      | { type: 'chat'; chat_id: number };
  }): Promise<true>;
  setChatMenuButton(other?: {
    menu_button?: MenuButton;
  }): Promise<true>;
  setMyProfilePhoto(photo: {
    type: 'static';
    photo: InputFile;
  }): Promise<true>;
  setMyName(name: string): Promise<true>;
}

/**
 * Зависимости модуля настройки (для модульных тестов и инъекции).
 */
export interface BotSetupDeps {
  api?: BotSetupApi;
  config?: AppConfig;
  profile?: BotProfileConfig;
  userCommands?: readonly BotCommand[];
  ogfUserCommands?: readonly BotCommand[];
  adminCommands?: readonly BotCommand[];
  logoSvg?: string;
  getMeta?: (key: string) => Promise<string | null>;
  setMeta?: (key: string, value: string) => Promise<void>;
  listOgfUserIds?: () => Promise<number[]>;
  renderLogoPng?: () => Promise<Buffer>;
  renderLogoJpeg?: (pngBuffer?: Buffer) => Promise<Buffer>;
}

/**
 * Нормализует домен или URL из PUBLIC_URL / VERCEL_PROJECT_PRODUCTION_URL.
 */
export function normalizePublicBaseUrl(
  rawUrl: string | undefined,
): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return null;
  }

  const withProtocol = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Вычисляет SHA-256 хэш от текстов профиля, списков команд и SVG-логотипа.
 */
export function computeProfileHash(params?: {
  profile?: BotProfileConfig;
  userCommands?: readonly BotCommand[];
  ogfUserCommands?: readonly BotCommand[];
  adminCommands?: readonly BotCommand[];
  logoSvg?: string;
}): string {
  const profile = params?.profile ?? BOT_PROFILE;
  const userCommands = params?.userCommands ?? USER_COMMANDS;
  const ogfUserCommands = params?.ogfUserCommands ?? OGF_USER_COMMANDS;
  const adminCommands = params?.adminCommands ?? ADMIN_COMMANDS;
  const logoSvg = params?.logoSvg ?? getBotLogoSvg();

  const payload = JSON.stringify({
    botName: profile.botName?.trim() || null,
    description: profile.description,
    shortDescription: profile.shortDescription,
    userCommands,
    ogfUserCommands,
    adminCommands,
    logoSvg,
  });

  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Шаг a: устанавливает webhook Telegram на адрес https://<домен>/api/bot.
 */
export async function setupWebhook(
  api: BotSetupApi,
  config: AppConfig,
  rawDomain: string | undefined,
): Promise<SetupStepResult> {
  const baseUrl = normalizePublicBaseUrl(rawDomain);
  if (!baseUrl) {
    return {
      step: 'setWebhook',
      ok: false,
      detail:
        'Не задан домен (PUBLIC_URL или VERCEL_PROJECT_PRODUCTION_URL).',
    };
  }

  const webhookUrl = `${baseUrl}/api/bot`;
  try {
    await api.setWebhook(webhookUrl, {
      secret_token: config.telegramWebhookSecret,
      allowed_updates: ['message', 'callback_query'],
    });
    return {
      step: 'setWebhook',
      ok: true,
      detail: webhookUrl,
    };
  } catch (error) {
    return {
      step: 'setWebhook',
      ok: false,
      detail: formatErrorMessage(error),
    };
  }
}

/**
 * Шаги b–g: обновляет описание, короткое описание, команды, меню, фото профиля и имя бота.
 * Если force=false и profile_hash в таблице meta совпадает, шаги пропускаются.
 */
export async function syncBotProfile(options?: {
  force?: boolean;
  deps?: BotSetupDeps;
}): Promise<ProfileSyncReport> {
  const force = options?.force ?? false;
  const deps = options?.deps ?? {};

  const config = deps.config ?? getConfig();
  const api: BotSetupApi =
    deps.api ?? (new Api(config.botToken) as unknown as BotSetupApi);
  const profile = deps.profile ?? BOT_PROFILE;
  const userCommands = deps.userCommands ?? USER_COMMANDS;
  const ogfUserCommands = deps.ogfUserCommands ?? OGF_USER_COMMANDS;
  const adminCommands = deps.adminCommands ?? ADMIN_COMMANDS;
  const logoSvg = deps.logoSvg ?? getBotLogoSvg();
  const getMeta = deps.getMeta ?? ((key) => getMetaValue(key));
  const setMeta = deps.setMeta ?? ((key, val) => setMetaValue(key, val));
  const fetchOgfUserIds =
    deps.listOgfUserIds ??
    (deps.getMeta ? async () => [] : () => listOgfAccessUserIds());
  const renderPng = deps.renderLogoPng ?? renderBotLogoPng;
  const renderJpeg = deps.renderLogoJpeg ?? renderBotLogoJpeg;

  const currentHash = computeProfileHash({
    profile,
    userCommands,
    ogfUserCommands,
    adminCommands,
    logoSvg,
  });

  if (!force) {
    try {
      const savedHash = await getMeta(PROFILE_HASH_META_KEY);
      if (savedHash === currentHash) {
        return {
          skipped: true,
          hash: currentHash,
          hashUpdated: false,
          results: [],
        };
      }
    } catch (error) {
      console.error(
        'Не удалось проверить profile_hash в Supabase, выполняем все шаги без проверки хэша:',
        error,
      );
    }
  }

  const results: SetupStepResult[] = [];
  let coreStepsOk = true;

  // Шаг b1: полное описание бота (до 512 символов)
  try {
    await api.setMyDescription(profile.description);
    results.push({ step: 'setMyDescription', ok: true });
  } catch (error) {
    coreStepsOk = false;
    results.push({
      step: 'setMyDescription',
      ok: false,
      detail: formatErrorMessage(error),
    });
  }

  // Шаг b2: короткое описание бота (до 120 символов)
  try {
    await api.setMyShortDescription(profile.shortDescription);
    results.push({ step: 'setMyShortDescription', ok: true });
  } catch (error) {
    coreStepsOk = false;
    results.push({
      step: 'setMyShortDescription',
      ok: false,
      detail: formatErrorMessage(error),
    });
  }

  // Шаг c: команды для всех пользователей
  try {
    await api.setMyCommands([...userCommands], { scope: { type: 'default' } });
    results.push({ step: 'setMyCommands (default)', ok: true });
  } catch (error) {
    coreStepsOk = false;
    results.push({
      step: 'setMyCommands (default)',
      ok: false,
      detail: formatErrorMessage(error),
    });
  }

  // Шаг d: расширенные команды отдельно для каждого администратора из ADMIN_IDS
  for (const adminId of config.adminIds) {
    try {
      await api.setMyCommands([...adminCommands], {
        scope: { type: 'chat', chat_id: adminId },
      });
      results.push({ step: `setMyCommands (admin ${adminId})`, ok: true });
    } catch (error) {
      const msg = formatErrorMessage(error);
      // Если админ ещё ни разу не запускал бота, Telegram возвращает "chat not found" —
      // это не должно блокировать сохранение profile_hash для остальных шагов.
      if (!/chat not found/i.test(msg)) {
        coreStepsOk = false;
      }
      results.push({
        step: `setMyCommands (admin ${adminId})`,
        ok: false,
        detail: msg,
      });
    }
  }

  // Шаг d2: команды ОГФ для одобренных пользователей с ogf_access = true
  try {
    const ogfUserIds = await fetchOgfUserIds();
    for (const ogfUserId of ogfUserIds) {
      if (config.adminIdSet.has(ogfUserId)) {
        continue;
      }
      try {
        await api.setMyCommands([...ogfUserCommands], {
          scope: { type: 'chat', chat_id: ogfUserId },
        });
        results.push({ step: `setMyCommands (ogf ${ogfUserId})`, ok: true });
      } catch (error) {
        const msg = formatErrorMessage(error);
        if (!/chat not found/i.test(msg)) {
          coreStepsOk = false;
        }
        results.push({
          step: `setMyCommands (ogf ${ogfUserId})`,
          ok: false,
          detail: msg,
        });
      }
    }
  } catch (error) {
    console.error('Ошибка чтения списка пользователей ОГФ для меню команд:', error);
  }

  // Шаг e: кнопка меню слева от поля ввода (тип commands)
  try {
    await api.setChatMenuButton({ menu_button: { type: 'commands' } });
    results.push({ step: 'setChatMenuButton', ok: true });
  } catch (error) {
    coreStepsOk = false;
    results.push({
      step: 'setChatMenuButton',
      ok: false,
      detail: formatErrorMessage(error),
    });
  }

  // Шаг f: фото профиля бота (SVG -> PNG через sharp, при необходимости fallback в JPEG)
  try {
    const pngBuffer = await renderPng();
    try {
      await api.setMyProfilePhoto({
        type: 'static',
        photo: new InputFile(pngBuffer, 'logo.png'),
      });
      results.push({ step: 'setMyProfilePhoto', ok: true, detail: 'PNG 640x640' });
    } catch (pngUploadError) {
      const errText = formatErrorMessage(pngUploadError);
      // Telegram Bot API для static profile photo в ряде случаев требует JPEG (.jpg)
      if (/jpg|jpeg|photo|format|ext|image/i.test(errText)) {
        const jpgBuffer = await renderJpeg(pngBuffer);
        await api.setMyProfilePhoto({
          type: 'static',
          photo: new InputFile(jpgBuffer, 'logo.jpg'),
        });
        results.push({
          step: 'setMyProfilePhoto',
          ok: true,
          detail: 'JPEG 640x640 (fallback)',
        });
      } else {
        throw pngUploadError;
      }
    }
  } catch (error) {
    coreStepsOk = false;
    results.push({
      step: 'setMyProfilePhoto',
      ok: false,
      detail: formatErrorMessage(error),
    });
  }

  // Шаг g: имя бота — меняется только если в lib/botProfile.ts задано botName
  if (profile.botName?.trim()) {
    try {
      await api.setMyName(profile.botName.trim());
      results.push({
        step: 'setMyName',
        ok: true,
        detail: profile.botName.trim(),
      });
    } catch (error) {
      coreStepsOk = false;
      results.push({
        step: 'setMyName',
        ok: false,
        detail: formatErrorMessage(error),
      });
    }
  } else {
    results.push({
      step: 'setMyName',
      ok: true,
      detail: 'пропущено (botName не задан)',
    });
  }

  let hashUpdated = false;
  if (coreStepsOk) {
    try {
      await setMeta(PROFILE_HASH_META_KEY, currentHash);
      hashUpdated = true;
    } catch (error) {
      console.error('Не удалось сохранить profile_hash в Supabase:', error);
    }
  }

  return {
    skipped: false,
    hash: currentHash,
    hashUpdated,
    results,
  };
}

/**
 * Форматирует текстовый отчёт для ответа команды /refresh.
 */
export function formatSyncReport(report: ProfileSyncReport): string {
  const lines = ['Обновление профиля бота:', ''];
  for (const item of report.results) {
    const status = item.ok ? 'ok' : `ошибка: ${item.detail ?? 'неизвестная ошибка'}`;
    const extra = item.ok && item.detail ? ` (${item.detail})` : '';
    lines.push(`• ${item.step}: ${status}${extra}`);
  }
  lines.push(
    '',
    report.hashUpdated
      ? 'Хэш профиля в meta обновлён.'
      : 'Хэш профиля в meta не обновлён (проверьте ошибки или подключение к Supabase).',
  );
  return lines.join('\n');
}

// Re-export unused type guard prevention
export type { ChatAdministratorRights };
