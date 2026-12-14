-- Delivery schema: the change outbox, recipient notifications, audit, and jobs.
-- The migration runner owns the transaction and the search_path.

-- Transactional outbox. project_changes is the ledger; this table is its
-- delivery queue. The trigger below inserts one row per change in the same
-- transaction, so a committed change never lacks a pending row and a rolled
-- back change never leaves one. Rows hold pointers only, never payload: a
-- worker joins project_changes for the type, revision, actor, and operation.

create table pending_notifications (
  project_id uuid not null,
  change_seq bigint not null,
  state text not null default 'pending'
    check (state in ('pending', 'processing', 'done', 'failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  claim_token uuid,
  claim_expires_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (project_id, change_seq),
  check ((claim_token is null) = (claim_expires_at is null)),
  check (state <> 'processing' or claim_token is not null),
  check (state = 'processing' or claim_token is null),
  foreign key (project_id, change_seq) references project_changes (project_id, seq)
);

-- Workers claim due rows, then reclaim rows whose lease has expired.
create index pending_notifications_due on pending_notifications
  (next_attempt_at, project_id, change_seq) where state = 'pending';
create index pending_notifications_lease_expiry on pending_notifications
  (claim_expires_at, project_id, change_seq) where state = 'processing';

create function queue_change_notification() returns trigger
language plpgsql set search_path from current as $$
begin
  insert into pending_notifications (project_id, change_seq)
  values (new.project_id, new.seq);
  return null;
end $$;

-- Runs after the seq trigger, so new.seq is already assigned.
create trigger pending_notification_for_change after insert on project_changes
  for each row execute function queue_change_notification();

-- One inbox row per recipient per change. The primary key is the dedupe key:
-- a retried fan-out cannot create a second row for the same recipient.
-- The change's actor is on project_changes.write_actor_id.

create table notifications (
  recipient_actor_id uuid not null,
  recipient_kind text not null generated always as ('human') stored,
  project_id uuid not null,
  change_seq bigint not null,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (recipient_actor_id, project_id, change_seq),
  foreign key (recipient_actor_id, recipient_kind) references actors (id, kind),
  foreign key (project_id, change_seq) references project_changes (project_id, seq)
);
create index notifications_recipient_recent on notifications
  (recipient_actor_id, created_at desc);

-- Minimal audit trail for user actions. There is no payload column, so no
-- secret or private text can be stored here. The composite key pins each
-- event to the operation, opened by its actor, that performed the action.

create table audit_events (
  id uuid primary key,
  actor_id uuid not null,
  operation_id uuid not null,
  project_id uuid references projects (id),
  action text not null check (action ~ '^[a-z_]+\.[a-z_]+$'),
  created_at timestamptz not null default now(),
  foreign key (actor_id, operation_id) references operations (actor_id, id)
);
create index audit_events_actor on audit_events (actor_id, created_at);
create index audit_events_project on audit_events (project_id, created_at);

create trigger audit_event_append_only before update or delete on audit_events
  for each row execute function guard_history();
create trigger audit_event_no_truncate before truncate on audit_events
  for each statement execute function guard_history();

-- General worker jobs. payload is an object of pointers the worker needs;
-- callers must not put secrets or private text in it. dedupe_key is unique
-- per kind, and null keys never dedupe. A lease is held exactly while the
-- job is processing: claim_token and claim_expires_at move together.

create table jobs (
  id uuid primary key,
  kind text not null check (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  dedupe_key text check (dedupe_key ~ '\S'),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  state text not null default 'pending'
    check (state in ('pending', 'processing', 'done', 'failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  claim_token uuid,
  claim_expires_at timestamptz,
  available_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (kind, dedupe_key),
  check ((claim_token is null) = (claim_expires_at is null)),
  check (state <> 'processing' or claim_token is not null),
  check (state = 'processing' or claim_token is null),
  check (completed_at is null or state = 'done')
);
create index jobs_due on jobs (available_at, created_at) where state = 'pending';
create index jobs_kind_due on jobs (kind, available_at, created_at)
  where state = 'pending';
create index jobs_lease_expiry on jobs (claim_expires_at, created_at)
  where state = 'processing';
