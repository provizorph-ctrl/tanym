# Telegram-бот-справочник для аптеки (Vercel + Supabase)

Каркас Telegram-бота на TypeScript (Node 20, grammY, `@supabase/supabase-js`), работающего через Vercel Serverless Functions и хранящего данные в Supabase (Postgres). Включает систему контроля доступа с одобрением заявок администратором и заглушку ежедневной утренней рассылки через Vercel Cron.

## Структура проекта

- `api/bot.ts` — webhook Telegram (`/api/bot`) с проверкой `X-Telegram-Bot-Api-Secret-Token`
- `api/cron/digest.ts` — заглушка утренней рассылки (`/api/cron/digest`) с проверкой `CRON_SECRET`
- `lib/config.ts` — загрузка и валидация переменных окружения
- `lib/db.ts` — серверный клиент Supabase (`service_role`) и запросы к `bot_users`
- `lib/access.ts` — система доступа (заявки `pending`/`approved`/`blocked`, кнопки и команды админа)
- `supabase/schema.sql` — SQL-схема таблиц, индексов и RLS для Supabase
- `vercel.json` — расписание Cron (03:00 UTC ежедневно = 08:00 по времени Казахстана)
- `.env.example` — шаблон переменных окружения

---

## Пошаговая настройка и деплой

### Шаг 1. Создание проекта в Supabase

1. Перейдите на [supabase.com](https://supabase.com/) и войдите в аккаунт.
2. Нажмите **New Project**, выберите организацию, укажите название проекта, надёжный пароль базы данных и ближайший регион.
3. Дождитесь завершения создания проекта.
4. Откройте **Project Settings → API** и скопируйте два значения (они понадобятся на шаге 5):
   - **Project URL** (`SUPABASE_URL`)
   - **service_role** secret key (`SUPABASE_SERVICE_ROLE_KEY`). Никому не передавайте этот ключ и не используйте его в браузерном коде.

### Шаг 2. Выполнение `schema.sql` в SQL Editor

1. В левом меню Supabase откройте **SQL Editor** и нажмите **New query**.
2. Скопируйте всё содержимое файла `supabase/schema.sql` и вставьте в редактор.
3. Нажмите **Run** (или `Ctrl+Enter` / `Cmd+Enter`).
4. Убедитесь, что запрос завершился успешно (`Success. No rows returned`), а в разделе **Table Editor** появились таблицы `stock`, `meta`, `subscribers` и `bot_users` с включённым RLS.

### Шаг 3. Загрузка кода на GitHub

1. Создайте новый пустой репозиторий на [github.com](https://github.com/).
2. В корне проекта выполните команды:

```bash
git init
git add .
git commit -m "Initial pharmacy bot skeleton"
git branch -M main
git remote add origin https://github.com/<ВАШ_ЛОГИН>/<ВАШ_РЕПОЗИТОРИЙ>.git
git push -u origin main
```

### Шаг 4. Импорт репозитория в Vercel

1. Перейдите на [vercel.com](https://vercel.com/) и нажмите **Add New… → Project**.
2. Подключите GitHub-аккаунт и выберите созданный репозиторий.
3. Оставьте настройки сборки по умолчанию (Framework Preset: **Other**).
4. Нажмите **Deploy** (первый деплой можно сделать до добавления переменных, либо сразу добавить переменные перед деплоем — см. шаг 5).

### Шаг 5. Добавление переменных окружения в Vercel

В проекте Vercel перейдите в **Settings → Environment Variables** и добавьте все обязательные переменные:

| Переменная | Откуда взять / как задать |
| --- | --- |
| `BOT_TOKEN` | Токен от `@BotFather` в Telegram |
| `TELEGRAM_WEBHOOK_SECRET` | Придумайте случайную строку (например, `openssl rand -hex 32`) |
| `SUPABASE_URL` | Project URL из Supabase (**Settings → API**) |
| `SUPABASE_SERVICE_ROLE_KEY` | Ключ `service_role` из Supabase (**Settings → API**) |
| `ADMIN_IDS` | Ваш Telegram ID (или несколько ID через запятую, узнать можно у `@userinfobot`) |
| `CRON_SECRET` | Придумайте случайную строку для защиты `/api/cron/digest` (Vercel автоматически передаёт её в заголовке `Authorization: Bearer <CRON_SECRET>`) |

После добавления или изменения переменных выполните **Redeploy** последнего деплоя во вкладке **Deployments**, чтобы новые значения применились.

### Шаг 6. Установка Webhook в Telegram с `secret_token`

Подставьте свои значения `<BOT_TOKEN>`, `<VERCEL_DOMAIN>` (например, `my-pharmacy-bot.vercel.app`) и `<TELEGRAM_WEBHOOK_SECRET>`, затем выполните `curl`:

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<VERCEL_DOMAIN>/api/bot",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>"
  }'
```

В ответ Telegram должен вернуть:

```json
{"ok":true,"result":true,"description":"Webhook was set"}
```

Проверить текущий статус webhook можно командой:

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo"
```

---

## Проверка работы после настройки

1. Откройте своего бота в Telegram с аккаунта из `ADMIN_IDS` и отправьте `/start` и `/ping` — бот должен ответить приветствием со справкой и сообщением `бот работает`.
2. Откройте бота с другого аккаунта и отправьте `/start` — пользователь получит сообщение `Заявка отправлена администратору.`, а администратору придёт заявка с кнопками **Одобрить** и **Отклонить**.
3. Протестируйте админские команды: `/users`, `/pending`, `/block <ID>`, `/unblock <ID>`.
4. Проверьте работу Cron-заглушки:

```bash
curl -H "Authorization: Bearer <CRON_SECRET>" "https://<VERCEL_DOMAIN>/api/cron/digest"
```

Ожидаемый ответ: `{"ok":true,"message":"Заглушка утренней рассылки выполнена"}`.
