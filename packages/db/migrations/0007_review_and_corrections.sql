-- Review queue metadata, structured review reports, duplicate-source resolutions,
-- conclusions (Package 08), correction impact tracking, and subscriptions (Package 09).
-- The migration runner owns the transaction and the search_path.

create table review_queue_meta (
  review_id uuid primary key references reviews (id),
  project_id uuid not null,
  expertise text check (expertise is null or (char_length(expertise) <= 120 and expertise ~ '\S')),
  due_at timestamptz,
  recused_actor_ids uuid[] not null default '{}',
  updated_at timestamptz not null default now(),
  foreign key (review_id, project_id) references reviews (id, project_id)
);
create index review_queue_meta_project on review_queue_meta (project_id, expertise, due_at);

create table review_reports (
  id uuid primary key,
  review_id uuid not null,
  project_id uuid not null,
  subject_revision_origin_id uuid not null,
  subject_revision_id uuid not null,
  claim_text text not null check (claim_text ~ '\S'),
  test_method text not null check (test_method ~ '\S'),
  inputs_text text not null check (inputs_text ~ '\S'),
  result_text text not null check (result_text ~ '\S'),
  scope_text text not null check (scope_text ~ '\S'),
  uncertainty_text text not null check (uncertainty_text ~ '\S'),
  check_outcome text not null check (check_outcome in ('passed', 'failed', 'not_run')),
  addresses_question text not null check (addresses_question in ('yes', 'no', 'unclear')),
  reviewer_actor_id uuid not null,
  reviewer_kind text not null generated always as ('human') stored,
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (review_id, project_id) references reviews (id, project_id),
  foreign key (subject_revision_origin_id, subject_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (reviewer_actor_id, reviewer_kind) references actors (id, kind),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index review_reports_review on review_reports (review_id, created_at desc);

create table source_duplicate_resolutions (
  id uuid primary key,
  project_id uuid not null references projects (id),
  normalized_source_key text not null check (normalized_source_key ~ '\S'),
  revision_a_origin_id uuid not null,
  revision_a_id uuid not null,
  revision_b_origin_id uuid not null,
  revision_b_id uuid not null,
  disposition text not null check (disposition in ('confirmed_duplicate', 'distinct_evidence')),
  note text check (note is null or note ~ '\S'),
  resolved_by_actor_id uuid not null,
  resolved_by_kind text not null generated always as ('human') stored,
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  check ((revision_a_origin_id, revision_a_id) <> (revision_b_origin_id, revision_b_id)),
  foreign key (revision_a_origin_id, revision_a_id) references record_revisions (origin_id, id),
  foreign key (revision_b_origin_id, revision_b_id) references record_revisions (origin_id, id),
  foreign key (resolved_by_actor_id, resolved_by_kind) references actors (id, kind),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index source_duplicate_resolutions_project
  on source_duplicate_resolutions (project_id, normalized_source_key);

-- Conclusions are deliberately separate from tasks and reviews (08.07, 09.01-09.03).
create table conclusions (
  id uuid primary key,
  project_id uuid not null references projects (id),
  question_revision_origin_id uuid,
  question_revision_id uuid,
  subject_revision_origin_id uuid not null,
  subject_revision_id uuid not null,
  author_id uuid not null references actors (id),
  author_effective_owner_id uuid not null references actors (id),
  state text not null default 'draft' check (state in (
    'draft', 'under-review', 'accepted', 'rejected',
    'withdrawn', 'superseded', 'pending-recheck'
  )),
  accepted_review_id uuid,
  replacement_conclusion_id uuid references conclusions (id),
  write_actor_id uuid not null,
  write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, project_id),
  check ((question_revision_origin_id is null) = (question_revision_id is null)),
  check (state <> 'accepted' or accepted_review_id is not null),
  foreign key (question_revision_origin_id, question_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (subject_revision_origin_id, subject_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (accepted_review_id, project_id) references reviews (id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index conclusions_project_state on conclusions (project_id, state);
create index conclusions_subject on conclusions (subject_revision_origin_id, subject_revision_id);

-- Package 09: correction impact tracking and notification subscriptions.
create table correction_impacts (
  correction_id uuid not null references corrections (id),
  affected_conclusion_id uuid not null references conclusions (id),
  affected_revision_origin_id uuid not null,
  affected_revision_id uuid not null,
  status text not null default 'pending'
    check (status in ('pending', 'rechecked', 'repaired', 'withdrawn')),
  resolved_by_revision_origin_id uuid,
  resolved_by_revision_id uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (correction_id, affected_conclusion_id),
  check ((resolved_by_revision_origin_id is null) = (resolved_by_revision_id is null)),
  check ((status = 'pending') = (resolved_at is null)),
  foreign key (affected_revision_origin_id, affected_revision_id)
    references record_revisions (origin_id, id),
  foreign key (resolved_by_revision_origin_id, resolved_by_revision_id)
    references record_revisions (origin_id, id)
);
create index correction_impacts_conclusion on correction_impacts (affected_conclusion_id, status);

create table project_subscriptions (
  actor_id uuid not null,
  actor_kind text not null generated always as ('human') stored,
  project_id uuid not null references projects (id),
  muted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (actor_id, project_id),
  foreign key (actor_id, actor_kind) references actors (id, kind)
);

do $$
declare
  t text;
begin
  foreach t in array array[
    'review_reports', 'source_duplicate_resolutions', 'conclusions'
  ] loop
    execute format('create trigger open_operation before insert on %I
      for each row execute function require_open_operation()', t);
  end loop;
  foreach t in array array['review_reports', 'source_duplicate_resolutions'] loop
    execute format('create trigger append_only before update or delete on %I
      for each row execute function guard_history()', t);
  end loop;
  foreach t in array array[
    'review_queue_meta', 'review_reports', 'source_duplicate_resolutions',
    'conclusions', 'correction_impacts'
  ] loop
    execute format('create trigger no_delete before delete on %I
      for each row execute function guard_history()', t);
    execute format('create trigger no_truncate before truncate on %I
      for each statement execute function guard_history()', t);
  end loop;
end $$;

create trigger conclusions_open_update before update on conclusions
  for each row execute function require_open_operation();
create trigger conclusions_fixed after update on conclusions
  for each row execute function guard_history(
    'state', 'accepted_review_id', 'replacement_conclusion_id',
    'write_actor_id', 'write_operation_id', 'updated_at'
  );
