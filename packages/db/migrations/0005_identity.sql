-- Identity schema: local accounts, sessions, invitations, recovery, and project policies.
-- The migration runner owns the transaction and the search_path.
-- Passwords and tokens are stored only as hashes.

-- bootstrap_singleton is true for the first administrator and null otherwise,
-- so a second bootstrap cannot commit.
create table local_accounts (
  actor_id uuid primary key,
  actor_kind text not null generated always as ('human') stored,
  username text not null unique check (username ~ '^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$'),
  password_hash text not null check (password_hash ~ '\S'),
  is_admin boolean not null default false,
  bootstrap_singleton boolean unique check (bootstrap_singleton),
  created_at timestamptz not null default now(),
  password_updated_at timestamptz not null default now(),
  foreign key (actor_id, actor_kind) references actors (id, kind)
);

create table sessions (
  id uuid primary key,
  actor_id uuid not null references local_accounts (actor_id),
  token_hash sha256_hex not null unique,
  label text check (label is null or (char_length(label) <= 120 and label ~ '\S')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  revoked_at timestamptz,
  last_seen_at timestamptz not null default now()
);
create index sessions_actor_recent on sessions (actor_id, created_at desc);
create index sessions_expiry on sessions (expires_at) where revoked_at is null;
create trigger session_revoked_once before update on sessions
  for each row when (old.revoked_at is not null) execute function guard_history();

create table invitations (
  id uuid primary key,
  token_hash sha256_hex not null unique,
  created_by_actor_id uuid not null references local_accounts (actor_id),
  note text check (note is null or (char_length(note) <= 200 and note ~ '\S')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  consumed_at timestamptz,
  consumed_by_actor_id uuid references local_accounts (actor_id),
  revoked_at timestamptz,
  check ((consumed_at is null) = (consumed_by_actor_id is null)),
  check (not (consumed_at is not null and revoked_at is not null))
);
create trigger invitation_settled_once before update on invitations
  for each row when (old.consumed_at is not null or old.revoked_at is not null)
  execute function guard_history();

-- Backup codes may last until used. Operator resets always expire.
create table recovery_tokens (
  id uuid primary key,
  actor_id uuid not null references local_accounts (actor_id),
  token_hash sha256_hex not null unique,
  kind text not null check (kind in ('backup_code', 'operator_reset')),
  created_by_actor_id uuid references local_accounts (actor_id),
  created_at timestamptz not null default now(),
  expires_at timestamptz check (expires_at is null or expires_at > created_at),
  consumed_at timestamptz,
  revoked_at timestamptz,
  check (kind <> 'operator_reset' or expires_at is not null),
  check (not (consumed_at is not null and revoked_at is not null))
);
create index recovery_tokens_actor on recovery_tokens (actor_id)
  where consumed_at is null and revoked_at is null;
create trigger recovery_token_settled_once before update on recovery_tokens
  for each row when (old.consumed_at is not null or old.revoked_at is not null)
  execute function guard_history();

create table project_policies (
  project_id uuid primary key references projects (id),
  participation_rules text not null check (participation_rules ~ '\S'),
  permitted_tools text[] not null check (array_position(permitted_tools, null) is null),
  evidence_criteria text not null check (evidence_criteria ~ '\S'),
  min_independent_reviewers integer not null default 1 check (min_independent_reviewers >= 1),
  require_human_decision boolean not null default true check (require_human_decision),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  updated_at timestamptz not null default now(),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create trigger open_operation before insert or update on project_policies
  for each row execute function require_open_operation();

do $$
declare
  t text;
begin
  foreach t in array array['local_accounts', 'project_policies'] loop
    execute format('create trigger no_delete before delete on %I
      for each row execute function guard_history()', t);
    execute format('create trigger no_truncate before truncate on %I
      for each statement execute function guard_history()', t);
  end loop;
end $$;

-- Checked at commit, so one transaction may transfer ownership in any order.
-- The project row serializes two owners who leave at the same time.
create function require_project_owner() returns trigger
language plpgsql set search_path from current as $$
begin
  if tg_op = 'DELETE' or new.role <> 'owner' then
    perform from projects where id = old.project_id for no key update;
    if not exists (
      select 1 from memberships where project_id = old.project_id and role = 'owner'
    ) then
      raise exception 'project must keep at least one owner'
        using errcode = 'restrict_violation';
    end if;
  end if;
  return null;
end $$;

create constraint trigger membership_owner_kept after update or delete on memberships
  deferrable initially deferred
  for each row when (old.role = 'owner') execute function require_project_owner();
