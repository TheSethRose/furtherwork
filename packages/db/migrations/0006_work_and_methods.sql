-- Work queue metadata (Package 07) and reusable methods/tools/transfers (Package 10).
-- The migration runner owns the transaction and the search_path.

-- Package 07: runnable task metadata (kept separate from posted proposals),
-- structured checkpoint notes, and preserved late drafts from stale owners.

create table task_metadata (
  task_id uuid primary key references tasks (id),
  project_id uuid not null,
  proposal_origin_id uuid,
  proposal_revision_id uuid,
  topic text check (topic is null or (char_length(topic) <= 120 and topic ~ '\S')),
  estimated_minutes integer check (estimated_minutes is null or estimated_minutes > 0),
  skill text check (skill is null or (char_length(skill) <= 120 and skill ~ '\S')),
  allocated_by_actor_id uuid not null references actors (id),
  created_at timestamptz not null default now(),
  check ((proposal_origin_id is null) = (proposal_revision_id is null)),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (proposal_origin_id, proposal_revision_id, project_id)
    references record_revisions (origin_id, id, project_id)
);
create index task_metadata_project_filters on task_metadata (project_id, topic, skill, estimated_minutes);

create table checkpoint_notes (
  checkpoint_id uuid primary key references task_checkpoints (id),
  inputs text not null check (inputs ~ '\S'),
  method text not null check (method ~ '\S'),
  output text not null check (output ~ '\S'),
  uncertainty text not null check (uncertainty ~ '\S'),
  failed_conditions text not null check (failed_conditions ~ '\S'),
  next_open_question text not null check (next_open_question ~ '\S'),
  created_at timestamptz not null default now()
);

create table task_late_drafts (
  id uuid primary key,
  task_id uuid not null,
  project_id uuid not null,
  stale_reservation_id uuid not null references reservations (id),
  actor_id uuid not null references actors (id),
  draft_revision_origin_id uuid not null,
  draft_revision_id uuid not null,
  reason text not null check (reason ~ '\S'),
  created_at timestamptz not null default now(),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (draft_revision_origin_id, draft_revision_id, project_id)
    references record_revisions (origin_id, id, project_id)
);
create index task_late_drafts_task on task_late_drafts (task_id, created_at desc);

-- Package 10: reusable method cards, inert tool manifests, and cross-field transfers.

create table method_cards (
  origin_id uuid not null,
  revision_id uuid not null,
  project_id uuid not null,
  purpose text not null check (purpose ~ '\S'),
  input_shape text not null check (input_shape ~ '\S'),
  preserved_properties text[] not null check (array_position(preserved_properties, null) is null),
  assumptions text[] not null check (array_position(assumptions, null) is null),
  failure_conditions text[] not null check (array_position(failure_conditions, null) is null),
  field_names text[] not null check (array_position(field_names, null) is null),
  withdrawn_at timestamptz,
  withdrawal_reason text check (withdrawal_reason is null or withdrawal_reason ~ '\S'),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (origin_id, revision_id),
  check ((withdrawn_at is null) = (withdrawal_reason is null)),
  foreign key (origin_id, revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index method_cards_project on method_cards (project_id, created_at desc);

create table tool_manifests (
  origin_id uuid not null,
  revision_id uuid not null,
  project_id uuid not null,
  version text not null check (version ~ '\S'),
  source_ref text not null check (source_ref ~ '\S'),
  dependency_versions jsonb not null default '{}'::jsonb check (jsonb_typeof(dependency_versions) = 'object'),
  expected_outputs text not null check (expected_outputs ~ '\S'),
  requested_permissions text[] not null check (array_position(requested_permissions, null) is null),
  known_limitations text[] not null check (array_position(known_limitations, null) is null),
  worked_example text not null check (worked_example ~ '\S'),
  runnable_check text not null check (runnable_check ~ '\S'),
  inert boolean not null default true check (inert),
  forked_from_origin_id uuid,
  forked_from_revision_id uuid,
  withdrawn_at timestamptz,
  withdrawal_reason text check (withdrawal_reason is null or withdrawal_reason ~ '\S'),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (origin_id, revision_id),
  check ((forked_from_origin_id is null) = (forked_from_revision_id is null)),
  check ((withdrawn_at is null) = (withdrawal_reason is null)),
  foreign key (origin_id, revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (forked_from_origin_id, forked_from_revision_id)
    references record_revisions (origin_id, id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index tool_manifests_project on tool_manifests (project_id, created_at desc);

create table method_transfers (
  id uuid primary key,
  project_id uuid not null references projects (id),
  source_origin_id uuid not null,
  source_revision_id uuid not null,
  adapted_origin_id uuid not null,
  adapted_revision_id uuid not null,
  source_field text not null check (source_field ~ '\S'),
  target_field text not null check (target_field ~ '\S'),
  outcome text not null check (outcome in ('adapted', 'rejected_analogy')),
  what_changed text not null check (what_changed ~ '\S'),
  analogy_failure text check (analogy_failure is null or analogy_failure ~ '\S'),
  achieved text not null check (achieved ~ '\S'),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  check ((source_origin_id, source_revision_id) <> (adapted_origin_id, adapted_revision_id)),
  foreign key (source_origin_id, source_revision_id) references record_revisions (origin_id, id),
  foreign key (adapted_origin_id, adapted_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index method_transfers_source on method_transfers (source_origin_id, source_revision_id);
create index method_transfers_project on method_transfers (project_id, created_at desc);

-- Guards: append-only history and open operations where required.
do $$
declare
  t text;
begin
  foreach t in array array['method_cards', 'tool_manifests', 'method_transfers'] loop
    execute format('create trigger open_operation before insert on %I
      for each row execute function require_open_operation()', t);
  end loop;
  foreach t in array array['checkpoint_notes', 'task_late_drafts', 'method_transfers'] loop
    execute format('create trigger append_only before update or delete on %I
      for each row execute function guard_history()', t);
  end loop;
  foreach t in array array[
    'task_metadata', 'checkpoint_notes', 'task_late_drafts',
    'method_cards', 'tool_manifests', 'method_transfers'
  ] loop
    execute format('create trigger no_delete before delete on %I
      for each row execute function guard_history()', t);
    execute format('create trigger no_truncate before truncate on %I
      for each statement execute function guard_history()', t);
  end loop;
end $$;

create trigger method_cards_fixed after update on method_cards
  for each row execute function guard_history('withdrawn_at', 'withdrawal_reason', 'write_actor_id', 'write_operation_id');
create trigger method_cards_withdrawn_once before update on method_cards
  for each row when (old.withdrawn_at is not null) execute function guard_history();
create trigger tool_manifests_fixed after update on tool_manifests
  for each row execute function guard_history('withdrawn_at', 'withdrawal_reason', 'write_actor_id', 'write_operation_id');
create trigger tool_manifests_withdrawn_once before update on tool_manifests
  for each row when (old.withdrawn_at is not null) execute function guard_history();
