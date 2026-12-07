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
  ogf_access boolean not null default false,
  ogf_subscribed boolean not null default false,
  ogf_money boolean not null default false,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by bigint,
  last_admin_notified_at timestamptz
);

-- Миграция для существующих таблиц bot_users без колонок модуля ОГФ
alter table bot_users add column if not exists ogf_access boolean not null default false;
alter table bot_users add column if not exists ogf_subscribed boolean not null default false;
alter table bot_users add column if not exists ogf_money boolean not null default false;

-- Таблица состояния последнего поискового запроса пользователя (основного, ОГФ и статистики ОГФ раздельно)
create table if not exists user_state (
  telegram_id bigint primary key,
  last_query text,
  last_page integer not null default 1,
  search_mode text not null default 'main',
  ogf_last_query text,
  ogf_last_page integer not null default 1,
  ogf_stats_last_query text,
  ogf_stats_last_page integer not null default 1,
  updated_at timestamptz not null default now()
);

alter table user_state add column if not exists last_page integer not null default 1;
alter table user_state add column if not exists search_mode text not null default 'main';
alter table user_state add column if not exists ogf_last_query text;
alter table user_state add column if not exists ogf_last_page integer not null default 1;
alter table user_state add column if not exists ogf_stats_last_query text;
alter table user_state add column if not exists ogf_stats_last_page integer not null default 1;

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

-- ============================================================================
-- Модуль ОГФ (этап 1): отчёты «Материальная ведомость» и поиск по остаткам ОГФ
-- ============================================================================

-- Загруженные отчёты ОГФ по периодам
create table if not exists ogf_reports (
  id bigserial primary key,
  date_from date not null,
  date_to date not null,
  warehouse text not null,
  uploaded_by bigint,
  uploaded_at timestamptz not null default now(),
  items_count int not null default 0,
  unique(date_from, date_to)
);

create index if not exists idx_ogf_reports_date_to
  on ogf_reports (date_to desc, date_from desc, uploaded_at desc, id desc);

-- Детальные позиции отчётов ОГФ (остаток, приход, расход)
create table if not exists ogf_ledger (
  report_id bigint not null references ogf_reports(id) on delete cascade,
  code text not null,
  name text not null,
  unit text not null,
  category text,
  mnn text,
  price numeric,
  opening_qty numeric not null default 0,
  opening_sum numeric not null default 0,
  receipt_qty numeric not null default 0,
  receipt_sum numeric not null default 0,
  expense_qty numeric not null default 0,
  expense_sum numeric not null default 0,
  closing_qty numeric not null default 0,
  closing_sum numeric not null default 0,
  primary key(report_id, code)
);

create index if not exists idx_ogf_ledger_code
  on ogf_ledger (code);

create index if not exists idx_ogf_ledger_name_norm_trgm
  on ogf_ledger using gin (public.norm_text(name) gin_trgm_ops);

create index if not exists idx_ogf_ledger_mnn_norm_trgm
  on ogf_ledger using gin (public.norm_text(mnn) gin_trgm_ops);

-- Каталог номенклатуры ОГФ (сохраняет последние непустые category и mnn по коду)
create table if not exists ogf_items (
  code text primary key,
  name text not null default '',
  unit text not null default '',
  category text,
  mnn text,
  updated_at timestamptz not null default now()
);

create index if not exists idx_ogf_items_category
  on ogf_items (category);

-- Включаем RLS на таблицах ОГФ без публичных политик (доступ только через service_role)
alter table ogf_reports enable row level security;
alter table ogf_ledger enable row level security;
alter table ogf_items enable row level security;

revoke all on public.ogf_reports from public, anon, authenticated;
revoke all on public.ogf_ledger from public, anon, authenticated;
revoke all on public.ogf_items from public, anon, authenticated;
grant select, insert, update, delete on public.ogf_items to service_role;

-- Текущие остатки ОГФ по последнему отчёту (по максимальному date_to) с closing_qty > 0
create or replace view public.ogf_stock_current
with (security_invoker = true)
as
select
  l.report_id,
  r.date_from,
  r.date_to,
  r.warehouse,
  l.code,
  l.name,
  l.unit,
  coalesce(nullif(btrim(l.category), ''), i.category) as category,
  coalesce(nullif(btrim(l.mnn), ''), i.mnn) as mnn,
  l.price,
  l.opening_qty,
  l.opening_sum,
  l.receipt_qty,
  l.receipt_sum,
  l.expense_qty,
  l.expense_sum,
  l.closing_qty,
  l.closing_sum
from public.ogf_ledger l
join public.ogf_reports r
  on r.id = l.report_id
left join public.ogf_items i
  on i.code = l.code
where r.id = (
  select r2.id
  from public.ogf_reports r2
  order by r2.date_to desc, r2.date_from desc, r2.uploaded_at desc, r2.id desc
  limit 1
)
and l.closing_qty > 0;

revoke all on public.ogf_stock_current from public, anon, authenticated;
grant select on public.ogf_stock_current to service_role;

