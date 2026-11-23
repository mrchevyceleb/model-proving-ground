create table public.mpg_rows (
    store text not null,
    id text not null,
    data jsonb not null,
    updated_at timestamptz not null default now(),
    primary key (store, id)
);

-- Retained for schema compatibility. The current studio sync never uses this lock.
create table public.mpg_lock (
    id integer primary key default 1 check (id = 1),
    instance_id text,
    host text,
    pid integer,
    heartbeat_at timestamptz
);

alter table public.mpg_rows enable row level security;
alter table public.mpg_lock enable row level security;

grant all on public.mpg_rows, public.mpg_lock to anon, authenticated, service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('mpg-trailers', 'mpg-trailers', false, 8388608,
        array['application/octet-stream', 'application/json']);
