import { InlineKeyboard, Keyboard } from 'grammy';
import type { BotCommand } from 'grammy/types';

/**
 * Профиль и тексты бота «Аптека ОДБ».
 */
export interface BotProfileConfig {
  /** Необязательное имя бота (setMyName вызывается только если задано). */
  botName?: string;
  /** Описание бота (до 512 символов). */
  description: string;
  /** Короткое описание бота (до 120 символов). */
  shortDescription: string;
}

export const BOT_PROFILE: BotProfileConfig = {
  botName: 'Аптека ОДБ — Справочник',
  description: [
    'Справочник «Аптека ОДБ» по актуальным остаткам и срокам годности препаратов.',
    '',
    'Что умеет бот:',
    '• поиск препарата по названию и остатки по сериям;',
    '• утренний список препаратов с истекающим сроком годности.',
    '',
    'Доступ только для сотрудников аптеки: при первом запуске отправьте заявку администратору.',
  ].join('\n'),
  shortDescription:
    'Справочник «Аптека ОДБ»: поиск препаратов, остатки по сериям и контроль сроков годности.',
};

/**
 * Команды меню для всех одобренных пользователей.
 */
export const USER_COMMANDS: readonly BotCommand[] = [
  { command: 'start', description: 'Приветствие и главное меню' },
  { command: 'expiring', description: 'Препараты с истекающим сроком' },
  { command: 'help', description: 'Справка по работе с ботом' },
  { command: 'subscribe', description: 'Подписка на утреннюю рассылку' },
  { command: 'unsubscribe', description: 'Отписка от утренней рассылки' },
];

/**
 * Дополнительные команды для пользователей с доступом к модулю ОГФ.
 */
export const OGF_USER_EXTRA_COMMANDS: readonly BotCommand[] = [
  { command: 'ogf_subscribe', description: 'Подписка на сводку ОГФ' },
  { command: 'ogf_unsubscribe', description: 'Отписка от сводки ОГФ' },
];

/**
 * Полный список команд для одобренных пользователей с доступом к ОГФ.
 */
export const OGF_USER_COMMANDS: readonly BotCommand[] = [
  ...USER_COMMANDS,
  ...OGF_USER_EXTRA_COMMANDS,
];

/**
 * Дополнительные команды для администраторов из ADMIN_IDS.
 */
export const ADMIN_EXTRA_COMMANDS: readonly BotCommand[] = [
  { command: 'pending', description: 'Заявки на доступ' },
  { command: 'users', description: 'Одобренные пользователи' },
  { command: 'block', description: 'Заблокировать пользователя по ID' },
  { command: 'unblock', description: 'Разблокировать пользователя по ID' },
  { command: 'setdays', description: 'Порог сроков годности (7–365 дн.)' },
  { command: 'digest_test', description: 'Тест утренней рассылки для админа' },
  { command: 'ogf_grant', description: 'Выдать доступ к ОГФ по ID' },
  { command: 'ogf_revoke', description: 'Отозвать доступ к ОГФ по ID' },
  { command: 'ogf_money_grant', description: 'Открыть денежные суммы ОГФ по ID' },
  { command: 'ogf_money_revoke', description: 'Скрыть денежные суммы ОГФ по ID' },
  { command: 'ogf_set', description: 'Изменить параметр аномалий ОГФ' },
  { command: 'ogf_params', description: 'Показать параметры аномалий ОГФ' },
  { command: 'ogf_days', description: 'Порог «Скоро закончится» ОГФ (1–90 дн.)' },
  { command: 'ogf_summary', description: 'Сводка ОГФ за дату или последняя' },
  { command: 'ogf_reports', description: 'Список загруженных отчётов ОГФ' },
  { command: 'ogf_delete', description: 'Удалить отчёт ОГФ по номеру' },
  { command: 'undo', description: 'Откатить остатки к резервной копии' },
  { command: 'refresh', description: 'Обновить оформление и команды бота' },
];

/**
 * Полный список команд для администраторов.
 */
export const ADMIN_COMMANDS: readonly BotCommand[] = [
  ...USER_COMMANDS,
  ...OGF_USER_EXTRA_COMMANDS,
  ...ADMIN_EXTRA_COMMANDS,
];

