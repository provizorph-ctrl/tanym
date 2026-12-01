import { Api } from 'grammy';
import {
  setupWebhook,
  syncBotProfile,
  type BotSetupApi,
} from '../lib/botSetup';
import { getConfig } from '../lib/config';

/**
 * Скрипт автоматической настройки бота при сборке на Vercel (postbuild).
 * Работает только при VERCEL_ENV === "production" и никогда не ломает деплой (код выхода всегда 0).
 */
async function main(): Promise<void> {
  if (process.env.VERCEL_ENV !== 'production') {
    console.log(
      `[setup-bot] Пропускаем настройку бота: VERCEL_ENV="${process.env.VERCEL_ENV ?? ''}" (требуется "production").`,
    );
    return;
  }

  let config;
  try {
    config = getConfig();
  } catch (error) {
    console.error('[setup-bot] Ошибка чтения конфигурации:', error);
    return;
  }

  const api = new Api(config.botToken) as unknown as BotSetupApi;
  const rawDomain =
    process.env.PUBLIC_URL?.trim() ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();

  // Шаг a: установка webhook выполняется при каждом production-деплое
  try {
    const webhookResult = await setupWebhook(api, config, rawDomain);
    if (webhookResult.ok) {
      console.log(
        `[setup-bot] ${webhookResult.step}: ok (${webhookResult.detail})`,
      );
    } else {
      console.error(
        `[setup-bot] ${webhookResult.step}: ошибка — ${webhookResult.detail}`,
      );
    }
  } catch (error) {
    console.error('[setup-bot] Непредвиденная ошибка setWebhook:', error);
  }

  // Шаги b–g: обновление профиля, команд и логотипа (только при изменении profile_hash)
  try {
    const report = await syncBotProfile({
      force: false,
      deps: { api, config },
    });

    if (report.skipped) {
      console.log(
        `[setup-bot] Профиль бота не изменился (profile_hash=${report.hash.slice(0, 12)}...), шаги b–g пропущены.`,
      );
      return;
    }

    for (const item of report.results) {
      if (item.ok) {
        const extra = item.detail ? ` (${item.detail})` : '';
        console.log(`[setup-bot] ${item.step}: ok${extra}`);
      } else {
        console.error(
          `[setup-bot] ${item.step}: ошибка — ${item.detail ?? 'неизвестно'}`,
        );
      }
    }

    console.log(
      report.hashUpdated
        ? `[setup-bot] Хэш профиля сохранён в meta (${report.hash.slice(0, 12)}...).`
        : '[setup-bot] Хэш профиля не сохранён в meta.',
    );
  } catch (error) {
    console.error('[setup-bot] Непредвиденная ошибка синхронизации профиля:', error);
  }
}

main()
  .catch((error) => {
    console.error('[setup-bot] Критическая ошибка:', error);
  })
  .finally(() => {
    process.exitCode = 0;
  });
