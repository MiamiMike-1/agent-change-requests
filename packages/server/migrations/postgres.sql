-- Agent Change Requests: tables for a Postgres-backed ChangeRequestStore (Supabase included).
-- Apply with your normal migration process. Only the server should read or write these
-- tables: row level security is on and no policies are created, so the anon and
-- authenticated roles cannot reach them. Use the service role from server code.

create table if not exists acr_change_requests (
  request_id      text primary key,
  principal       text not null,
  idempotency_key text not null,
  status          text not null,
  about           text not null default 'app' check (about in ('app', 'spec')),
  unread          boolean not null default false,
  -- Copy of record.revision. Update with "where request_id = $1 and revision = $2"
  -- and treat zero rows updated as a stale write (return false from update()).
  revision        integer not null default 1,
  created_at      timestamptz not null,
  updated_at      timestamptz not null,
  -- The full ChangeRequestRecord as JSON. The columns above are copies for querying.
  record          jsonb not null,
  unique (principal, idempotency_key)
);

create index if not exists acr_change_requests_inbox
  on acr_change_requests (principal, updated_at desc, request_id);
create index if not exists acr_change_requests_created
  on acr_change_requests (principal, created_at);
create index if not exists acr_change_requests_unread
  on acr_change_requests (principal) where unread;

create table if not exists acr_gaps (
  id        bigint generated always as identity primary key,
  principal text not null,
  target    text not null,
  reason    text not null,
  at        timestamptz not null
);

create index if not exists acr_gaps_principal_at on acr_gaps (principal, at);

alter table acr_change_requests enable row level security;
alter table acr_gaps enable row level security;

-- The changes feed (SEP section 12) and how far each principal has read it.
-- appendChange() inserts and returns the generated seq.
create table if not exists acr_change_feed (
  seq       bigint generated always as identity primary key,
  change_id text not null unique,
  -- The ChangeRecord as JSON, without seq.
  record    jsonb not null
);

create table if not exists acr_change_feed_readers (
  principal text primary key,
  seen_seq  bigint not null,
  muted     boolean not null default false
);

alter table acr_change_feed enable row level security;
alter table acr_change_feed_readers enable row level security;

-- Server 0.26.0: duplicate links. Run this file again on upgrade; every step can be repeated.
-- duplicate_of copies record.duplicateOf on a request marked duplicate, and is the only
-- record of a merge: demand and the outcome a duplicate's requester sees are read through it.
alter table acr_change_requests add column if not exists duplicate_of text;

-- Some drivers stored a record as a quoted JSON string; make those JSON objects again so
-- SQL can read inside them.
update acr_change_requests set record = (record #>> '{}')::jsonb where jsonb_typeof(record) = 'string';

update acr_change_requests
   set duplicate_of = record ->> 'duplicateOf'
 where status = 'duplicate' and duplicate_of is null;

create index if not exists acr_change_requests_duplicate_of
  on acr_change_requests (duplicate_of) where duplicate_of is not null;

-- Keeps duplicate_of in step with the record whoever writes it, so a server still on 0.25
-- during a rolling deploy cannot leave a merge out of the index.
create or replace function acr_change_requests_set_duplicate_of() returns trigger
language plpgsql
as $$
declare
  v_record jsonb := new.record;
begin
  if jsonb_typeof(v_record) = 'string' then v_record := (v_record #>> '{}')::jsonb; end if;
  new.duplicate_of := case when new.status = 'duplicate' then v_record ->> 'duplicateOf' end;
  return new;
end;
$$;

drop trigger if exists acr_change_requests_duplicate_of on acr_change_requests;
create trigger acr_change_requests_duplicate_of
  before insert or update on acr_change_requests
  for each row execute function acr_change_requests_set_duplicate_of();

-- Marks a request a duplicate of survivor as one step. Both rows are locked (in request_id
-- order, so two calls never deadlock), then the survivor must exist and not be duplicate,
-- declined or withdrawn, and the request must still be at the expected revision. Returns
-- 'linked', 'stale', 'survivor_closed' or 'not_found'. Because a link only ever points at a
-- request that is not itself a duplicate, merges running at once cannot close a circle.
create or replace function acr_link_duplicate(
  p_request_id        text,
  p_expected_revision integer,
  p_survivor_id       text,
  p_revision          integer,
  p_unread            boolean,
  p_updated_at        timestamptz,
  p_about             text,
  p_record            text
) returns text
language plpgsql
security invoker
as $$
declare
  v_survivor_status  text;
  v_request_revision integer;
begin
  if p_request_id = p_survivor_id then return 'survivor_closed'; end if;
  perform 1 from acr_change_requests
    where request_id in (p_request_id, p_survivor_id)
    order by request_id
    for update;
  select status into v_survivor_status from acr_change_requests where request_id = p_survivor_id;
  if not found then return 'not_found'; end if;
  select revision into v_request_revision from acr_change_requests where request_id = p_request_id;
  if not found then return 'not_found'; end if;
  if v_survivor_status in ('duplicate', 'declined', 'withdrawn') then return 'survivor_closed'; end if;
  if v_request_revision <> p_expected_revision then return 'stale'; end if;
  update acr_change_requests
     set status = 'duplicate', about = p_about, unread = p_unread, revision = p_revision,
         updated_at = p_updated_at, record = p_record::jsonb, duplicate_of = p_survivor_id
   where request_id = p_request_id;
  -- A role that row level security hides the row from updates nothing.
  if not found then return 'stale'; end if;
  return 'linked';
end;
$$;

-- It runs with the caller's rights, so a role without access to the table gets nothing from
-- it. On Supabase, also take it away from the anon and authenticated roles: only the
-- service role calls it.
do $$
declare
  fn text := 'acr_link_duplicate(text, integer, text, integer, boolean, timestamptz, text, text)';
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke execute on function ' || fn || ' from public, anon';
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'revoke execute on function ' || fn || ' from authenticated';
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute 'grant execute on function ' || fn || ' to service_role';
    end if;
  end if;
end;
$$;

-- PostgREST (Supabase's API) picks up the new function on its next schema reload; this asks
-- for one now. Without a listener it does nothing.
notify pgrst, 'reload schema';
