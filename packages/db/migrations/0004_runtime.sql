-- Runtime readiness: one row per background worker, stamped by the database.
create table worker_heartbeats (
  worker_id text primary key
    check (char_length(worker_id) between 1 and 128 and worker_id ~ '\S'),
  heartbeat_at timestamptz not null default now()
);
