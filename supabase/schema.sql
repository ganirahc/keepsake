-- Keepsake sync schema. Paste this whole file into Supabase -> SQL Editor -> Run.
-- Safe to run more than once.

create table if not exists public.records (
  user_id    uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  kind       text        not null check (kind in ('item', 'collection')),
  id         text        not null,
  data       jsonb       not null default '{}'::jsonb,
  updated_at bigint      not null,                     -- client time (ms), decides which edit wins
  deleted    boolean     not null default false,       -- deletes sync as tombstones
  server_ts  timestamptz not null default now(),       -- server time, used to fetch "what's new"
  primary key (user_id, kind, id)
);

create index if not exists records_user_server_ts on public.records (user_id, server_ts);

-- Stamp every insert/update with the server's clock.
create or replace function public.keepsake_touch()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.server_ts := now();
  return new;
end $$;

drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records
  for each row execute function public.keepsake_touch();

-- Row-level security: every person can only ever see and change their own rows.
alter table public.records enable row level security;

drop policy if exists "own rows: select" on public.records;
drop policy if exists "own rows: insert" on public.records;
drop policy if exists "own rows: update" on public.records;
drop policy if exists "own rows: delete" on public.records;

create policy "own rows: select" on public.records for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own rows: insert" on public.records for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "own rows: update" on public.records for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows: delete" on public.records for delete to authenticated
  using (user_id = (select auth.uid()));
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.records to authenticated;
