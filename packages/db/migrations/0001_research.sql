-- Research schema: identities, rights, immutable records, and the write ledger.
-- The migration runner owns the transaction and the search_path.
-- Request shape is validated by packages/contracts. This file enforces what
-- needs other rows, must survive races, or must never change.

create domain sha256_hex as text check (value ~ '^[0-9a-f]{64}$');

-- Shared triggers. Each function keeps the search_path it was created with.

-- Arguments name the columns that may change. Deletes and truncates never may.
create function guard_history() returns trigger
language plpgsql set search_path from current as $$
begin
  if tg_op = 'UPDATE' and tg_nargs > 0 then
    if to_jsonb(new) - tg_argv = to_jsonb(old) - tg_argv then
      return null;
    end if;
  end if;
  raise exception '% on % would change history', tg_op, tg_table_name
    using errcode = 'restrict_violation';
end $$;

-- An open operation is visible only to the transaction that started it, so this
-- also proves the row commits together with its ledger entry.
create function require_open_operation() returns trigger
language plpgsql set search_path from current as $$
begin
  perform from operations
  where actor_id = new.write_actor_id
    and id = new.write_operation_id
    and completed_at is null;
  if not found then
    raise exception '% needs an operation opened in this transaction', tg_table_name
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

-- Identity

-- This server's origin ID. It moves with the database when the host changes.
create table installation (
  id uuid primary key,
  singleton boolean not null default true unique check (singleton),
  created_at timestamptz not null default now()
);

-- Local accounts and agents. External contributors exist only as claims inside
-- revision documents and can never hold a membership or grant.
create table actors (
  id uuid primary key,
  kind text not null check (kind in ('human', 'agent')),
  display_name text not null check (display_name ~ '\S'),
  owner_id uuid,
  owner_kind text generated always as (case when owner_id is not null then 'human' end) stored,
  created_at timestamptz not null default now(),
  suspended_at timestamptz,
  unique (id, kind),
  unique (id, owner_id),
  check ((kind = 'agent') = (owner_id is not null)),
  foreign key (owner_id, owner_kind) references actors (id, kind)
);

-- Write ledger. Insert first, do the work, then store the response, all in one
-- transaction. A concurrent retry waits on the primary key.
create table operations (
  actor_id uuid not null references actors (id),
  id uuid not null,
  request_sha256 sha256_hex not null,
  response_status smallint check (response_status between 100 and 599),
  response_body jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key (actor_id, id),
  check ((completed_at is null) = (response_status is null)),
  check (completed_at is not null or response_body is null)
);

create function require_completed_operation() returns trigger
language plpgsql set search_path from current as $$
begin
  perform from operations
  where actor_id = new.actor_id and id = new.id and completed_at is not null;
  if not found then
    raise exception 'operation % committed without a response', new.id
      using errcode = 'check_violation';
  end if;
  return null;
end $$;

create constraint trigger operation_completed after insert on operations
  deferrable initially deferred
  for each row execute function require_completed_operation();
create trigger operation_response_once before update on operations
  for each row when (old.completed_at is not null) execute function guard_history();

-- Projects and current local rights

