import { Keyboard } from 'grammy';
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
 * Дополнительные команды для администраторов из ADMIN_IDS.
 */
export const ADMIN_EXTRA_COMMANDS: readonly BotCommand[] = [
  { command: 'pending', description: 'Заявки на доступ' },
  { command: 'users', description: 'Одобренные пользователи' },
  { command: 'block', description: 'Заблокировать пользователя по ID' },
  { command: 'unblock', description: 'Разблокировать пользователя по ID' },
  { command: 'setdays', description: 'Порог сроков годности (7–365 дн.)' },
  { command: 'digest_test', description: 'Тест утренней рассылки для админа' },
  { command: 'undo', description: 'Откатить остатки к резервной копии' },
  { command: 'refresh', description: 'Обновить оформление и команды бота' },
];

/**
 * Полный список команд для администраторов.
 */
export const ADMIN_COMMANDS: readonly BotCommand[] = [
  ...USER_COMMANDS,
  ...ADMIN_EXTRA_COMMANDS,
];

/**
 * Подписи кнопок постоянной клавиатуры.
 */
export const KEYBOARD_BUTTONS = {
  search: '🔍 Поиск',
  expiring: '⏰ Скоро истекают',
} as const;

/**
 * Создаёт постоянную reply-клавиатуру из одной строки (две кнопки) для одобренных пользователей.
 */
export function createMainKeyboard(): Keyboard {
  return new Keyboard()
    .text(KEYBOARD_BUTTONS.search)
    .text(KEYBOARD_BUTTONS.expiring)
    .resized()
    .persistent();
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
 */
export function buildHelpText(isAdmin: boolean): string {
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

  if (isAdmin) {
    lines.push(
      '',
      'Команды администратора:',
      '• /pending — список ожидающих заявок',
      '• /users — список одобренных пользователей',
      '• /block ID — заблокировать пользователя по Telegram ID',
      '• /unblock ID — разблокировать и одобрить пользователя по Telegram ID',
      '• /setdays N — задать порог сроков годности (от 7 до 365 дней)',
      '• /digest_test — отправить тестовый отчёт рассылки только себе',
      '• /undo — откатить остатки к резервной копии (повторно — вернуть обратно)',
      '• /refresh — принудительно обновить описание, команды и логотип бота',
      '• Загрузка остатков — отправьте боту файл .csv или .json (до 20 МБ; подпись force для принудительной замены)',
    );
  }

  return lines.join('\n');
}
