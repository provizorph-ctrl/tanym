# Telegram-бот-справочник для аптеки «Аптека ОДБ» (Vercel + Supabase)

Каркас Telegram-бота на TypeScript (grammY, `@supabase/supabase-js`), работающего на Vercel и хранящего данные в Supabase (Postgres). Включает систему контроля доступа, постоянную клавиатуру, подписку на утреннюю рассылку и автоматическую настройку профиля и webhook при production-деплое на Vercel.

## Структура проекта

- `api/bot.ts` — webhook Telegram (`/api/bot`) с проверкой `X-Telegram-Bot-Api-Secret-Token`
- `api/cron/digest.ts` — заглушка утренней рассылки (`/api/cron/digest`) с проверкой `CRON_SECRET`
- `scripts/setup-bot.ts` — скрипт автонастройки бота при сборке на Vercel (`postbuild`)
- `scripts/dev-server.ts` — единый HTTP-обработчик для Vercel и локального запуска
- `lib/config.ts` — загрузка и валидация переменных окружения
- `lib/db.ts` — серверный клиент Supabase (`service_role`) и запросы к `bot_users`, `meta`, `subscribers`
- `lib/access.ts` — система доступа (заявки `pending`/`approved`/`blocked`, кнопки и команды админа)
- `lib/botLogo.ts` — генерация SVG-логотипа аптеки 640×640 и конвертация в PNG через `sharp`
- `lib/botProfile.ts` — тексты профиля, списки команд, справка и постоянная клавиатура
- `lib/botSetup.ts` — общая логика настройки Telegram Bot API и кеширования `profile_hash`
- `supabase/schema.sql` — SQL-схема таблиц, индексов и RLS для Supabase
- `vercel.json` — расписание Cron (03:00 UTC ежедневно = 08:00 по времени Казахстана)
- `.env.example` — шаблон переменных окружения

---

## Пошаговая настройка и деплой

### Шаг 1. Создание проекта в Supabase

1. Перейдите на [supabase.com](https://supabase.com/) и создайте новый проект (**New Project**).
2. Откройте **Project Settings → API** и скопируйте:
   - **Project URL** (`SUPABASE_URL`)
   - **service_role** secret key (`SUPABASE_SERVICE_ROLE_KEY`) — используется только на сервере.

### Шаг 2. Выполнение `schema.sql` в SQL Editor

1. В Supabase откройте **SQL Editor → New query**.
2. Вставьте содержимое файла `supabase/schema.sql` и нажмите **Run**.
3. Убедитесь, что созданы таблицы `stock`, `meta`, `subscribers` и `bot_users` с включённым RLS.

### Шаг 3. Загрузка кода на GitHub

```bash
git init
git add .
git commit -m "Initial pharmacy bot"
git branch -M main
git remote add origin https://github.com/<ВАШ_ЛОГИН>/<ВАШ_РЕПОЗИТОРИЙ>.git
git push -u origin main
```

### Шаг 4. Импорт репозитория в Vercel

1. На [vercel.com](https://vercel.com/) нажмите **Add New… → Project** и выберите репозиторий GitHub.
2. Запустите первый деплой.

### Шаг 5. Добавление переменных окружения в Vercel

В проекте Vercel перейдите в **Settings → Environment Variables** и добавьте переменные:

| Переменная | Обязательная | Откуда взять / как задать |
| --- | --- | --- |
| `BOT_TOKEN` | Да | Токен от `@BotFather` в Telegram |
| `TELEGRAM_WEBHOOK_SECRET` | Да | Случайная строка для заголовка webhook |
| `SUPABASE_URL` | Да | Project URL из Supabase (**Settings → API**) |
| `SUPABASE_SERVICE_ROLE_KEY` | Да | Ключ `service_role` из Supabase (**Settings → API**) |
| `ADMIN_IDS` | Да | Telegram ID администраторов через запятую |
| `CRON_SECRET` | Да | Случайная строка для защиты `/api/cron/digest` |
| `PUBLIC_URL` | Нет | Кастомный домен бота (если не задан, берётся системная переменная `VERCEL_PROJECT_PRODUCTION_URL`) |

После добавления переменных сделайте **Redeploy** в Vercel (вкладке **Deployments**), чтобы сработала автонастройка.

---

## Автоматическое оформление бота при деплое

После каждой сборки (`npm run build`) автоматически запускается `postbuild`-скрипт `scripts/setup-bot.ts`:

1. **Только production:** скрипт срабатывает только при `VERCEL_ENV="production"`. На preview-деплоях и при локальной сборке он завершается без изменений, чтобы тестовые ветки не перехватывали webhook.
2. **Не ломает сборку:** все ошибки перехватываются и пишутся в лог сборки, скрипт всегда завершается с кодом `0`.
3. **Webhook при каждом production-деплое:** вызывается `setWebhook` на `https://<домен>/api/bot` с `TELEGRAM_WEBHOOK_SECRET` и `allowed_updates: ["message", "callback_query"]`.
4. **Кеширование профиля через `profile_hash`:** описание, короткое описание, списки команд (обычные и расширенные для админов из `ADMIN_IDS`), кнопка меню, сгенерированный логотип 640×640 и имя бота (если задано в `lib/botProfile.ts`) обновляются только при изменении хэша `profile_hash` в таблице `meta`. Если Supabase недоступен во время сборки, все шаги выполняются без проверки хэша.

### Где смотреть результат автонастройки в Vercel

1. Откройте **Deployments** в панели Vercel и выберите последний **Production**-деплой.
2. Откройте раздел **Building** (логи сборки) и найдите строки с префиксом `[setup-bot]`:
   - при первом или изменённом деплое там будут статусы каждого шага (`setWebhook: ok`, `setMyDescription: ok`, `setMyProfilePhoto: ok` и т.д.);
   - при повторном деплое без изменений профиля — сообщение `Профиль бота не изменился ..., шаги b–g пропущены.`.

### Принудительное обновление оформления командой `/refresh`

Если нужно принудительно обновить описание, команды, кнопку меню, логотип и имя бота (игнорируя `profile_hash` в `meta`), отправьте боту от лица администратора из `ADMIN_IDS` команду:

```text
/refresh
```

Бот выполнит все шаги оформления заново, обновит `profile_hash` в `meta` и пришлёт отчёт со статусом (`ok` или текстом ошибки) по каждому шагу.

---

## Ручная установка Webhook (на случай отладки)

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<VERCEL_DOMAIN>/api/bot",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message", "callback_query"]
  }'
```
