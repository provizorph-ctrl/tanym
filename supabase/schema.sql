-- Включаем расширение pg_trgm для нечёткого поиска по наименованиям
create extension if not exists pg_trgm;

-- Таблица остатков аптеки
create table if not exists stock (
  id bigserial primary key,
  nomenclature text not null,
  series text,
  expiry_date date,
  quantity numeric,
  amount numeric
);

-- Индекс GIN trigram для быстрого поиска по наименованию
create index if not exists idx_stock_nomenclature_trgm
  on stock using gin (nomenclature gin_trgm_ops);

-- Обычный индекс по сроку годности
create index if not exists idx_stock_expiry_date
  on stock (expiry_date);

-- Таблица метаданных (например, время последней загрузки остатков)
create table if not exists meta (
  key text primary key,
  value text
);

-- Таблица подписчиков утренней рассылки
create table if not exists subscribers (
  telegram_id bigint primary key
);

-- Таблица пользователей бота и заявок на доступ
create table if not exists bot_users (
  telegram_id bigint primary key,
  first_name text,
  username text,
  status text not null check (status in ('pending', 'approved', 'blocked')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by bigint,
  last_admin_notified_at timestamptz
);

-- Включаем Row Level Security (RLS) на всех таблицах без публичных политик.
-- Доступ с сервера осуществляется только через service_role ключ, который обходит RLS.
alter table stock enable row level security;
alter table meta enable row level security;
alter table subscribers enable row level security;
alter table bot_users enable row level security;