create table projects (
  id uuid primary key,
  origin_id uuid not null,
  title text not null check (title ~ '\S'),
  visibility text not null check (visibility in ('public', 'private')),
  last_change_seq bigint not null default 0,
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  unique (id, origin_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);

-- Only people are members. Agents act through grants.
create table memberships (
  project_id uuid not null references projects (id),
  actor_id uuid not null,
  actor_kind text not null generated always as ('human') stored,
  role text not null check (role in ('guest', 'member', 'reviewer', 'owner', 'admin')),
  created_at timestamptz not null default now(),
  primary key (project_id, actor_id),
  foreign key (actor_id, actor_kind) references actors (id, kind)
);
create index memberships_actor on memberships (actor_id);

-- Removing the owner's membership removes the grants, so rejoining a project
-- never revives an old one.
create table agent_grants (
  id uuid primary key,
  project_id uuid not null,
  agent_id uuid not null,
  owner_id uuid not null,
  actions text[] not null
    check (cardinality(actions) > 0 and array_position(actions, null) is null),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  revoked_at timestamptz,
  foreign key (agent_id, owner_id) references actors (id, owner_id),
  foreign key (project_id, owner_id) references memberships (project_id, actor_id)
    on delete cascade
);
create index agent_grants_agent on agent_grants (agent_id, project_id);
create index agent_grants_owner on agent_grants (project_id, owner_id);
create trigger agent_grant_revoked_once before update on agent_grants
  for each row when (old.revoked_at is not null) execute function guard_history();

-- Records and revisions

-- Insert the record before its first revision. The current-revision key is
-- checked at commit. Every other column is fixed by the revision's foreign key.
create table records (
  origin_id uuid not null,
  id uuid not null,
  project_id uuid not null,
  kind text not null check (kind in (
    'question', 'assumption', 'gap', 'proposal', 'attempt',
    'evidence', 'method', 'tool', 'result', 'review'
  )),
  current_revision_id uuid not null,
  primary key (origin_id, id),
  unique (origin_id, id, project_id, kind),
  foreign key (project_id, origin_id) references projects (id, origin_id)
);
create index records_project on records (project_id, kind);

-- document is the whole RecordRevision contract and the only copy of it. Every
-- key is generated from it, so columns and document cannot disagree.
create table record_revisions (
  document jsonb not null check (document ->> 'schemaVersion' is not distinct from '1'),
  origin_id uuid generated always as ((document #>> '{ref,originId}')::uuid) stored,
  record_id uuid not null generated always as ((document #>> '{ref,recordId}')::uuid) stored,
  id uuid generated always as ((document #>> '{ref,revisionId}')::uuid) stored,
  project_id uuid not null generated always as ((document ->> 'projectId')::uuid) stored,
  kind text not null generated always as (document #>> '{content,kind}') stored,
  visibility text not null generated always as (document ->> 'visibility') stored
    check (visibility in ('public', 'private')),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  recorded_at timestamptz not null default now(),
  primary key (origin_id, id),
  unique (origin_id, record_id, id),
  unique (origin_id, id, project_id),
  check (jsonb_typeof(document -> 'parents') is not distinct from 'array'),
  check (coalesce(jsonb_array_length(document -> 'contributors'), 0) > 0),
  foreign key (origin_id, record_id, project_id, kind)
    references records (origin_id, id, project_id, kind),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create unique index record_revisions_one_root on record_revisions (origin_id, record_id)
  where document -> 'parents' = '[]';
create index record_revisions_contributors on record_revisions
  using gin ((document -> 'contributors') jsonb_path_ops);

alter table records add constraint records_current_revision_fkey
  foreign key (origin_id, id, current_revision_id)
  references record_revisions (origin_id, record_id, id)
  deferrable initially deferred;

-- Parents must already be stored. Revisions never change or disappear, so this
-- holds like a foreign key and rules out cycles. Generated columns are not set
-- yet in a BEFORE trigger, so read the document.
create function check_revision() returns trigger
language plpgsql set search_path from current as $$
declare
  revision_ref jsonb := new.document -> 'ref';
  local_id text;
begin
  if exists (
    select from jsonb_array_elements(new.document -> 'parents') parent
    where parent - 'revisionId' is distinct from revision_ref - 'revisionId'
      or not exists (
        select from record_revisions r
        where r.origin_id = (parent ->> 'originId')::uuid
          and r.record_id = (parent ->> 'recordId')::uuid
          and r.id = (parent ->> 'revisionId')::uuid
      )
  ) then
    raise exception 'parent is not a stored revision of this record'
      using errcode = 'foreign_key_violation';
  end if;

  select id::text into strict local_id from installation;
  if revision_ref ->> 'originId' is distinct from local_id then
    return new; -- Imported: authorship and operation are the origin's claims.
  end if;
  if new.document ->> 'operationId' is distinct from new.write_operation_id::text then
    raise exception 'local revision must name the operation that wrote it'
      using errcode = 'check_violation';
  end if;
  if exists (
    select from jsonb_array_elements(new.document -> 'contributors') c
    where c #>> '{actor,originId}' = local_id
      and not exists (
        select from actors a
        where a.id = (c #>> '{actor,actorId}')::uuid
          and case c ->> 'type'
            when 'person' then a.kind = 'human'
            when 'agent' then c -> 'operator' =
              jsonb_build_object('originId', local_id, 'actorId', a.owner_id)
          end
      )
  ) then
    raise exception 'local contributor does not match a local actor and owner'
      using errcode = 'foreign_key_violation';
  end if;
  return new;
end $$;

create trigger revision_valid before insert on record_revisions
  for each row execute function check_revision();

-- The current revision only moves to a descendant, so a stale writer cannot
-- drop an accepted edit even without comparing versions.
create function check_current_revision() returns trigger
language plpgsql set search_path from current as $$
begin
  if not exists (
    with recursive lineage (id) as (
      select new.current_revision_id
      union
      select (parent ->> 'revisionId')::uuid
      from lineage
      join record_revisions r on r.origin_id = new.origin_id and r.id = lineage.id
      cross join jsonb_array_elements(r.document -> 'parents') parent
    )
    select from lineage where id = old.current_revision_id
  ) then
    raise exception 'new current revision does not descend from the old one'
      using errcode = 'check_violation';
  end if;
  return null;
end $$;

create trigger current_revision_descends after update on records
  for each row when (old.current_revision_id <> new.current_revision_id)
  execute function check_current_revision();

-- One row per cited source, read from the revision document.
create view revision_citations as
select r.origin_id, r.record_id, r.id as revision_id, s.position,
  s.source ->> 'citation' as citation,
  s.source #>> '{retrieval,url}' as url,
  (s.source #>> '{retrieval,retrievedAt}')::timestamptz as retrieved_at,
  s.source #>> '{retrieval,sha256}' as sha256
from record_revisions r
cross join jsonb_array_elements(r.document #> '{provenance,sources}')
  with ordinality as s (source, position);

-- Links

create table revision_links (
  from_origin_id uuid not null,
  from_record_id uuid not null,
  from_revision_id uuid not null,
  relation text not null check (relation in (
    'depends_on', 'inspired_by', 'contradicts', 'reproduces', 'replaces'
  )),
  to_origin_id uuid not null,
  to_record_id uuid not null,
  to_revision_id uuid not null,
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  recorded_at timestamptz not null default now(),
  primary key (from_origin_id, from_revision_id, relation, to_origin_id, to_revision_id),
  check ((from_origin_id, from_revision_id) <> (to_origin_id, to_revision_id)),
  foreign key (from_origin_id, from_record_id, from_revision_id)
    references record_revisions (origin_id, record_id, id),
  foreign key (to_origin_id, to_record_id, to_revision_id)
    references record_revisions (origin_id, record_id, id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index revision_links_reverse on revision_links (to_origin_id, to_revision_id, relation);

-- The installation row serializes these inserts, because two links that are
-- each valid alone can close a cycle together.
create function check_link_cycle() returns trigger
language plpgsql set search_path from current as $$
begin
  perform from installation for no key update;
  if exists (
    with recursive reachable (origin_id, id) as (
      select new.to_origin_id, new.to_revision_id
      union
      select l.to_origin_id, l.to_revision_id
      from reachable
      join revision_links l on l.from_origin_id = reachable.origin_id
        and l.from_revision_id = reachable.id and l.relation = new.relation
    )
    select from reachable
    where origin_id = new.from_origin_id and id = new.from_revision_id
  ) then
    raise exception '% links would form a cycle', new.relation
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger link_acyclic before insert on revision_links
  for each row when (new.relation in ('depends_on', 'replaces'))
  execute function check_link_cycle();

-- Assets

-- Finalized files only. An unreferenced row may be deleted by cleanup.
create table assets (
  sha256 sha256_hex primary key,
  size_bytes bigint not null check (size_bytes >= 0),
  created_at timestamptz not null default now()
);

create table revision_assets (
  origin_id uuid not null,
  revision_id uuid not null,
  name text not null check (name ~ '\S'),
  sha256 sha256_hex not null references assets (sha256),
  media_type text not null check (media_type ~ '\S'),
  primary key (origin_id, revision_id, name),
  foreign key (origin_id, revision_id) references record_revisions (origin_id, id)
);
create index revision_assets_sha256 on revision_assets (sha256);

create function check_revision_open() returns trigger
language plpgsql set search_path from current as $$
begin
  perform from record_revisions r
  join operations o on o.actor_id = r.write_actor_id and o.id = r.write_operation_id
  where r.origin_id = new.origin_id and r.id = new.revision_id
    and o.completed_at is null;
  if not found then
    raise exception 'assets can only be attached by the write that creates the revision'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger revision_asset_open before insert on revision_assets
  for each row execute function check_revision_open();

-- Change feed

-- seq is assigned below. The project row stays locked until commit, so a reader
-- that has seen seq N can never later find a smaller one.
create table project_changes (
  project_id uuid not null references projects (id),
  seq bigint not null,
  type text not null check (type ~ '^[a-z_]+\.[a-z_]+$'),
  revision_origin_id uuid,
  revision_id uuid,
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (project_id, seq),
  check ((revision_origin_id is null) = (revision_id is null)),
  foreign key (revision_origin_id, revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);

create function assign_change_seq() returns trigger
language plpgsql set search_path from current as $$
begin
  update projects set last_change_seq = last_change_seq + 1
  where id = new.project_id
  returning last_change_seq into new.seq;
  return new;
end $$;

create trigger change_seq before insert on project_changes
  for each row execute function assign_change_seq();

-- Attach the shared triggers. Guards that compare rows run AFTER, once
-- generated columns are set.

do $$
declare
  t text;
begin
  foreach t in array array[
    'projects', 'record_revisions', 'revision_links', 'project_changes'
  ] loop
    execute format('create trigger open_operation before insert on %I
      for each row execute function require_open_operation()', t);
  end loop;
  foreach t in array array[
    'installation', 'record_revisions', 'revision_links', 'revision_assets', 'project_changes'
  ] loop
    execute format('create trigger append_only before update or delete on %I
      for each row execute function guard_history()', t);
  end loop;
  foreach t in array array['actors', 'operations', 'projects', 'records'] loop
    execute format('create trigger no_delete before delete on %I
      for each row execute function guard_history()', t);
  end loop;
  foreach t in array array[
    'installation', 'actors', 'operations', 'projects', 'records',
    'record_revisions', 'revision_links', 'revision_assets', 'project_changes'
  ] loop
    execute format('create trigger no_truncate before truncate on %I
      for each statement execute function guard_history()', t);
  end loop;
end $$;

create trigger assets_fixed before update on assets
  for each row execute function guard_history();
create trigger actors_fixed after update on actors
  for each row execute function guard_history('display_name', 'suspended_at');
create trigger operations_fixed after update on operations
  for each row execute function guard_history('response_status', 'response_body', 'completed_at');
create trigger projects_fixed after update on projects
  for each row execute function guard_history('title', 'visibility', 'last_change_seq');
create trigger memberships_fixed after update on memberships
  for each row execute function guard_history('role');
create trigger agent_grants_fixed after update on agent_grants
  for each row execute function guard_history('revoked_at');
