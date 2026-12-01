-- Включаем расширение pg_trgm для нечёткого поиска по наименованиям
create extension if not exists pg_trgm;

-- Таблица остатков аптеки
create table if not exists stock (
  id bigserial primary key,
  code text,
  nomenclature text not null,
  series text,
  expiry_date date,
  quantity numeric,
  amount numeric
);

-- Миграция для существующих таблиц stock без колонки code
alter table stock add column if not exists code text;

-- Резервная копия таблицы остатков (используется для команды /undo)
create table if not exists stock_backup (
  id bigserial primary key,
  code text,
  nomenclature text not null,
  series text,
  expiry_date date,
  quantity numeric,
  amount numeric
);

alter table stock_backup add column if not exists code text;

-- Индекс GIN trigram для быстрого поиска по наименованию
create index if not exists idx_stock_nomenclature_trgm
  on stock using gin (nomenclature gin_trgm_ops);

-- Индекс по коду позиции (для быстрого открытия карточки и точного совпадения кода)
create index if not exists idx_stock_code
  on stock (code);

-- Обычный индекс по сроку годности
create index if not exists idx_stock_expiry_date
  on stock (expiry_date);

-- Таблица метаданных (время последней загрузки остатков, профиль бота и др.)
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

-- Таблица состояния последнего поискового запроса пользователя
create table if not exists user_state (
  telegram_id bigint primary key,
  last_query text,
  last_page integer not null default 1,
  updated_at timestamptz not null default now()
);

alter table user_state add column if not exists last_page integer not null default 1;

-- Включаем Row Level Security (RLS) на всех таблицах без публичных политик.
-- Доступ с сервера осуществляется только через service_role ключ, который обходит RLS.
alter table stock enable row level security;
alter table stock_backup enable row level security;
alter table meta enable row level security;
alter table subscribers enable row level security;
alter table bot_users enable row level security;
alter table user_state enable row level security;

