-- Keep model output out of the leaderboard read path. Only the play RPC needs it.
begin;

create table if not exists public.mpg_board_rows (
  store text not null,
  id text not null,
  synced_at timestamptz not null,
  data jsonb not null,
  primary key (store, id)
);
alter table public.mpg_board_rows enable row level security;
revoke all on public.mpg_board_rows from public, anon, authenticated;

-- Project all versions so config changes, carry-forward and discovery stay live.
create or replace function public.mpg_board_metadata(p_store text, payload jsonb)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  -- Extract the root once so each field lookup uses the same detoasted value.
  d jsonb := payload #> '{}';
  body text;
  usage jsonb;
begin
  if d ? '__tombstone' or jsonb_typeof(d) <> 'object' then
    return null;
  end if;
  if p_store = 'models' then
    return (select to_jsonb(m) from jsonb_to_record(d) as m(
      sort_order text, display_name text, provider text, openrouter_id text,
      source text, reasoning_level text, color text, archived text
    ));
  end if;

  body := coalesce(d->>'output', '');
  if d->>'usage_json' ~ '^\s*\{' and pg_input_is_valid(d->>'usage_json', 'jsonb') then
    usage := (d->>'usage_json')::jsonb;
    usage := jsonb_build_object('cost', usage->>'cost', 'prompt_tokens', usage->>'prompt_tokens',
                                'completion_tokens', usage->>'completion_tokens');
  end if;
  return jsonb_strip_nulls(jsonb_build_object(
    'model_id', d->>'model_id', 'test_id', d->>'test_id', 'status', d->>'status',
    'benchmark_version', d->>'benchmark_version', 'batch_id', d->>'batch_id',
    'created', d->>'created', 'duration_ms', d->>'duration_ms',
    'score', d->>'score', 'correctness', d->>'correctness', 'quality', d->>'quality',
    'error', left(d->>'error', 3), -- only the N/A prefix matters
    'usage_json', usage,
    'looks_html', coalesce(d->>'status', '') = 'complete'
      and length(trim(body)) > 40 and left(ltrim(body), 40) ~* '<!doctype|<html|```'
  ));
end;
$$;
revoke all on function public.mpg_board_metadata(text, jsonb) from public, anon, authenticated;

-- AFTER observes only writes accepted by the existing LWW trigger and its synced_at.
create or replace function public.mpg_sync_board_row()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  metadata jsonb;
begin
  if tg_op = 'TRUNCATE' then
    delete from public.mpg_board_rows;
    return null;
  end if;
  if tg_op <> 'INSERT' and old.store in ('results', 'models') then
    delete from public.mpg_board_rows where store = old.store and id = old.id;
  end if;
  if tg_op <> 'DELETE' and new.store in ('results', 'models') then
    metadata := public.mpg_board_metadata(new.store, new.data);
    if metadata is not null then
      insert into public.mpg_board_rows (store, id, synced_at, data)
      values (new.store, new.id, new.synced_at, metadata);
    end if;
  end if;
  return null;
end;
$$;
revoke all on function public.mpg_sync_board_row() from public, anon, authenticated;

-- Trigger installation serializes the backfill with writes until commit.
create or replace trigger mpg_rows_sync_board
  after insert or update or delete on public.mpg_rows
  for each row execute function public.mpg_sync_board_row();
create or replace trigger mpg_rows_clear_board
  after truncate on public.mpg_rows
  for each statement execute function public.mpg_sync_board_row();

delete from public.mpg_board_rows;
with projected as materialized (
  select store, id, synced_at, public.mpg_board_metadata(store, data) as data
  from public.mpg_rows where store in ('results', 'models')
)
insert into public.mpg_board_rows (store, id, synced_at, data)
select store, id, synced_at, data from projected where data is not null;

-- Preserve the installed RPC's scoring, pricing, JSON, owner and grants verbatim.
-- Match the live predicate exactly and fail the transaction if it has drifted.
do $migration$
declare
  ddl text := pg_get_functiondef('public.get_public_leaderboard()'::regprocedure);
  old_html constant text := $expr$(
      coalesce(r.data->>'status', '') = 'complete'
      and length(trim(coalesce(r.data->>'output', ''))) > 40
      and left(ltrim(coalesce(r.data->>'output', '')), 40) ~* '<!doctype|<html|```'
    ) as looks_html$expr$;
  new_html constant text := $expr$(r.data->>'looks_html')::boolean as looks_html$expr$;
begin
  ddl := replace(ddl, 'from public.mpg_rows ', 'from public.mpg_board_rows ');
  ddl := replace(ddl, old_html, new_html);
  if strpos(ddl, 'from public.mpg_board_rows r') = 0
     or strpos(ddl, 'from public.mpg_board_rows m') = 0
     or strpos(ddl, new_html) = 0 or strpos(ddl, 'public.mpg_rows') > 0 then
    raise exception 'Unexpected get_public_leaderboard definition';
  end if;
  execute ddl;
end;
$migration$;

commit;
