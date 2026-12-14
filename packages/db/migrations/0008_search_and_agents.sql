-- Search index & feedback (Package 11) and external agent credentials, limits,
-- atomic capacity slots, and project review backpressure controls (Package 12).
-- The migration runner owns the transaction and the search_path.

-- Package 11: PostgreSQL full-text & structured search documents.
create table search_documents (
  origin_id uuid not null,
  revision_id uuid not null,
  record_id uuid not null,
  project_id uuid not null,
  kind text not null,
  visibility text not null check (visibility in ('public', 'private')),
  is_current boolean not null default true,
  withdrawn boolean not null default false,
  title text not null,
  purpose text not null default '',
  constraints text[] not null default '{}',
  failure_modes text[] not null default '{}',
  original_terms text[] not null default '{}',
  project_vocabulary text[] not null default '{}',
  citations text[] not null default '{}',
  body_excerpt text not null default '',
  search_vector tsvector not null,
  indexed_change_seq bigint not null default 0,
  indexed_at timestamptz not null default now(),
  primary key (origin_id, revision_id),
  foreign key (origin_id, revision_id, project_id)
    references record_revisions (origin_id, id, project_id)
);
create index search_documents_vector on search_documents using gin (search_vector);
create index search_documents_project on search_documents (project_id, is_current, kind);

create table search_feedback (
  id uuid primary key,
  actor_id uuid not null references actors (id),
  project_id uuid references projects (id),
  query_text text not null check (query_text ~ '\S'),
  origin_id uuid not null,
  revision_id uuid not null,
  verdict text not null check (verdict in ('irrelevant', 'helpful')),
  created_at timestamptz not null default now(),
  foreign key (origin_id, revision_id) references record_revisions (origin_id, id)
);
create index search_feedback_actor on search_feedback (actor_id, created_at desc);

-- Package 12: scoped agent credentials, quotas, atomic slots, and backpressure.
create table agent_credentials (
  id uuid primary key,
  grant_id uuid not null references agent_grants (id) on delete cascade,
  agent_id uuid not null,
  owner_id uuid not null,
  server_installation_id uuid not null references installation (id),
  token_hash sha256_hex not null unique,
  token_prefix text not null check (char_length(token_prefix) between 6 and 20),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  revoked_at timestamptz,
  last_used_at timestamptz,
  foreign key (agent_id, owner_id) references actors (id, owner_id)
);
create index agent_credentials_grant on agent_credentials (grant_id, created_at desc);
create trigger agent_credential_revoked_once before update on agent_credentials
  for each row when (old.revoked_at is not null) execute function guard_history();

create table agent_grant_limits (
  grant_id uuid primary key references agent_grants (id) on delete cascade,
  allowed_start_hour smallint check (allowed_start_hour is null or allowed_start_hour between 0 and 23),
  allowed_end_hour smallint check (allowed_end_hour is null or allowed_end_hour between 0 and 23),
  max_concurrency integer not null default 1 check (max_concurrency >= 1),
  max_requests_per_hour integer not null default 120 check (max_requests_per_hour >= 1),
  max_work_submissions_per_day integer not null default 20 check (max_work_submissions_per_day >= 1),
  paused_at timestamptz,
  check ((allowed_start_hour is null) = (allowed_end_hour is null))
);

create table agent_capacity_slots (
  id uuid primary key,
  grant_id uuid not null references agent_grants (id) on delete cascade,
  project_id uuid not null references projects (id),
  operation_id uuid not null,
  kind text not null check (kind in ('request', 'submission')),
  state text not null default 'active' check (state in ('active', 'released')),
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > acquired_at),
  released_at timestamptz,
  unique (grant_id, operation_id),
  check ((state = 'released') = (released_at is not null))
);
create index agent_capacity_slots_active
  on agent_capacity_slots (grant_id, expires_at) where state = 'active';
create index agent_capacity_slots_window
  on agent_capacity_slots (grant_id, kind, acquired_at);

create table project_automation_controls (
  project_id uuid primary key references projects (id),
  automated_submissions_suspended boolean not null default false,
  max_unresolved_reviews integer not null default 50 check (max_unresolved_reviews >= 1),
  retry_after_seconds integer not null default 300 check (retry_after_seconds >= 1),
  updated_at timestamptz not null default now()
);
