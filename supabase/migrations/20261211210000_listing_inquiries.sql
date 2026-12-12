-- NOT APPLIED by this repository change. Run after
-- 20261211200000_records_access.sql.
--
-- hq_private.inquiry_add: stores one person who inquired about a listing,
-- with their contact info, on that listing's data.inquiries list. Same shape
-- and rules as showing_add. Owner instruction of 2026-12-11: writes go
-- straight in, no approval step.

do $$ begin
  if to_regclass('public.listings') is null
     or to_regnamespace('hq_private') is null then
    raise exception 'preflight abort: records access migration is missing';
  end if;
  if to_regprocedure('hq_private.inquiry_add(uuid,jsonb)') is not null then
    raise exception 'preflight abort: inquiry_add already exists';
  end if;
end $$;

create or replace function hq_private.inquiry_add(p_listing_id uuid, p_inquiry jsonb)
returns jsonb
language plpgsql
security definer
set search_path = hq_private, pg_temp
as $fn$
declare
  merged jsonb;
begin
  if p_inquiry is null or jsonb_typeof(p_inquiry) <> 'object' then
    return jsonb_build_object('ok', false, 'error_code', 'invalid_payload');
  end if;
  if octet_length(p_inquiry::text) > 8192 then
    return jsonb_build_object('ok', false, 'error_code', 'oversize');
  end if;
  if not hq_private.oauth_hit('records_write', 240, 3600) then
    return jsonb_build_object('ok', false, 'error_code', 'rate_limited');
  end if;
  update public.listings
  set data = jsonb_set(
    coalesce(data, '{}'::jsonb), '{inquiries}',
    coalesce(data -> 'inquiries', '[]'::jsonb) || p_inquiry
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

revoke all on function hq_private.inquiry_add(uuid, jsonb) from public, anon, authenticated;
grant execute on function hq_private.inquiry_add(uuid, jsonb) to hq_publisher;

comment on function hq_private.inquiry_add(uuid, jsonb) is
  'Appends one inquirer (name, phone, email, note) to a listing''s data.inquiries list. No approval step, per the owner instruction of 2026-12-11.';