-- Транзакционное сохранение отчёта ОГФ с проверкой пересечения периодов
create or replace function public.ogf_save_report(
  p_date_from date,
  p_date_to date,
  p_warehouse text,
  p_uploaded_by bigint,
  p_rows jsonb,
  p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
set statement_timeout = '60s'
as $$
declare
  v_same_id bigint;
  v_overlap_list text;
  v_report_id bigint;
  v_items_count int;
  v_uncategorized_count int := 0;
  v_replaced boolean := false;
begin
  if p_date_from is null or p_date_to is null or p_date_from > p_date_to then
    raise exception 'INVALID_PERIOD: Некорректный период отчёта ОГФ.';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'EMPTY_OR_INVALID_ROWS: Данные отчёта ОГФ должны быть JSON-массивом.';
  end if;

  v_items_count := jsonb_array_length(p_rows);
  if v_items_count = 0 then
    raise exception 'EMPTY_OGF_REPORT: В отчёте ОГФ отсутствуют позиции для сохранения.';
  end if;

  lock table public.ogf_reports in exclusive mode;
  lock table public.ogf_ledger in exclusive mode;
  lock table public.ogf_items in exclusive mode;

  -- Проверяем точное совпадение периода (его всегда заменяем)
  select r.id
  into v_same_id
  from public.ogf_reports r
  where r.date_from = p_date_from
    and r.date_to = p_date_to
  limit 1;

  -- Проверяем пересечение с другими периодами (если не задана подпись force — отказываем)
  select string_agg(
    to_char(r.date_from, 'DD.MM.YYYY') || '–' || to_char(r.date_to, 'DD.MM.YYYY'),
    ', ' order by r.date_from, r.date_to
  )
  into v_overlap_list
  from public.ogf_reports r
  where r.id <> coalesce(v_same_id, -1)
    and r.date_from <= p_date_to
    and r.date_to >= p_date_from;

  if v_overlap_list is not null and not coalesce(p_force, false) then
    raise exception 'OVERLAPPING_PERIOD: Период отчёта пересекается с уже загруженными (%). Отправьте файл с подписью force, чтобы сохранить.', v_overlap_list;
  end if;

  -- При совпадении периода удаляем прежний отчёт (позиции удалятся каскадно)
  if v_same_id is not null then
    delete from public.ogf_reports where id = v_same_id;
    v_replaced := true;
  end if;

  insert into public.ogf_reports (date_from, date_to, warehouse, uploaded_by, items_count)
  values (p_date_from, p_date_to, p_warehouse, p_uploaded_by, v_items_count)
  returning id into v_report_id;

  insert into public.ogf_ledger (
    report_id,
    code,
    name,
    unit,
    category,
    mnn,
    price,
    opening_qty,
    opening_sum,
    receipt_qty,
    receipt_sum,
    expense_qty,
    expense_sum,
    closing_qty,
    closing_sum
  )
  select
    v_report_id,
    r->>'code',
    r->>'name',
    r->>'unit',
    nullif(btrim(r->>'category'), ''),
    nullif(btrim(r->>'mnn'), ''),
    nullif(r->>'price', '')::numeric,
    coalesce(nullif(r->>'opening_qty', '')::numeric, 0),
    coalesce(nullif(r->>'opening_sum', '')::numeric, 0),
    coalesce(nullif(r->>'receipt_qty', '')::numeric, 0),
    coalesce(nullif(r->>'receipt_sum', '')::numeric, 0),
    coalesce(nullif(r->>'expense_qty', '')::numeric, 0),
    coalesce(nullif(r->>'expense_sum', '')::numeric, 0),
    coalesce(nullif(r->>'closing_qty', '')::numeric, 0),
    coalesce(nullif(r->>'closing_sum', '')::numeric, 0)
  from jsonb_array_elements(p_rows) as r;

  -- Обновляем каталог номенклатуры ogf_items, не затирая существующие непустые category и mnn
  insert into public.ogf_items (code, name, unit, category, mnn, updated_at)
  select distinct on (btrim(r->>'code'))
    btrim(r->>'code'),
    coalesce(nullif(btrim(r->>'name'), ''), ''),
    coalesce(nullif(btrim(r->>'unit'), ''), ''),
    nullif(btrim(r->>'category'), ''),
    nullif(btrim(r->>'mnn'), ''),
    now()
  from jsonb_array_elements(p_rows) as r
  where nullif(btrim(r->>'code'), '') is not null
  order by btrim(r->>'code')
  on conflict (code) do update set
    name = coalesce(nullif(btrim(excluded.name), ''), ogf_items.name),
    unit = coalesce(nullif(btrim(excluded.unit), ''), ogf_items.unit),
    category = coalesce(nullif(btrim(excluded.category), ''), ogf_items.category),
    mnn = coalesce(nullif(btrim(excluded.mnn), ''), ogf_items.mnn),
    updated_at = now();

  -- Считаем позиции загруженного отчёта, оставшиеся без категории после сверки с ogf_items
  select count(*)::int
  into v_uncategorized_count
  from public.ogf_ledger l
  left join public.ogf_items i on i.code = l.code
  where l.report_id = v_report_id
    and nullif(btrim(coalesce(nullif(btrim(l.category), ''), i.category, '')), '') is null;

  return jsonb_build_object(
    'report_id', v_report_id,
    'replaced', v_replaced,
    'items_count', v_items_count,
    'overlapped_periods', coalesce(v_overlap_list, ''),
    'uncategorized_count', coalesce(v_uncategorized_count, 0)
  );
end;
$$;

-- Поиск позиций по текущему остатку склада ОГФ (аналогично search_items)
drop function if exists public.ogf_search_items(text, int, int);

create or replace function public.ogf_search_items(
  q text,
  lim int default 5,
  off int default 0
)
returns table (
  code text,
  name text,
  unit text,
  closing_qty numeric,
  mnn text,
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
  v_lim int := greatest(1, least(coalesce(lim, 5), 50));
  v_off int := greatest(0, coalesce(off, 0));
begin
  if length(v_nq) < 2 then
    return;
  end if;

  v_tokens := string_to_array(v_nq, ' ');

  return query
  with base as (
    select
      s.code,
      s.name,
      s.unit,
      s.closing_qty,
      s.mnn,
      public.norm_text(s.name) as nn,
      public.norm_text(s.mnn) as mn,
      public.norm_text(s.code) as kn,
      public.norm_text(s.name) || ' ' || public.norm_text(s.mnn) || ' ' || public.norm_text(s.code) as hay
    from public.ogf_stock_current s
  ),
  exact as (
    select b.code
    from base b
    where not exists (
      select 1
      from unnest(v_tokens) as t
      where t <> '' and position(t in b.hay) = 0
    )
  ),
  fuzzy as (
    select b.code
    from base b
    where not exists (select 1 from exact)
      and (
        word_similarity(v_nq, b.nn) >= 0.55
        or (b.mn <> '' and word_similarity(v_nq, b.mn) >= 0.55)
      )
  ),
  picked as (
    select e.code, false as fz from exact e
    union all
    select f.code, true as fz from fuzzy f
  ),
  ranked as (
    select
      b.code as out_code,
      b.name as out_name,
      b.unit as out_unit,
      b.closing_qty as out_closing_qty,
      b.mnn as out_mnn,
      p.fz as out_is_fuzzy,
      case
        when b.kn <> '' and b.kn = v_nq then 0
        when (b.nn <> '' and left(b.nn, length(v_nq)) = v_nq)
          or (b.mn <> '' and left(b.mn, length(v_nq)) = v_nq) then 1
        else 2
      end as rnk,
      greatest(word_similarity(v_nq, b.nn), word_similarity(v_nq, b.mn)) as sim
    from base b
    join picked p on p.code = b.code
  )
  select
    r.out_code,
    r.out_name,
    r.out_unit,
    r.out_closing_qty,
    r.out_mnn,
    r.out_is_fuzzy,
    count(*) over() as out_total_count
  from ranked r
  order by r.rnk asc, r.sim desc, r.out_name asc
  limit v_lim
  offset v_off;
end;
$$;

revoke all on function public.ogf_save_report(date, date, text, bigint, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.ogf_save_report(date, date, text, bigint, jsonb, boolean) to service_role;

revoke all on function public.ogf_search_items(text, int, int) from public, anon, authenticated;
grant execute on function public.ogf_search_items(text, int, int) to service_role;

-- ============================================================================
-- Модуль ОГФ (этап 2): аналитика расхода, дневная динамика и поиск для статистики
-- ============================================================================

-- Единая нормализация названий категорий ОГФ (Лекарства / ИМН / Дезсредства / Прочее)
drop function if exists public.normalize_category(text);

create or replace function public.normalize_category(p_text text)
returns text
language plpgsql
immutable
as $$
declare
  v_norm text;
begin
  v_norm := btrim(
    regexp_replace(
      translate(lower(replace(replace(coalesce(p_text, ''), 'Ё', 'е'), 'ё', 'е')), '()', '  '),
      '\s+',
      ' ',
      'g'
    )
  );

  if v_norm = '' then
    return 'Прочее';
  end if;
  if v_norm like '%лекар%' or v_norm like '%лексредств%' then
    return 'Лекарства';
  end if;
  if v_norm = 'имн'
    or v_norm ~ '(^|[^а-яa-z0-9])имн([^а-яa-z0-9]|$)'
    or v_norm like '%изделия мед%' then
    return 'ИМН';
  end if;
  if v_norm like '%дез%' then
    return 'Дезсредства';
  end if;
  return 'Прочее';
end;
$$;

-- Агрегированный расход по ОГФ за последние days дней (от максимальной date_to; null/<=0 = все отчёты)
drop function if exists public.ogf_consumption(int, text);

create or replace function public.ogf_consumption(
  p_days int default 30,
  p_category text default null
)
returns table (
  code text,
  name text,
  unit text,
  category text,
  mnn text,
  expense_qty numeric,
  expense_sum numeric,
  closing_qty numeric,
  closing_sum numeric,
  covered_days int,
  avg_daily numeric,
  supply_days numeric,
  report_days int,
  period_from date,
  period_to date
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_max_date_to date;
  v_cutoff date;
  v_cat text := nullif(btrim(p_category), '');
  v_latest_report_id bigint;
  v_report_days int := 0;
  v_period_from date;
  v_period_to date;
begin
  select r.id, r.date_to
  into v_latest_report_id, v_max_date_to
  from public.ogf_reports r
  order by r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
  limit 1;

  if v_max_date_to is null then
    return;
  end if;

  if p_days is not null and p_days > 0 then
    v_cutoff := v_max_date_to - (p_days - 1);
  end if;

  if v_cat is not null and lower(v_cat) = 'все' then
    v_cat := null;
  end if;

  select
    coalesce(sum((r.date_to - r.date_from + 1)::int), 0)::int,
    min(r.date_from),
    max(r.date_to)
  into v_report_days, v_period_from, v_period_to
  from public.ogf_reports r
  where (v_cutoff is null or (r.date_from >= v_cutoff and r.date_to <= v_max_date_to));

  return query
  with win_reports as (
    select
      r.id,
      r.date_from,
      r.date_to,
      (r.date_to - r.date_from + 1)::int as len_days
    from public.ogf_reports r
    where (v_cutoff is null or (r.date_from >= v_cutoff and r.date_to <= v_max_date_to))
  ),
  agg as (
    select
      l.code as item_code,
      sum(l.expense_qty)::numeric as sum_exp_qty,
      sum(l.expense_sum)::numeric as sum_exp_sum,
      sum(wr.len_days)::int as item_covered_days
    from public.ogf_ledger l
    join win_reports wr on wr.id = l.report_id
    group by l.code
  ),
  latest_meta as (
    select distinct on (l.code)
      l.code as item_code,
      l.name as item_name,
      l.unit as item_unit,
      coalesce(nullif(btrim(l.category), ''), i.category) as item_category,
      coalesce(nullif(btrim(l.mnn), ''), i.mnn) as item_mnn
    from public.ogf_ledger l
    join win_reports wr on wr.id = l.report_id
    left join public.ogf_items i on i.code = l.code
    order by l.code, wr.date_to desc, wr.date_from desc, wr.id desc
  ),
  latest_closing as (
    select
      l.code as item_code,
      l.closing_qty as cur_closing_qty,
      l.closing_sum as cur_closing_sum
    from public.ogf_ledger l
    where l.report_id = v_latest_report_id
  ),
  combined as (
    select
      a.item_code,
      lm.item_name,
      lm.item_unit,
      lm.item_category,
      lm.item_mnn,
      a.sum_exp_qty,
      a.sum_exp_sum,
      coalesce(lc.cur_closing_qty, 0)::numeric as cur_closing_qty,
      coalesce(lc.cur_closing_sum, 0)::numeric as cur_closing_sum,
      a.item_covered_days,
      case
        when a.item_covered_days > 0 then (a.sum_exp_qty / a.item_covered_days)::numeric
        else 0::numeric
      end as calc_avg_daily
    from agg a
    join latest_meta lm on lm.item_code = a.item_code
    left join latest_closing lc on lc.item_code = a.item_code
    where (
      v_cat is null
      or (
        v_cat in ('Лекарства', 'ИМН', 'Дезсредства', 'Прочее')
        and public.normalize_category(lm.item_category) = v_cat
      )
      or lower(btrim(coalesce(lm.item_category, ''))) = lower(v_cat)
    )
  )
  select
    c.item_code,
    c.item_name,
    c.item_unit,
    c.item_category,
    c.item_mnn,
    c.sum_exp_qty,
    c.sum_exp_sum,
    c.cur_closing_qty,
    c.cur_closing_sum,
    c.item_covered_days,
    c.calc_avg_daily,
    case
      when c.calc_avg_daily > 0 then (c.cur_closing_qty / c.calc_avg_daily)::numeric
      else null::numeric
    end as calc_supply_days,
    v_report_days,
    v_period_from,
    v_period_to
  from combined c
  order by c.sum_exp_qty desc, c.item_name asc;
end;
$$;

-- Динамика расхода по позиции ОГФ (однодневные и многодневные отчёты)
drop function if exists public.ogf_daily(text, int);

create or replace function public.ogf_daily(
  code text,
  days int default null
)
returns table (
  report_id bigint,
  date_from date,
  date_to date,
  period_days int,
  is_single_day boolean,
  expense_qty numeric,
  expense_sum numeric,
  receipt_qty numeric,
  receipt_sum numeric,
  closing_qty numeric,
  closing_sum numeric,
  avg_daily numeric,
  summary_line text
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_code text := nullif(btrim(code), '');
  v_max_date_to date;
  v_cutoff date;
begin
  if v_code is null then
    return;
  end if;

  if days is not null and days > 0 then
    select max(r.date_to) into v_max_date_to from public.ogf_reports r;
    if v_max_date_to is null then
      return;
    end if;
    v_cutoff := v_max_date_to - (days - 1);
  end if;

  return query
  select
    r.id,
    r.date_from,
    r.date_to,
    (r.date_to - r.date_from + 1)::int as p_days,
    (r.date_from = r.date_to) as single_day,
    l.expense_qty,
    l.expense_sum,
    l.receipt_qty,
    l.receipt_sum,
    l.closing_qty,
    l.closing_sum,
    (l.expense_qty / (r.date_to - r.date_from + 1))::numeric as calc_avg_daily,
    case
      when r.date_from = r.date_to then null::text
      else
        'за период ' ||
        to_char(r.date_from, 'DD.MM') || '–' || to_char(r.date_to, 'DD.MM') ||
        ': всего ' ||
        coalesce(nullif(regexp_replace(round(l.expense_qty, 3)::text, '(\.\d*?[1-9])0+$|\.0+$', '\1'), ''), '0') ||
        ', в среднем ' ||
        coalesce(nullif(regexp_replace(round(l.expense_qty / (r.date_to - r.date_from + 1), 2)::text, '(\.\d*?[1-9])0+$|\.0+$', '\1'), ''), '0') ||
        '/день'
    end as summary_line
  from public.ogf_ledger l
  join public.ogf_reports r on r.id = l.report_id
  where l.code = v_code
    and (v_cutoff is null or (r.date_from >= v_cutoff and r.date_to <= v_max_date_to))
  order by r.date_from asc, r.date_to asc, r.id asc;
end;
$$;

-- Поиск по всем загруженным позициям ОГФ (включая позиции с нулевым остатком) для раздела «Статистика»
drop function if exists public.ogf_search_all_items(text, int, int);

create or replace function public.ogf_search_all_items(
  q text,
  lim int default 5,
  off int default 0
)
returns table (
  code text,
  name text,
  unit text,
  closing_qty numeric,
  mnn text,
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
  v_lim int := greatest(1, least(coalesce(lim, 5), 50));
  v_off int := greatest(0, coalesce(off, 0));
  v_latest_report_id bigint;
begin
  if length(v_nq) < 2 then
    return;
  end if;

  select r.id
  into v_latest_report_id
  from public.ogf_reports r
  order by r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
  limit 1;

  if v_latest_report_id is null then
    return;
  end if;

  v_tokens := string_to_array(v_nq, ' ');

  return query
  with latest_items as (
    select distinct on (l.code)
      l.code,
      l.name,
      l.unit,
      coalesce(nullif(btrim(l.mnn), ''), i.mnn) as mnn
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
    left join public.ogf_items i on i.code = l.code
    order by l.code, r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
  ),
  latest_closing as (
    select l.code, l.closing_qty
    from public.ogf_ledger l
    where l.report_id = v_latest_report_id
  ),
  base as (
    select
      li.code,
      li.name,
      li.unit,
      coalesce(lc.closing_qty, 0)::numeric as closing_qty,
      li.mnn,
      public.norm_text(li.name) as nn,
      public.norm_text(li.mnn) as mn,
      public.norm_text(li.code) as kn,
      public.norm_text(li.name) || ' ' || public.norm_text(li.mnn) || ' ' || public.norm_text(li.code) as hay
    from latest_items li
    left join latest_closing lc on lc.code = li.code
  ),
  exact as (
    select b.code
    from base b
    where not exists (
      select 1
      from unnest(v_tokens) as t
      where t <> '' and position(t in b.hay) = 0
    )
  ),
  fuzzy as (
    select b.code
    from base b
    where not exists (select 1 from exact)
      and (
        word_similarity(v_nq, b.nn) >= 0.55
        or (b.mn <> '' and word_similarity(v_nq, b.mn) >= 0.55)
      )
  ),
  picked as (
    select e.code, false as fz from exact e
    union all
    select f.code, true as fz from fuzzy f
  ),
  ranked as (
    select
      b.code as out_code,
      b.name as out_name,
      b.unit as out_unit,
      b.closing_qty as out_closing_qty,
      b.mnn as out_mnn,
      p.fz as out_is_fuzzy,
      case
        when b.kn <> '' and b.kn = v_nq then 0
        when (b.nn <> '' and left(b.nn, length(v_nq)) = v_nq)
          or (b.mn <> '' and left(b.mn, length(v_nq)) = v_nq) then 1
        else 2
      end as rnk,
      greatest(word_similarity(v_nq, b.nn), word_similarity(v_nq, b.mn)) as sim
    from base b
    join picked p on p.code = b.code
  )
  select
    r.out_code,
    r.out_name,
    r.out_unit,
    r.out_closing_qty,
    r.out_mnn,
    r.out_is_fuzzy,
    count(*) over() as out_total_count
  from ranked r
  order by r.rnk asc, r.sim desc, r.out_name asc
  limit v_lim
  offset v_off;
end;
$$;

-- ============================================================================
-- Модуль ОГФ (этап 3): календарные недели (пн–вс) и детектор аномалий расхода
-- ============================================================================

-- Недельная аналитика расхода ОГФ (понедельник–воскресенье по Asia/Almaty).
-- Отчёты, пересекающие границу недели, в недельный расчёт не включаются.
drop function if exists public.ogf_weeks(int);

create or replace function public.ogf_weeks(
  p_n int default 8
)
returns table (
  week_start date,
  code text,
  name text,
  unit text,
  category text,
  expense_qty numeric,
  expense_sum numeric,
  covered_days int,
  is_complete boolean
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_max_date_to date;
  v_latest_week date;
  v_min_week date;
begin
  select max(r.date_to)
  into v_max_date_to
  from public.ogf_reports r;

  if v_max_date_to is null then
    return;
  end if;

  v_latest_week := date_trunc('week', v_max_date_to::timestamp)::date;
  if p_n is not null and p_n > 0 then
    v_min_week := v_latest_week - ((p_n - 1) * 7);
  end if;

  return query
  with in_week_reports as (
    select
      r.id,
      r.date_from,
      r.date_to,
      r.uploaded_at,
      date_trunc('week', r.date_from::timestamp)::date as w_start
    from public.ogf_reports r
    where date_trunc('week', r.date_from::timestamp)::date = date_trunc('week', r.date_to::timestamp)::date
      and (v_min_week is null or date_trunc('week', r.date_from::timestamp)::date >= v_min_week)
  ),
  week_cov as (
    select
      wr.w_start,
      count(distinct gs::date)::int as cov_days
    from in_week_reports wr
    cross join lateral generate_series(wr.date_from, wr.date_to, interval '1 day') as gs
    group by wr.w_start
  ),
  agg as (
    select
      wr.w_start,
      l.code as item_code,
      sum(l.expense_qty)::numeric as sum_exp_qty,
      sum(l.expense_sum)::numeric as sum_exp_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    group by wr.w_start, l.code
  ),
  latest_meta as (
    select distinct on (l.code)
      l.code as item_code,
      l.name as item_name,
      l.unit as item_unit,
      coalesce(nullif(btrim(l.category), ''), i.category) as item_category
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    left join public.ogf_items i on i.code = l.code
    order by l.code, wr.date_to desc, wr.date_from desc, wr.uploaded_at desc, wr.id desc
  )
  select
    a.w_start,
    a.item_code,
    lm.item_name,
    lm.item_unit,
    lm.item_category,
    a.sum_exp_qty,
    a.sum_exp_sum,
    wc.cov_days,
    (wc.cov_days = 7) as week_complete
  from agg a
  join week_cov wc on wc.w_start = a.w_start
  join latest_meta lm on lm.item_code = a.item_code
  order by a.w_start desc, a.sum_exp_qty desc, lm.item_name asc;
end;
$$;

-- Сводные метаданные покрытия историей ОГФ (число полных недель, дней с отчётами и отчётов на стыке недель)
drop function if exists public.ogf_analysis_meta();

create or replace function public.ogf_analysis_meta()
returns table (
  complete_weeks int,
  covered_days int,
  crossed_reports_count int,
  last_complete_week_start date,
  last_complete_week_end date,
  max_date_to date,
  week_coverages jsonb
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_complete_weeks int := 0;
  v_covered_days int := 0;
  v_crossed_count int := 0;
  v_last_w_start date;
  v_max_date_to date;
  v_week_coverages jsonb := '[]'::jsonb;
begin
  select max(r.date_to) into v_max_date_to from public.ogf_reports r;

  if v_max_date_to is null then
    return query select 0, 0, 0, null::date, null::date, null::date, '[]'::jsonb;
    return;
  end if;

  select count(distinct gs::date)::int
  into v_covered_days
  from public.ogf_reports r
  cross join lateral generate_series(r.date_from, r.date_to, interval '1 day') as gs;

  select count(*)::int
  into v_crossed_count
  from public.ogf_reports r
  where date_trunc('week', r.date_from::timestamp)::date <> date_trunc('week', r.date_to::timestamp)::date;

  with in_week as (
    select
      r.date_from,
      r.date_to,
      date_trunc('week', r.date_from::timestamp)::date as w_start
    from public.ogf_reports r
    where date_trunc('week', r.date_from::timestamp)::date = date_trunc('week', r.date_to::timestamp)::date
  ),
  week_cov as (
    select
      iw.w_start,
      count(distinct gs::date)::int as cov_days
    from in_week iw
    cross join lateral generate_series(iw.date_from, iw.date_to, interval '1 day') as gs
    group by iw.w_start
  )
  select
    count(*) filter (where cov_days = 7)::int,
    max(w_start) filter (where cov_days = 7),
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'week_start', sub.w_start,
            'covered_days', sub.cov_days,
            'is_complete', (sub.cov_days = 7)
          )
          order by sub.w_start desc
        )
        from (
          select w_start, cov_days
          from week_cov
          order by w_start desc
          limit 16
        ) sub
      ),
      '[]'::jsonb
    )
  into v_complete_weeks, v_last_w_start, v_week_coverages
  from week_cov;

  return query
  select
    coalesce(v_complete_weeks, 0),
    coalesce(v_covered_days, 0),
    coalesce(v_crossed_count, 0),
    v_last_w_start,
    case when v_last_w_start is not null then (v_last_w_start + 6)::date else null::date end,
    v_max_date_to,
    coalesce(v_week_coverages, '[]'::jsonb);
end;
$$;

-- Детектор аномалий ОГФ (real_growth, new_or_revived, stop, stale, errors, money_jump) с параметрами из таблицы meta
drop function if exists public.ogf_anomalies();

create or replace function public.ogf_anomalies()
returns table (
  anomaly_type text,
  code text,
  name text,
  unit text,
  category text,
  week_start date,
  week_end date,
  current_qty numeric,
  baseline_qty numeric,
  ratio numeric,
  diff_qty numeric,
  current_sum numeric,
  baseline_sum numeric,
  diff_sum numeric,
  closing_qty numeric,
  closing_sum numeric,
  days_without_expense int,
  error_reason text,
  report_date date
)
language plpgsql
stable
security definer
set search_path = public
set statement_timeout = '30s'
as $$
#variable_conflict use_column
declare
  v_latest_report_id bigint;
  v_max_date_to date;
  v_min_date_from date;
  v_total_covered_days int := 0;
  v_growth_ratio numeric;
  v_growth_base_floor numeric;
  v_growth_base_floor_sum numeric;
  v_min_units numeric;
  v_min_sum numeric;
  v_money_jump_ratio numeric;
  v_last_week_start date;
  v_prev_week_count int := 0;
begin
  select r.id, r.date_to
  into v_latest_report_id, v_max_date_to
  from public.ogf_reports r
  order by r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
  limit 1;

  if v_latest_report_id is null or v_max_date_to is null then
    return;
  end if;

  select min(r.date_from) into v_min_date_from from public.ogf_reports r;

  -- Читаем настраиваемые пороги из meta с безопасным разбором и значениями по умолчанию
  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_growth_ratio
  from public.meta m
  where m.key = 'ogf_growth_ratio';
  v_growth_ratio := coalesce(v_growth_ratio, 1.5);

  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_growth_base_floor
  from public.meta m
  where m.key = 'ogf_growth_base_floor';
  v_growth_base_floor := coalesce(v_growth_base_floor, 2);

  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_growth_base_floor_sum
  from public.meta m
  where m.key = 'ogf_growth_base_floor_sum';
  v_growth_base_floor_sum := coalesce(v_growth_base_floor_sum, 2000);

  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_min_units
  from public.meta m
  where m.key = 'ogf_min_units';
  v_min_units := coalesce(v_min_units, 5);

  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_min_sum
  from public.meta m
  where m.key = 'ogf_min_sum';
  v_min_sum := coalesce(v_min_sum, 5000);

  select case when nullif(btrim(m.value), '') ~ '^\d+(?:\.\d+)?$' then m.value::numeric else null end
  into v_money_jump_ratio
  from public.meta m
  where m.key = 'ogf_money_jump_ratio';
  v_money_jump_ratio := coalesce(v_money_jump_ratio, 1.3);

  select count(distinct gs::date)::int
  into v_total_covered_days
  from public.ogf_reports r
  cross join lateral generate_series(r.date_from, r.date_to, interval '1 day') as gs;

  -- Определяем последнюю полную неделю и 3–4 предыдущие полные недели
  with in_week as (
    select
      r.id,
      r.date_from,
      r.date_to,
      date_trunc('week', r.date_from::timestamp)::date as w_start
    from public.ogf_reports r
    where date_trunc('week', r.date_from::timestamp)::date = date_trunc('week', r.date_to::timestamp)::date
  ),
  complete_weeks as (
    select
      iw.w_start,
      row_number() over (order by iw.w_start desc) as rn
    from in_week iw
    cross join lateral generate_series(iw.date_from, iw.date_to, interval '1 day') as gs
    group by iw.w_start
    having count(distinct gs::date) = 7
  )
  select
    max(cw.w_start) filter (where cw.rn = 1),
    count(*) filter (where cw.rn between 2 and 5)::int
  into v_last_week_start, v_prev_week_count
  from complete_weeks cw;

  return query
  with in_week_reports as (
    select
      r.id,
      r.date_from,
      r.date_to,
      r.uploaded_at,
      date_trunc('week', r.date_from::timestamp)::date as w_start
    from public.ogf_reports r
    where date_trunc('week', r.date_from::timestamp)::date = date_trunc('week', r.date_to::timestamp)::date
  ),
  complete_weeks as (
    select
      iw.w_start,
      row_number() over (order by iw.w_start desc) as rn
    from in_week_reports iw
    cross join lateral generate_series(iw.date_from, iw.date_to, interval '1 day') as gs
    group by iw.w_start
    having count(distinct gs::date) = 7
  ),
  prev_week_starts as (
    select cw.w_start
    from complete_weeks cw
    where cw.rn between 2 and 5
  ),
  latest_item_meta as (
    select distinct on (l.code)
      l.code as item_code,
      l.name as item_name,
      l.unit as item_unit,
      coalesce(nullif(btrim(l.category), ''), i.category) as item_category
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
    left join public.ogf_items i on i.code = l.code
    order by l.code, r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
  ),
  latest_closing as (
    select
      l.code as item_code,
      l.closing_qty as cur_closing_qty,
      l.closing_sum as cur_closing_sum
    from public.ogf_ledger l
    where l.report_id = v_latest_report_id
  ),
  last_week_items as (
    select
      l.code as item_code,
      sum(l.expense_qty)::numeric as cur_qty,
      sum(l.expense_sum)::numeric as cur_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    where v_last_week_start is not null
      and wr.w_start = v_last_week_start
    group by l.code
  ),
  prev_week_items as (
    select
      l.code as item_code,
      (sum(l.expense_qty) / nullif(v_prev_week_count, 0))::numeric as base_qty,
      (sum(l.expense_sum) / nullif(v_prev_week_count, 0))::numeric as base_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    join prev_week_starts pw on pw.w_start = wr.w_start
    where v_prev_week_count >= 3
    group by l.code
  ),
  -- 1. Рост расхода (real_growth / new_or_revived)
  growth_anomalies as (
    select
      case
        when pi.base_qty < v_growth_base_floor or pi.base_sum < v_growth_base_floor_sum
          then 'new_or_revived'::text
        else 'real_growth'::text
      end as a_type,
      li.item_code,
      lm.item_name,
      lm.item_unit,
      lm.item_category,
      v_last_week_start as w_start,
      (v_last_week_start + 6)::date as w_end,
      li.cur_qty,
      pi.base_qty,
      round((li.cur_qty / pi.base_qty)::numeric, 4) as calc_ratio,
      (li.cur_qty - pi.base_qty)::numeric as d_qty,
      li.cur_sum,
      pi.base_sum,
      (li.cur_sum - pi.base_sum)::numeric as d_sum,
      coalesce(lc.cur_closing_qty, 0)::numeric as c_qty,
      coalesce(lc.cur_closing_sum, 0)::numeric as c_sum,
      null::int as d_no_exp,
      null::text as e_reason,
      null::date as r_date
    from last_week_items li
    join prev_week_items pi on pi.item_code = li.item_code
    join latest_item_meta lm on lm.item_code = li.item_code
    left join latest_closing lc on lc.item_code = li.item_code
    where v_prev_week_count >= 3
      and li.cur_qty > 0
      and pi.base_qty > 0
      and (li.cur_qty / pi.base_qty) >= v_growth_ratio
      and (
        (li.cur_qty - pi.base_qty) >= v_min_units
        or (li.cur_sum - pi.base_sum) >= v_min_sum
      )
  ),
  -- 2. Остановка расхода (stop)
  stop_anomalies as (
    select
      'stop'::text as a_type,
      pi.item_code,
      lm.item_name,
      lm.item_unit,
      lm.item_category,
      v_last_week_start as w_start,
      (v_last_week_start + 6)::date as w_end,
      coalesce(li.cur_qty, 0)::numeric as cur_qty,
      pi.base_qty,
      0::numeric as calc_ratio,
      (0 - pi.base_qty)::numeric as d_qty,
      coalesce(li.cur_sum, 0)::numeric as cur_sum,
      pi.base_sum,
      (0 - pi.base_sum)::numeric as d_sum,
      lc.cur_closing_qty as c_qty,
      lc.cur_closing_sum as c_sum,
      null::int as d_no_exp,
      null::text as e_reason,
      null::date as r_date
    from prev_week_items pi
    join latest_closing lc on lc.item_code = pi.item_code
    join latest_item_meta lm on lm.item_code = pi.item_code
    left join last_week_items li on li.item_code = pi.item_code
    where v_prev_week_count >= 3
      and pi.base_qty >= v_min_units
      and coalesce(li.cur_qty, 0) = 0
      and lc.cur_closing_qty > 0
  ),
  -- 3. Залежи (stale): остаток >= ogf_min_sum и 0 расхода за последние 30 дней (при истории >= 30 дней)
  exp_last_30 as (
    select
      l.code as item_code,
      sum(l.expense_qty)::numeric as qty_30
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
    where v_total_covered_days >= 30
      and r.date_to >= (v_max_date_to - 29)
    group by l.code
  ),
  last_nonzero_expense as (
    select
      l.code as item_code,
      max(r.date_to) as last_exp_date
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
    where l.expense_qty > 0
    group by l.code
  ),
  stale_anomalies as (
    select
      'stale'::text as a_type,
      lc.item_code,
      lm.item_name,
      lm.item_unit,
      lm.item_category,
      null::date as w_start,
      null::date as w_end,
      0::numeric as cur_qty,
      0::numeric as base_qty,
      null::numeric as calc_ratio,
      0::numeric as d_qty,
      0::numeric as cur_sum,
      0::numeric as base_sum,
      0::numeric as d_sum,
      lc.cur_closing_qty as c_qty,
      lc.cur_closing_sum as c_sum,
      greatest(
        30,
        coalesce(
          (v_max_date_to - lne.last_exp_date)::int,
          (v_max_date_to - coalesce(v_min_date_from, v_max_date_to) + 1)::int
        )
      )::int as d_no_exp,
      null::text as e_reason,
      v_max_date_to as r_date
    from latest_closing lc
    join latest_item_meta lm on lm.item_code = lc.item_code
    left join exp_last_30 e30 on e30.item_code = lc.item_code
    left join last_nonzero_expense lne on lne.item_code = lc.item_code
    where v_total_covered_days >= 30
      and lc.cur_closing_qty > 0
      and lc.cur_closing_sum >= v_min_sum
      and coalesce(e30.qty_30, 0) = 0
  ),
  -- 4. Ошибки учёта (errors): работает при любом числе отчётов
  raw_errors as (
    select
      l.code as item_code,
      lm.item_name,
      lm.item_unit,
      lm.item_category,
      l.expense_qty as cur_qty,
      (l.opening_qty + l.receipt_qty)::numeric as avail_qty,
      l.closing_qty as c_qty,
      l.closing_sum as c_sum,
      r.date_to as r_date,
      r.id as rep_id,
      case
        when l.report_id = v_latest_report_id and l.closing_qty < 0 then 1
        when l.expense_qty > l.opening_qty + l.receipt_qty + 0.001 then 2
        else 3
      end as prio,
      case
        when l.report_id = v_latest_report_id and l.closing_qty < 0 then 'Отрицательный остаток'
        when l.expense_qty > l.opening_qty + l.receipt_qty + 0.001 then 'Расход больше остатка и прихода'
        else 'Расхождение баланса'
      end as e_reason
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
    join latest_item_meta lm on lm.item_code = l.code
    where (l.report_id = v_latest_report_id and l.closing_qty < 0)
       or (l.expense_qty > l.opening_qty + l.receipt_qty + 0.001)
       or (abs((l.opening_qty + l.receipt_qty - l.expense_qty) - l.closing_qty) > 0.01)
  ),
  error_anomalies as (
    select distinct on (re.item_code)
      'errors'::text as a_type,
      re.item_code,
      re.item_name,
      re.item_unit,
      re.item_category,
      null::date as w_start,
      null::date as w_end,
      re.cur_qty,
      re.avail_qty as base_qty,
      null::numeric as calc_ratio,
      (re.cur_qty - re.avail_qty)::numeric as d_qty,
      0::numeric as cur_sum,
      0::numeric as base_sum,
      0::numeric as d_sum,
      re.c_qty,
      re.c_sum,
      null::int as d_no_exp,
      re.e_reason,
      re.r_date
    from raw_errors re
    order by re.item_code, re.prio asc, re.r_date desc, re.rep_id desc
  ),
  -- 5. Скачок в деньгах (money_jump): всего по всем позициям и по каждой категории
  last_money_all as (
    select coalesce(sum(l.expense_sum), 0)::numeric as cur_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    where v_last_week_start is not null
      and wr.w_start = v_last_week_start
  ),
  prev_money_all as (
    select (coalesce(sum(l.expense_sum), 0) / nullif(v_prev_week_count, 0))::numeric as base_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    join prev_week_starts pw on pw.w_start = wr.w_start
    where v_prev_week_count >= 3
  ),
  last_money_cat as (
    select
      public.normalize_category(coalesce(nullif(btrim(l.category), ''), i.category, '')) as cat_name,
      sum(l.expense_sum)::numeric as cur_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    left join public.ogf_items i on i.code = l.code
    where v_last_week_start is not null
      and wr.w_start = v_last_week_start
    group by public.normalize_category(coalesce(nullif(btrim(l.category), ''), i.category, ''))
  ),
  prev_money_cat as (
    select
      public.normalize_category(coalesce(nullif(btrim(l.category), ''), i.category, '')) as cat_name,
      (sum(l.expense_sum) / nullif(v_prev_week_count, 0))::numeric as base_sum
    from public.ogf_ledger l
    join in_week_reports wr on wr.id = l.report_id
    join prev_week_starts pw on pw.w_start = wr.w_start
    left join public.ogf_items i on i.code = l.code
    where v_prev_week_count >= 3
    group by public.normalize_category(coalesce(nullif(btrim(l.category), ''), i.category, ''))
  ),
  money_jump_anomalies as (
    select
      'money_jump'::text as a_type,
      '__ALL__'::text as item_code,
      'Все позиции'::text as item_name,
      ''::text as item_unit,
      null::text as item_category,
      v_last_week_start as w_start,
      (v_last_week_start + 6)::date as w_end,
      0::numeric as cur_qty,
      0::numeric as base_qty,
      round((la.cur_sum / pa.base_sum)::numeric, 4) as calc_ratio,
      0::numeric as d_qty,
      la.cur_sum,
      pa.base_sum,
      (la.cur_sum - pa.base_sum)::numeric as d_sum,
      0::numeric as c_qty,
      0::numeric as c_sum,
      null::int as d_no_exp,
      null::text as e_reason,
      null::date as r_date
    from last_money_all la
    cross join prev_money_all pa
    where v_prev_week_count >= 3
      and pa.base_sum > 0
      and (la.cur_sum / pa.base_sum) >= v_money_jump_ratio

    union all

    select
      'money_jump'::text as a_type,
      '__CAT__:' || lc_cat.cat_name as item_code,
      lc_cat.cat_name as item_name,
      ''::text as item_unit,
      lc_cat.cat_name as item_category,
      v_last_week_start as w_start,
      (v_last_week_start + 6)::date as w_end,
      0::numeric as cur_qty,
      0::numeric as base_qty,
      round((lc_cat.cur_sum / pc_cat.base_sum)::numeric, 4) as calc_ratio,
      0::numeric as d_qty,
      lc_cat.cur_sum,
      pc_cat.base_sum,
      (lc_cat.cur_sum - pc_cat.base_sum)::numeric as d_sum,
      0::numeric as c_qty,
      0::numeric as c_sum,
      null::int as d_no_exp,
      null::text as e_reason,
      null::date as r_date
    from last_money_cat lc_cat
    join prev_money_cat pc_cat on pc_cat.cat_name = lc_cat.cat_name
    where v_prev_week_count >= 3
      and pc_cat.base_sum > 0
      and (lc_cat.cur_sum / pc_cat.base_sum) >= v_money_jump_ratio
  ),
  all_anomalies as (
    select
      *,
      case when a_type = 'real_growth' then 1 else 2 end as sec_order,
      coalesce(calc_ratio, 0) as sort_primary,
      coalesce(d_qty, 0) as sort_secondary
    from growth_anomalies
    union all
    select *, 3 as sec_order, coalesce(base_qty, 0) as sort_primary, coalesce(c_qty, 0) as sort_secondary from stop_anomalies
    union all
    select *, 4 as sec_order, coalesce(c_sum, 0) as sort_primary, coalesce(c_qty, 0) as sort_secondary from stale_anomalies
    union all
    select *, 5 as sec_order, coalesce(abs(c_qty), 0) as sort_primary, coalesce(abs(d_qty), 0) as sort_secondary from error_anomalies
    union all
    select *, 6 as sec_order, case when item_code = '__ALL__' then 1000000 else coalesce(calc_ratio, 0) end as sort_primary, coalesce(d_sum, 0) as sort_secondary from money_jump_anomalies
  )
  select
    aa.a_type,
    aa.item_code,
    aa.item_name,
    aa.item_unit,
    aa.item_category,
    aa.w_start,
    aa.w_end,
    aa.cur_qty,
    aa.base_qty,
    aa.calc_ratio,
    aa.d_qty,
    aa.cur_sum,
    aa.base_sum,
    aa.d_sum,
    aa.c_qty,
    aa.c_sum,
    aa.d_no_exp,
    aa.e_reason,
    aa.r_date
  from all_anomalies aa
  order by aa.sec_order asc, aa.sort_primary desc, aa.sort_secondary desc, aa.item_name asc;
end;
$$;

revoke all on function public.normalize_category(text) from public, anon, authenticated;
grant execute on function public.normalize_category(text) to service_role;

revoke all on function public.ogf_consumption(int, text) from public, anon, authenticated;
grant execute on function public.ogf_consumption(int, text) to service_role;

revoke all on function public.ogf_daily(text, int) from public, anon, authenticated;
grant execute on function public.ogf_daily(text, int) to service_role;

revoke all on function public.ogf_search_all_items(text, int, int) from public, anon, authenticated;
grant execute on function public.ogf_search_all_items(text, int, int) to service_role;

revoke all on function public.ogf_weeks(int) from public, anon, authenticated;
grant execute on function public.ogf_weeks(int) to service_role;

revoke all on function public.ogf_analysis_meta() from public, anon, authenticated;
grant execute on function public.ogf_analysis_meta() to service_role;

revoke all on function public.ogf_anomalies() from public, anon, authenticated;
grant execute on function public.ogf_anomalies() to service_role;

-- Разовая безопасная очистка ошибочно попавших итоговых и групповых строк из ogf_ledger
delete from public.ogf_ledger as l
where coalesce(btrim(l.code), '') = ''
   or btrim(l.code) !~ '^\d+$'
   or lower(btrim(l.name)) in ('итого')
   or left(btrim(l.name), 1) = '_'
   or lower(btrim(l.name)) = 'отделение огф'
   or exists (
     select 1
     from public.ogf_reports as r
     where r.id = l.report_id
       and lower(btrim(l.name)) = lower(btrim(r.warehouse))
   );

-- Миграция заполнения каталога ogf_items из уже загруженных отчётов ogf_ledger
-- (для каждого code берётся последнее непустое значение category и mnn)
with latest_base as (
  select distinct on (btrim(l.code))
    btrim(l.code) as code,
    btrim(l.name) as name,
    btrim(l.unit) as unit
  from public.ogf_ledger l
  join public.ogf_reports r on r.id = l.report_id
  where nullif(btrim(l.code), '') is not null
  order by btrim(l.code), r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
),
latest_cat as (
  select distinct on (btrim(l.code))
    btrim(l.code) as code,
    nullif(btrim(l.category), '') as category
  from public.ogf_ledger l
  join public.ogf_reports r on r.id = l.report_id
  where nullif(btrim(l.code), '') is not null
    and nullif(btrim(l.category), '') is not null
  order by btrim(l.code), r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
),
latest_mnn as (
  select distinct on (btrim(l.code))
    btrim(l.code) as code,
    nullif(btrim(l.mnn), '') as mnn
  from public.ogf_ledger l
  join public.ogf_reports r on r.id = l.report_id
  where nullif(btrim(l.code), '') is not null
    and nullif(btrim(l.mnn), '') is not null
  order by btrim(l.code), r.date_to desc, r.date_from desc, r.uploaded_at desc, r.id desc
)
insert into public.ogf_items (code, name, unit, category, mnn, updated_at)
select
  lb.code,
  coalesce(lb.name, ''),
  coalesce(lb.unit, ''),
  lc.category,
  lm.mnn,
  now()
from latest_base lb
left join latest_cat lc on lc.code = lb.code
left join latest_mnn lm on lm.code = lb.code
on conflict (code) do update set
  name = coalesce(nullif(btrim(excluded.name), ''), ogf_items.name),
  unit = coalesce(nullif(btrim(excluded.unit), ''), ogf_items.unit),
  category = coalesce(nullif(btrim(excluded.category), ''), ogf_items.category),
  mnn = coalesce(nullif(btrim(excluded.mnn), ''), ogf_items.mnn),
  updated_at = now();

-- Обновляем кэш схемы PostgREST, чтобы новые таблицы, колонки и RPC сразу стали доступны API
notify pgrst, 'reload schema';
