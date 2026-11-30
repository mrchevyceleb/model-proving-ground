-- Server-maintained sync timestamp + atomic server-side LWW guard on mpg_rows
-- so studio peers can pull only rows synced since their last watermark instead
-- of re-downloading the full table on every poll cycle.
alter table public.mpg_rows
  add column if not exists synced_at timestamptz not null default pg_catalog.now();

alter table public.mpg_rows
  alter column synced_at set default pg_catalog.clock_timestamp();

create or replace function public.mpg_rows_touch_synced_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.updated_at < old.updated_at then
      return null;
    end if;
    if new.updated_at = old.updated_at and new.data is not distinct from old.data then
      return null;
    end if;
  end if;
  new.synced_at := pg_catalog.clock_timestamp();
  return new;
end;
$$;

drop trigger if exists mpg_rows_set_synced_at on public.mpg_rows;
create trigger mpg_rows_set_synced_at
  before insert or update on public.mpg_rows
  for each row
  execute function public.mpg_rows_touch_synced_at();

create index if not exists mpg_rows_synced_at_idx
  on public.mpg_rows (synced_at, store, id);

notify pgrst, 'reload schema';
