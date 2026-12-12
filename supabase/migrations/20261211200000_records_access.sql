-- NOT APPLIED by this repository change. Review and run only after the owner
-- approves it. Requires 20261107120000_research_publisher.sql,
-- 20261107143000_oauth_token_store.sql, and 20261107170000_oauth_guard.sql.
-- Independent of 20261111223000_deal_publisher.sql, which stays unapplied.
--
-- Three things, all for the claude.ai custom connector:
--   1. hq_private.oauth_clients: dynamically registered OAuth clients (RFC 7591).
--      Only the two Claude callback URLs can ever be registered, and only
--      records scopes can ever sit on a row. A registration grants nothing by
--      itself: every token still needs the owner code at the consent page.
--   2. hq_private.owner_codes: extra owner codes, stored as SHA-256 hex only,
--      accepted next to the Netlify-held bootstrap code at the consent page and
--      the keys page. The plaintext is never written to the database.
--   3. Record functions: list/create/update rows in public.listings,
--      public.tasks, and public.notes, and append a showing to one listing's
--      data.showings list. Writes go straight in; there is no approval step,
--      per the owner's instruction.
--
-- hq_publisher gets no table privileges anywhere; it can only execute the
-- security definer functions below. anon and authenticated cannot execute any
-- of them. The OAuth token tables and publisher keys are untouched.

do $$ begin
  if to_regnamespace('hq_private') is null
     or to_regclass('hq_private.owner_config') is null
     or to_regclass('hq_private.oauth_throttle') is null
     or to_regclass('public.listings') is null
     or to_regclass('public.tasks') is null
     or to_regclass('public.notes') is null then
    raise exception 'preflight abort: publisher or records tables are missing';
  end if;
  if to_regclass('hq_private.oauth_clients') is not null
     or to_regclass('hq_private.owner_codes') is not null then
    raise exception 'preflight abort: records access objects already exist';
  end if;
end $$;

-- ── Dynamically registered OAuth clients ─────────────────────────────────────

create table hq_private.oauth_clients (
  client_id text primary key check (client_id ~ '^hqc_[A-Za-z0-9_-]{20,60}$'),
  client_name text not null default '' check (char_length(client_name) <= 120),
  redirect_uris text[] not null,
  scopes text[] not null,
  created_at timestamptz not null default now(),
  constraint oauth_clients_redirects check (
    cardinality(redirect_uris) between 1 and 3
    and redirect_uris <@ array[
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback'
    ]::text[]
  ),
  constraint oauth_clients_scopes check (
    cardinality(scopes) >= 1
    and scopes <@ array['records.read', 'records.write']::text[]
  )
);

alter table hq_private.oauth_clients enable row level security;
alter table hq_private.oauth_clients force row level security;
revoke all on table hq_private.oauth_clients from public, anon, authenticated, hq_publisher;

create or replace function hq_private.oauth_client_register(
  p_client_id text, p_client_name text, p_redirect_uris text[], p_scopes text[]
) returns jsonb
language plpgsql
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  created hq_private.oauth_clients%rowtype;
begin
  insert into hq_private.oauth_clients (client_id, client_name, redirect_uris, scopes)
  values (p_client_id, left(coalesce(p_client_name, ''), 120), p_redirect_uris, p_scopes)
  returning * into created;
  return jsonb_build_object(
    'ok', true, 'client_id', created.client_id, 'client_name', created.client_name,
    'redirect_uris', to_jsonb(created.redirect_uris), 'scopes', to_jsonb(created.scopes)
  );
exception
  when check_violation or invalid_text_representation then
    return jsonb_build_object('ok', false, 'error_code', 'invalid_client_metadata');
end;
$fn$;

create or replace function hq_private.oauth_client_get(p_client_id text)
returns table (client_id text, client_name text, redirect_uris text[], scopes text[])
language sql
stable
security definer
set search_path = hq_private, pg_temp
as $$
  select c.client_id, c.client_name, c.redirect_uris, c.scopes
  from hq_private.oauth_clients c
  where c.client_id = p_client_id;
$$;

-- ── Extra owner codes (hash only) ────────────────────────────────────────────

create table hq_private.owner_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  label text not null default '' check (char_length(label) <= 80),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

alter table hq_private.owner_codes enable row level security;
alter table hq_private.owner_codes force row level security;
revoke all on table hq_private.owner_codes from public, anon, authenticated, hq_publisher;

create or replace function hq_private.owner_code_check(p_hash text)
returns boolean
language sql
stable
security definer
set search_path = hq_private, pg_temp
as $$
  select exists (
    select 1 from hq_private.owner_codes c
    where c.code_hash = p_hash and c.revoked_at is null
  );
$$;

-- ── Records: list / create / update / showings ───────────────────────────────

-- Internal table map. Not granted to anyone; the caller can never name a table.
create or replace function hq_private.record_table(p_kind text)
returns regclass
language sql
immutable
set search_path = pg_temp
as $$
  select case p_kind
    when 'listing' then 'public.listings'::regclass
    when 'task' then 'public.tasks'::regclass
    when 'note' then 'public.notes'::regclass
    else null
  end;
$$;

create or replace function hq_private.record_list(p_kind text)
returns jsonb
language plpgsql
stable
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  t regclass := hq_private.record_table(p_kind);
  rows jsonb;