/**
 * Подписи кнопок актуальной постоянной клавиатуры.
 */
export const KEYBOARD_BUTTONS = {
  search: '🔍 Поиск',
  expiring: '⏰ Скоро истекают',
  ogf: '🏥 ОГФ',
} as const;

/**
 * Устаревшие подписи кнопок, которые могут оставаться в кеше Telegram у пользователей.
 */
export const LEGACY_KEYBOARD_BUTTONS = {
  subscribe: '🔔 Подписка',
  help: 'ℹ️ Помощь',
} as const;

/**
 * Допустимые действия при нажатии кнопок постоянной клавиатуры.
 */
export type KeyboardButtonAction =
  | 'search'
  | 'expiring'
  | 'subscribe'
  | 'help'
  | 'ogf';

const BUTTON_LABELS_TO_ACTION: Record<string, KeyboardButtonAction> = {
  поиск: 'search',
  'скоро истекают': 'expiring',
  подписка: 'subscribe',
  помощь: 'help',
  огф: 'ogf',
};

// Ведущий эмодзи/пиктограмма (без ASCII-цифр) с возможными селекторами вариантов и ZWJ-цепочками
const EMOJI_PREFIX_RE =
  /^(?:[\u2139\u231A-\u23FF\u2600-\u27BF]|\p{Extended_Pictographic})(?:[\uFE0E\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]|[\u2600-\u27BF]|\p{Extended_Pictographic})*/u;

/**
 * Определяет действие кнопки клавиатуры (актуальной или устаревшей) по тексту сообщения.
 * Сообщения, начинающиеся с эмодзи и совпадающие с названиями кнопок,
 * распознаются как нажатие кнопки и не должны попадать в поисковый запрос.
 */
export function matchKeyboardButtonAction(
  text: string | undefined,
): KeyboardButtonAction | null {
  if (!text) {
    return null;
  }

  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  // Быстрая проверка точного совпадения с актуальными и устаревшими кнопками
  if (trimmed === KEYBOARD_BUTTONS.search) {
    return 'search';
  }
  if (trimmed === KEYBOARD_BUTTONS.expiring) {
    return 'expiring';
  }
  if (trimmed === KEYBOARD_BUTTONS.ogf) {
    return 'ogf';
  }
  if (trimmed === LEGACY_KEYBOARD_BUTTONS.subscribe) {
    return 'subscribe';
  }
  if (trimmed === LEGACY_KEYBOARD_BUTTONS.help) {
    return 'help';
  }

  // Если сообщение начинается с эмодзи — проверяем совпадение оставшегося текста с названием кнопки
  const emojiMatch = EMOJI_PREFIX_RE.exec(trimmed);
  if (!emojiMatch) {
    return null;
  }

  const label = trimmed
    .slice(emojiMatch[0].length)
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

  return BUTTON_LABELS_TO_ACTION[label] ?? null;
}

/**
 * Создаёт постоянную reply-клавиатуру для одобренных пользователей.
 * Кнопка «🏥 ОГФ» показывается только при наличии доступа к модулю ОГФ.
 */
export function createMainKeyboard(includeOgf = false): Keyboard {
  const kb = new Keyboard()
    .text(KEYBOARD_BUTTONS.search)
    .text(KEYBOARD_BUTTONS.expiring);

  if (includeOgf) {
    kb.row().text(KEYBOARD_BUTTONS.ogf);
  }

  return kb.resized().persistent();
}

/**
 * Создаёт обновлённое инлайн-меню раздела «🏥 ОГФ» вокруг аномалий и анализа расхода.
 */
export function createOgfMenuInlineKeyboard(
  isOgfSubscribed = false,
): InlineKeyboard {
  const subLabel = isOgfSubscribed
    ? '🔔 Сводка ОГФ: вкл'
    : '🔔 Сводка ОГФ: выкл';
  return new InlineKeyboard()
    .text('🚨 Аномалии', 'ogf:menu:anomalies')
    .text('📈 Динамика', 'ogf:menu:dynamics')
    .row()
    .text('💰 Деньги и ABC', 'ogf:menu:money')
    .text('📄 Отчёт Excel', 'ogf:menu:excel')
    .row()
    .text('🔍 Остаток ОГФ', 'ogf:menu:search')
    .text('📊 Позиция', 'ogf:menu:stats')
    .row()
    .text(subLabel, 'ogf:menu:sub');
}