-- Атомарная замена остатков с резервным копированием и защитой от резкого падения объёма
create or replace function public.replace_stock(
  rows jsonb,
  uploaded_by bigint,
  force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
set statement_timeout = '60s'
as $$
declare
  v_old_count bigint;
  v_new_count bigint;
  v_last_sync text;
  v_last_sync_iso text;
  v_prev_sync text;
  v_prev_sync_iso text;
begin
  if rows is null or jsonb_typeof(rows) <> 'array' then
    raise exception 'EMPTY_OR_INVALID_ROWS: Данные остатков должны быть JSON-массивом.';
  end if;

  v_new_count := jsonb_array_length(rows);
  if v_new_count = 0 then
    raise exception 'EMPTY_STOCK: Количество строк равно 0, обновление отменено.';
  end if;

  lock table public.stock in exclusive mode;
  lock table public.stock_backup in exclusive mode;

  select count(*) into v_old_count from public.stock;

  -- Если в stock уже есть строки и новых меньше 50% от прежнего количества, требуем подпись force
  if v_old_count > 0 and not coalesce(force, false) and (v_new_count * 2 < v_old_count) then
    raise exception 'DROP_PROTECTION: Новых строк (%) меньше 50%% от текущих (%). Передайте подпись force для принудительного обновления.', v_new_count, v_old_count;
  end if;

  select value into v_prev_sync from public.meta where key = 'last_sync';
  select value into v_prev_sync_iso from public.meta where key = 'last_sync_iso';

  -- Копируем текущий stock в stock_backup (с заменой прежней копии)
  delete from public.stock_backup where true;
  insert into public.stock_backup (code, nomenclature, series, expiry_date, quantity, amount)
  select code, nomenclature, series, expiry_date, quantity, amount
  from public.stock;

  -- Заменяем stock новыми строками
  delete from public.stock where true;
  insert into public.stock (code, nomenclature, series, expiry_date, quantity, amount)
  select
    nullif(r->>'code', ''),
    r->>'nomenclature',
    nullif(r->>'series', ''),
    nullif(r->>'expiry_date', '')::date,
    (r->>'quantity')::numeric,
    coalesce(nullif(r->>'amount', '')::numeric, 0)
  from jsonb_array_elements(rows) as r;

  v_last_sync := to_char(now() at time zone 'Asia/Almaty', 'DD.MM.YYYY HH24:MI');
  v_last_sync_iso := to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');

  insert into public.meta (key, value)
  values
    ('last_sync', v_last_sync),
    ('last_sync_iso', v_last_sync_iso),
    ('last_sync_rows', v_new_count::text),
    ('last_sync_by', coalesce(uploaded_by::text, '')),
    ('backup_sync', coalesce(v_prev_sync, '')),
    ('backup_sync_iso', coalesce(v_prev_sync_iso, ''))
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object(
    'previous_count', v_old_count,
    'new_count', v_new_count,
    'last_sync', v_last_sync
  );
end;
$$;

-- Атомарный откат/обмен мест данных между stock и stock_backup (команда /undo)
create or replace function public.undo_stock(
  restored_by bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
set statement_timeout = '60s'
as $$
declare
  v_backup_count bigint;
  v_current_count bigint;
  v_current_sync text;
  v_current_sync_iso text;
  v_backup_sync text;
  v_backup_sync_iso text;
begin
  lock table public.stock in exclusive mode;
  lock table public.stock_backup in exclusive mode;

  select count(*) into v_backup_count from public.stock_backup;
  if v_backup_count = 0 then
    raise exception 'NO_BACKUP: Резервная копия (stock_backup) пуста, восстанавливать нечего.';
  end if;

  select count(*) into v_current_count from public.stock;

  -- Сохраняем текущие строки во временную таблицу для безопасного обмена местами
  create temp table _tmp_stock_swap on commit drop as
  select code, nomenclature, series, expiry_date, quantity, amount
  from public.stock;

  delete from public.stock where true;
  insert into public.stock (code, nomenclature, series, expiry_date, quantity, amount)
  select code, nomenclature, series, expiry_date, quantity, amount
  from public.stock_backup;

  delete from public.stock_backup where true;
  insert into public.stock_backup (code, nomenclature, series, expiry_date, quantity, amount)
  select code, nomenclature, series, expiry_date, quantity, amount
  from _tmp_stock_swap;

  select value into v_current_sync from public.meta where key = 'last_sync';
  select value into v_current_sync_iso from public.meta where key = 'last_sync_iso';
  select value into v_backup_sync from public.meta where key = 'backup_sync';
  select value into v_backup_sync_iso from public.meta where key = 'backup_sync_iso';

  insert into public.meta (key, value)
  values
    ('last_sync', coalesce(nullif(v_backup_sync, ''), '')),
    ('last_sync_iso', coalesce(nullif(v_backup_sync_iso, ''), '')),
    ('last_sync_rows', v_backup_count::text),
    ('last_sync_by', coalesce(restored_by::text, '')),
    ('backup_sync', coalesce(v_current_sync, '')),
    ('backup_sync_iso', coalesce(v_current_sync_iso, ''))
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object(
    'restored_count', v_backup_count,
    'previous_count', v_current_count,
    'restored_from', nullif(v_backup_sync, '')
  );
end;
$$;

-- Удаляем устаревшие индекс и функцию нормализации от предыдущей версии схемы
drop index if exists idx_stock_nomenclature_norm_trgm;
drop function if exists public.normalize_search_text(text);

-- Нормализация текста для поиска: нижний регистр, «ё» -> «е»,
-- замена всего кроме букв (вкл. казахские) и цифр на пробел, обрезка краёв
create or replace function public.norm_text(t text)
returns text
language sql
immutable
as $$
  select btrim(
    regexp_replace(
      replace(lower(coalesce(t, '')), 'ё', 'е'),
      '[^0-9a-zа-яәіңғүұқөһ]+',
      ' ',
      'g'
    )
  );
$$;

-- Индекс по нормализованному наименованию для быстрого нечёткого поиска
create index if not exists idx_stock_nomenclature_norm_trgm
  on stock using gin (public.norm_text(nomenclature) gin_trgm_ops);

-- Удаляем старую сигнатуру search_items, так как добавляется колонка is_fuzzy
drop function if exists public.search_items(text, int, int);

-- Поиск позиций по названию, серии или коду с группировкой по code.
-- Если точных совпадений (все слова как подстроки) нет совсем, запускает нечёткий поиск pg_trgm (word_similarity >= 0.55).
create or replace function public.search_items(
  q text,
  lim int default 8,
  off int default 0
)
returns table (
  item_key text,
  code text,
  nomenclature text,
  total_quantity numeric,
  nearest_expiry date,
  is_fuzzy boolean,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = public, extensions
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_nq text := public.norm_text(q);
  v_tokens text[];
  v_lim int := greatest(1, least(coalesce(lim, 8), 50));
  v_off int := greatest(0, coalesce(off, 0));
begin
  if length(v_nq) < 2 then
    return;
  end if;

  v_tokens := string_to_array(v_nq, ' ');

  return query
  with base as (
    select
      case
        when nullif(btrim(s.code), '') is not null and octet_length(btrim(s.code)) <= 60
          then btrim(s.code)
        else '~' || substr(md5(public.norm_text(s.nomenclature)), 1, 16)
      end as k,
      nullif(btrim(s.code), '') as raw_code,
      s.nomenclature as nom,
      s.quantity as qty,
      s.expiry_date as exp_date,
      public.norm_text(s.nomenclature) as nn,
      public.norm_text(s.code) as kn,
      public.norm_text(s.nomenclature) || ' ' || public.norm_text(s.series) || ' ' || public.norm_text(s.code) as hay
    from public.stock s
    where s.quantity > 0
  ),
  exact as (
    select b.k
    from base b
    where not exists (
      select 1
      from unnest(v_tokens) as t
      where t <> '' and position(t in b.hay) = 0
    )
    group by b.k
  ),
  fuzzy as (
    select b.k
    from base b
    where not exists (select 1 from exact)
      and word_similarity(v_nq, b.nn) >= 0.55
    group by b.k
  ),
  picked as (
    select e.k, false as fz from exact e
    union all
    select f.k, true as fz from fuzzy f
  ),
  agg as (
    select
      b.k as out_item_key,
      max(b.raw_code) as out_code,
      min(b.nom) as out_nomenclature,
      sum(b.qty)::numeric as out_total_quantity,
      min(b.exp_date)::date as out_nearest_expiry,
      p.fz as out_is_fuzzy,
      case
        when bool_or(b.kn <> '' and b.kn = v_nq) then 0
        when bool_or(b.nn <> '' and left(b.nn, length(v_nq)) = v_nq) then 1
        else 2
      end as rnk,
      max(word_similarity(v_nq, b.nn)) as sim
    from base b
    join picked p on p.k = b.k
    group by b.k, p.fz
  )
  select
    a.out_item_key,
    a.out_code,
    a.out_nomenclature,
    a.out_total_quantity,
    a.out_nearest_expiry,
    a.out_is_fuzzy,
    count(*) over() as out_total_count
  from agg a
  order by a.rnk asc, a.sim desc, a.out_nomenclature asc
  limit v_lim
  offset v_off;
end;
$$;

-- Запрещаем вызов серверных RPC-функций ролям public, anon и authenticated (только service_role)
revoke all on function public.replace_stock(jsonb, bigint, boolean) from public, anon, authenticated;
grant execute on function public.replace_stock(jsonb, bigint, boolean) to service_role;

revoke all on function public.undo_stock(bigint) from public, anon, authenticated;
grant execute on function public.undo_stock(bigint) to service_role;

revoke all on function public.search_items(text, int, int) from public, anon, authenticated;
grant execute on function public.search_items(text, int, int) to service_role;

-- Обновляем кэш схемы PostgREST, чтобы новые таблицы, колонки и RPC сразу стали доступны API
notify pgrst, 'reload schema';