begin
  if t is null then
    return jsonb_build_object('ok', false, 'error_code', 'bad_kind');
  end if;
  if not hq_private.oauth_hit('records_read', 600, 3600) then
    return jsonb_build_object('ok', false, 'error_code', 'rate_limited');
  end if;
  execute format(
    'select coalesce(jsonb_agg(jsonb_build_object(''id'', r.id, ''data'', r.data) order by r.id), ''[]''::jsonb) '
    'from (select id, data from %s limit 200) r', t)
  into rows;
  return jsonb_build_object('ok', true, 'kind', p_kind, 'count', jsonb_array_length(rows), 'records', rows);
end;
$fn$;

create or replace function hq_private.record_create(p_kind text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  t regclass := hq_private.record_table(p_kind);
  new_id uuid;
begin
  if t is null then
    return jsonb_build_object('ok', false, 'error_code', 'bad_kind');
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    return jsonb_build_object('ok', false, 'error_code', 'invalid_payload');
  end if;
  if octet_length(p_data::text) > 65536 then
    return jsonb_build_object('ok', false, 'error_code', 'oversize');
  end if;
  if not hq_private.oauth_hit('records_write', 240, 3600) then
    return jsonb_build_object('ok', false, 'error_code', 'rate_limited');
  end if;
  execute format('insert into %s (data) values ($1) returning id', t)
  into new_id using p_data;
  return jsonb_build_object(
    'ok', true, 'kind', p_kind, 'id', new_id,
    'record', jsonb_build_object('id', new_id, 'data', p_data)
  );
end;
$fn$;

create or replace function hq_private.record_update(p_kind text, p_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  t regclass := hq_private.record_table(p_kind);
  merged jsonb;
begin
  if t is null then
    return jsonb_build_object('ok', false, 'error_code', 'bad_kind');
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    return jsonb_build_object('ok', false, 'error_code', 'invalid_payload');
  end if;
  if octet_length(p_patch::text) > 65536 then
    return jsonb_build_object('ok', false, 'error_code', 'oversize');
  end if;
  if not hq_private.oauth_hit('records_write', 240, 3600) then
    return jsonb_build_object('ok', false, 'error_code', 'rate_limited');
  end if;
  execute format('update %s set data = coalesce(data, ''{}''::jsonb) || $1 where id = $2 returning data', t)
  into merged using p_patch, p_id;
  if not found then
    return jsonb_build_object('ok', false, 'error_code', 'not_found');
  end if;
  return jsonb_build_object(
    'ok', true, 'kind', p_kind, 'id', p_id,
    'record', jsonb_build_object('id', p_id, 'data', merged)
  );
end;
$fn$;

-- Appends one showing to a listing's data.showings list, creating the list on
-- first use. Showings stay inside the listing row, which is what the HQ page
-- renders.
create or replace function hq_private.showing_add(p_listing_id uuid, p_showing jsonb)
returns jsonb
language plpgsql
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  merged jsonb;
begin
  if p_showing is null or jsonb_typeof(p_showing) <> 'object' then
    return jsonb_build_object('ok', false, 'error_code', 'invalid_payload');
  end if;
  if octet_length(p_showing::text) > 8192 then
    return jsonb_build_object('ok', false, 'error_code', 'oversize');
  end if;
  if not hq_private.oauth_hit('records_write', 240, 3600) then
    return jsonb_build_object('ok', false, 'error_code', 'rate_limited');
  end if;
  update public.listings
  set data = jsonb_set(
    coalesce(data, '{}'::jsonb), '{showings}',
    coalesce(data -> 'showings', '[]'::jsonb) || p_showing
  )
  where id = p_listing_id
  returning data into merged;
  if not found then
    return jsonb_build_object('ok', false, 'error_code', 'not_found');
  end if;
  return jsonb_build_object(
    'ok', true, 'kind', 'listing', 'id', p_listing_id,
    'record', jsonb_build_object('id', p_listing_id, 'data', merged)
  );
end;
$fn$;

revoke all on function hq_private.oauth_client_register(text, text, text[], text[]) from public, anon, authenticated;
revoke all on function hq_private.oauth_client_get(text) from public, anon, authenticated;
revoke all on function hq_private.owner_code_check(text) from public, anon, authenticated;
revoke all on function hq_private.record_table(text) from public, anon, authenticated, hq_publisher;
revoke all on function hq_private.record_list(text) from public, anon, authenticated;
revoke all on function hq_private.record_create(text, jsonb) from public, anon, authenticated;
revoke all on function hq_private.record_update(text, uuid, jsonb) from public, anon, authenticated;
revoke all on function hq_private.showing_add(uuid, jsonb) from public, anon, authenticated;
grant execute on function hq_private.oauth_client_register(text, text, text[], text[]) to hq_publisher;
grant execute on function hq_private.oauth_client_get(text) to hq_publisher;
grant execute on function hq_private.owner_code_check(text) to hq_publisher;
grant execute on function hq_private.record_list(text) to hq_publisher;
grant execute on function hq_private.record_create(text, jsonb) to hq_publisher;
grant execute on function hq_private.record_update(text, uuid, jsonb) to hq_publisher;
grant execute on function hq_private.showing_add(uuid, jsonb) to hq_publisher;

comment on table hq_private.oauth_clients is
  'Dynamically registered OAuth clients (RFC 7591). Only the Claude callback URLs and only records scopes can sit on a row. A row grants nothing without the owner code at the consent page.';
comment on table hq_private.owner_codes is
  'Extra owner codes accepted at the consent page and the keys page. SHA-256 hex only; the plaintext is never stored.';
comment on function hq_private.record_create(text, jsonb) is
  'Writes one listing, task, or note row for the bound owner. No approval step, per the owner instruction of 2026-12-11.';