/**
 * Приветственный текст для команды /start.
 */
export function buildStartText(): string {
  return [
    'Здравствуйте! Это бот-справочник «Аптека ОДБ».',
    '',
    'Возможности бота:',
    '• поиск препаратов и остатков по сериям;',
    '• контроль препаратов с истекающим сроком годности;',
    '• утренняя рассылка уведомлений по подписке.',
    '',
    'Чтобы найти препарат, просто напишите название препарата в чат или выберите нужный раздел на клавиатуре ниже.',
  ].join('\n');
}

/**
 * Текст справки для команды /help.
 * Раздел ОГФ показывается только пользователям с доступом к ОГФ и администраторам.
 */
export function buildHelpText(isAdmin: boolean, hasOgfAccess = isAdmin): string {
  const lines = [
    'Справка по работе с ботом «Аптека ОДБ»',
    '',
    'Поиск препаратов:',
    '• Просто отправьте текстовое сообщение (от 2 символов) или нажмите «🔍 Поиск».',
    '• Искать можно по названию, номеру серии или коду из 1С.',
    '• Примеры запросов:',
    '  — парацетамол (по названию)',
    '  — амоксициллин 500 (несколько слов)',
    '  — В4004 (по номеру серии)',
    '  — 00000048855 (по точному коду)',
    '',
    'Остальные разделы:',
    '• Истекающие сроки — кнопка «⏰ Скоро истекают» или команда /expiring.',
    '• Утренняя рассылка — команды /subscribe и /unsubscribe.',
    '• Проверка работы — /ping.',
  ];

  if (hasOgfAccess) {
    lines.push(
      '• Склад ОГФ — кнопка «🏥 ОГФ» (аномалии, динамика и деньги ОГФ, остаток ОГФ, статистика позиции и отчёт Excel).',
      '• Сводка ОГФ — кнопка в меню ОГФ или команды /ogf_subscribe и /ogf_unsubscribe.',
    );
  }

  if (isAdmin) {
    lines.push(
      '',
      'Команды администратора:',
      '• /pending — список ожидающих заявок',
      '• /users — список одобренных пользователей',
      '• /block ID — заблокировать пользователя по Telegram ID',
      '• /unblock ID — разблокировать и одобрить пользователя по Telegram ID',
      '• /ogf_grant ID — выдать доступ к модулю ОГФ',
      '• /ogf_revoke ID — отозвать доступ к модулю ОГФ',
      '• /ogf_money_grant ID — открыть денежные суммы ОГФ пользователю',
      '• /ogf_money_revoke ID — скрыть денежные суммы ОГФ у пользователя',
      '• /ogf_params — показать пороги аномалий ОГФ',
      '• /ogf_set параметр значение — изменить порог аномалий ОГФ',
      '• /ogf_days N — задать порог «Скоро закончится» ОГФ (от 1 до 90 дней)',
      '• /ogf_summary [ДД.ММ.ГГГГ] — сводка ОГФ за дату или по последнему отчёту',
      '• /ogf_reports — список загруженных отчётов ОГФ',
      '• /ogf_delete N — удалить отчёт ОГФ по номеру (с подтверждением)',
      '• /setdays N — задать порог сроков годности (от 7 до 365 дней)',
      '• /digest_test — отправить тестовый отчёт рассылки только себе',
      '• /undo — откатить остатки к резервной копии (повторно — вернуть обратно)',
      '• /refresh — принудительно обновить описание, команды и логотип бота',
      '• Загрузка остатков — файл .csv или .json (до 20 МБ; подпись force для принудительной замены)',
      '• Загрузка ведомости ОГФ — файл .xlsx из 1С (до 20 МБ; подпись force при пересечении периодов, push для повторной рассылки сводки)',
    );
  }

  return lines.join('\n');
}
