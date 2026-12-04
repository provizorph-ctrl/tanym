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
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by bigint,
  last_admin_notified_at timestamptz
);

-- Миграция для существующих таблиц bot_users без колонок модуля ОГФ
alter table bot_users add column if not exists ogf_access boolean not null default false;
alter table bot_users add column if not exists ogf_subscribed boolean not null default false;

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

-- Включаем RLS на таблицах ОГФ без публичных политик (доступ только через service_role)
alter table ogf_reports enable row level security;
alter table ogf_ledger enable row level security;

revoke all on public.ogf_reports from public, anon, authenticated;
revoke all on public.ogf_ledger from public, anon, authenticated;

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
  l.category,
  l.mnn,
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
    nullif(r->>'category', ''),
    nullif(r->>'mnn', ''),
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

  return jsonb_build_object(
    'report_id', v_report_id,
    'replaced', v_replaced,
    'items_count', v_items_count,
    'overlapped_periods', coalesce(v_overlap_list, '')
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
      l.category as item_category,
      l.mnn as item_mnn
    from public.ogf_ledger l
    join win_reports wr on wr.id = l.report_id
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
      l.mnn
    from public.ogf_ledger l
    join public.ogf_reports r on r.id = l.report_id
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

revoke all on function public.ogf_consumption(int, text) from public, anon, authenticated;
grant execute on function public.ogf_consumption(int, text) to service_role;

revoke all on function public.ogf_daily(text, int) from public, anon, authenticated;
grant execute on function public.ogf_daily(text, int) to service_role;

revoke all on function public.ogf_search_all_items(text, int, int) from public, anon, authenticated;
grant execute on function public.ogf_search_all_items(text, int, int) to service_role;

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

-- Обновляем кэш схемы PostgREST, чтобы новые таблицы, колонки и RPC сразу стали доступны API
notify pgrst, 'reload schema';
