-- Workflow tables (tasks, reservations, pins, reviews/dissent, corrections);
-- enums mirror contracts/workflow.ts, depends only on 0001.

create table tasks (
  id uuid primary key, project_id uuid not null references projects (id),
  title text not null check (title ~ '\S'),
  exclusive boolean not null default true,
  state text not null default 'open' check (state in
    ('open', 'claimed', 'checkpointed', 'submitted', 'completed')),
  base_revision_origin_id uuid, base_revision_id uuid,
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(), unique (id, project_id),
  check ((base_revision_origin_id is null) = (base_revision_id is null)),
  foreign key (base_revision_origin_id, base_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);

create table reservations (
  id uuid primary key, task_id uuid not null, project_id uuid not null,
  generation integer not null check (generation > 0),
  claimant_id uuid not null, claimant_kind text not null check (claimant_kind in ('human', 'agent')),
  effective_owner_id uuid not null references actors (id),
  exclusive boolean not null default true,
  state text not null default 'active' check (state in
    ('active', 'released', 'expired', 'superseded', 'consumed')),
  base_revision_origin_id uuid not null, base_revision_id uuid not null,
  checkpoint_revision_origin_id uuid, checkpoint_revision_id uuid,
  submitted_revision_origin_id uuid, submitted_revision_id uuid,
  claimed_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > claimed_at),
  write_actor_id uuid not null, write_operation_id uuid not null,
  unique (task_id, generation), unique (id, task_id, generation),
  check ((checkpoint_revision_origin_id is null) = (checkpoint_revision_id is null)),
  check ((submitted_revision_origin_id is null) = (submitted_revision_id is null)),
  check (state <> 'consumed' or submitted_revision_id is not null),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (claimant_id, claimant_kind) references actors (id, kind),
  foreign key (base_revision_origin_id, base_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (checkpoint_revision_origin_id, checkpoint_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (submitted_revision_origin_id, submitted_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create unique index reservations_one_active_exclusive
  on reservations (task_id) where state = 'active' and exclusive;
create index reservations_active_expiry on reservations (expires_at, task_id) where state = 'active';

create table task_checkpoints (
  id uuid primary key, task_id uuid not null, project_id uuid not null,
  reservation_id uuid not null, generation integer not null check (generation > 0),
  revision_origin_id uuid not null, revision_id uuid not null,
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (reservation_id, task_id, generation) references reservations (id, task_id, generation),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (revision_origin_id, revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);

create table task_submissions (
  id uuid primary key, task_id uuid not null, project_id uuid not null,
  reservation_id uuid not null, generation integer not null check (generation > 0),
  based_on_origin_id uuid not null, based_on_id uuid not null,
  submitted_revision_origin_id uuid not null, submitted_revision_id uuid not null,
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(), unique (reservation_id),
  foreign key (reservation_id, task_id, generation) references reservations (id, task_id, generation),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (based_on_origin_id, based_on_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (submitted_revision_origin_id, submitted_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);

create table reviews (
  id uuid primary key, project_id uuid not null, task_id uuid,
  subject_revision_origin_id uuid not null, subject_revision_id uuid not null,
  author_id uuid not null, author_kind text not null check (author_kind in ('human', 'agent')),
  author_effective_owner_id uuid not null references actors (id),
  assigned_reviewer_id uuid,
  assigned_reviewer_kind text generated always as
    (case when assigned_reviewer_id is not null then 'human' end) stored,
  reviewer_id uuid,
  reviewer_kind text generated always as
    (case when reviewer_id is not null then 'human' end) stored,
  state text not null default 'requested' check (state in
    ('requested', 'in-progress', 'approved', 'changes-requested', 'rejected', 'withdrawn')),
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(), unique (id, project_id),
  check (state not in ('approved', 'changes-requested', 'rejected') or reviewer_id is not null),
  foreign key (project_id) references projects (id),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (subject_revision_origin_id, subject_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (author_id, author_kind) references actors (id, kind),
  foreign key (assigned_reviewer_id, assigned_reviewer_kind) references actors (id, kind),
  foreign key (reviewer_id, reviewer_kind) references actors (id, kind),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index reviews_unresolved on reviews (project_id, created_at)
  where state in ('requested', 'in-progress');

create table review_dissents (
  id uuid primary key, review_id uuid not null, project_id uuid not null,
  subject_revision_origin_id uuid not null, subject_revision_id uuid not null,
  actor_id uuid not null, actor_kind text not null check (actor_kind in ('human', 'agent')),
  effective_owner_id uuid not null references actors (id),
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolved_by_actor_id uuid,
  resolved_by_kind text generated always as
    (case when resolved_by_actor_id is not null then 'human' end) stored,
  resolved_at timestamptz,
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(), unique (id, review_id),
  check ((status = 'resolved') = (resolved_by_actor_id is not null)
    and (status = 'resolved') = (resolved_at is not null)),
  foreign key (review_id, project_id) references reviews (id, project_id),
  foreign key (subject_revision_origin_id, subject_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (actor_id, actor_kind) references actors (id, kind),
  foreign key (resolved_by_actor_id, resolved_by_kind) references actors (id, kind),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index review_dissents_open on review_dissents (review_id) where status = 'open';

create table review_decisions (
  id uuid primary key, review_id uuid not null, project_id uuid not null,
  subject_revision_origin_id uuid not null, subject_revision_id uuid not null,
  action text not null check (action in
    ('begin', 'accept', 'request-changes', 'reject', 'dissent', 'resolve-dissent',
     'appeal', 'withdraw', 'reopen')),
  actor_id uuid not null, actor_kind text not null check (actor_kind in ('human', 'agent')),
  effective_owner_id uuid not null references actors (id),
  actor_role text not null check (actor_role in ('guest', 'member', 'reviewer', 'owner', 'admin')),
  dissent_id uuid,
  write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  check ((action in ('dissent', 'resolve-dissent')) = (dissent_id is not null)),
  foreign key (review_id, project_id) references reviews (id, project_id),
  foreign key (subject_revision_origin_id, subject_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (actor_id, actor_kind) references actors (id, kind),
  foreign key (dissent_id, review_id) references review_dissents (id, review_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index review_decisions_review on review_decisions (review_id, created_at);

create table corrections (
  id uuid primary key, project_id uuid not null,
  target_revision_origin_id uuid not null, target_revision_id uuid not null,
  correction_revision_origin_id uuid not null, correction_revision_id uuid not null,
  task_id uuid, review_id uuid,
  state text not null default 'pending' check (state in ('pending', 'applied', 'rejected', 'withdrawn')),
  note text, write_actor_id uuid not null, write_operation_id uuid not null,
  created_at timestamptz not null default now(),
  unique (target_revision_origin_id, target_revision_id,
    correction_revision_origin_id, correction_revision_id),
  check ((target_revision_origin_id, target_revision_id)
    <> (correction_revision_origin_id, correction_revision_id)),
  foreign key (project_id) references projects (id),
  foreign key (target_revision_origin_id, target_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (correction_revision_origin_id, correction_revision_id, project_id)
    references record_revisions (origin_id, id, project_id),
  foreign key (task_id, project_id) references tasks (id, project_id),
  foreign key (review_id, project_id) references reviews (id, project_id),
  foreign key (write_actor_id, write_operation_id) references operations (actor_id, id)
);
create index corrections_project_state on corrections (project_id, state);

alter table project_changes add column task_id uuid, add column review_id uuid;
alter table project_changes
  add constraint project_changes_task_fk
    foreign key (task_id, project_id) references tasks (id, project_id),
  add constraint project_changes_review_fk
    foreign key (review_id, project_id) references reviews (id, project_id);
create index project_changes_task on project_changes (project_id, task_id) where task_id is not null;
create index project_changes_review on project_changes (project_id, review_id) where review_id is not null;

create function actor_effective_owner(p_actor uuid) returns uuid
language sql stable set search_path from current as $$
  select case kind when 'human' then id else owner_id end from actors where id = p_actor
$$;

create function require_ok(cond boolean, msg text) returns void
language plpgsql set search_path from current as $$
begin
  if cond is distinct from true then
    raise exception '%', msg using errcode = 'check_violation';
  end if;
end $$;

create function revision_descends_from(
  child_origin uuid, child_id uuid, ancestor_origin uuid, ancestor_id uuid
) returns boolean language plpgsql stable set search_path from current as $$
begin
  if child_origin = ancestor_origin and child_id = ancestor_id then return true; end if;
  return exists (
    with recursive lineage (origin_id, id) as (
      select child_origin, child_id
      union
      select (p ->> 'originId')::uuid, (p ->> 'revisionId')::uuid
      from lineage join record_revisions r
        on r.origin_id = lineage.origin_id and r.id = lineage.id
      cross join jsonb_array_elements(r.document -> 'parents') p
    )
    select from lineage where origin_id = ancestor_origin and id = ancestor_id
  );
end $$;

create function check_reservation() returns trigger
language plpgsql set search_path from current as $$
declare prior reservations%rowtype;
begin
  if tg_op = 'INSERT' then
    perform require_ok(new.effective_owner_id = actor_effective_owner(new.claimant_id), 'effective owner mismatch');
    perform require_ok(new.exclusive = (select exclusive from tasks where id = new.task_id), 'exclusivity mismatch');
    select * into prior from reservations where task_id = new.task_id order by generation desc limit 1;
    if prior.id is null then
      perform require_ok(new.generation = 1 and new.checkpoint_revision_id is null
        and new.submitted_revision_id is null, 'first claim must be generation 1, unpinned');
    else
      perform require_ok(new.generation = prior.generation + 1, 'stale generation');
      perform require_ok(prior.state not in ('consumed', 'superseded'), 'finished reservation cannot resume');
      perform require_ok(new.submitted_revision_id is null, 'new claim cannot carry a submission');
      perform require_ok(prior.checkpoint_revision_id is null or (
        (new.base_revision_origin_id, new.base_revision_id) =
          (prior.base_revision_origin_id, prior.base_revision_id) and
        (new.checkpoint_revision_origin_id, new.checkpoint_revision_id) =
          (prior.checkpoint_revision_origin_id, prior.checkpoint_revision_id)),
        'resume must keep the checkpointed base and pin');
      perform require_ok(prior.checkpoint_revision_id is not null
        or new.checkpoint_revision_id is null, 'checkpoint only from a prior pin');
    end if;
    return new;
  end if;
  perform require_ok(old.state = 'active' or (new.state, new.checkpoint_revision_origin_id,
    new.checkpoint_revision_id, new.submitted_revision_origin_id, new.submitted_revision_id,
    new.expires_at) is not distinct from (old.state, old.checkpoint_revision_origin_id,
    old.checkpoint_revision_id, old.submitted_revision_origin_id, old.submitted_revision_id,
    old.expires_at), 'finished reservation cannot change');
  perform require_ok(new.expires_at = old.expires_at or new.expires_at > old.expires_at, 'renewal must extend expiry');
  if (new.checkpoint_revision_origin_id, new.checkpoint_revision_id)
      is distinct from (old.checkpoint_revision_origin_id, old.checkpoint_revision_id) then
    perform require_ok(new.checkpoint_revision_id is not null and exists (
      select from task_checkpoints c where c.reservation_id = new.id
        and c.revision_origin_id = new.checkpoint_revision_origin_id
        and c.revision_id = new.checkpoint_revision_id), 'checkpoint not pinned');
  end if;
  if (new.submitted_revision_origin_id, new.submitted_revision_id)
      is distinct from (old.submitted_revision_origin_id, old.submitted_revision_id) then
    perform require_ok(new.submitted_revision_id is not null and exists (
      select from task_submissions s where s.reservation_id = new.id
        and s.submitted_revision_origin_id = new.submitted_revision_origin_id
        and s.submitted_revision_id = new.submitted_revision_id), 'submission not pinned');
  end if;
  return new;
end $$;

create function check_task_pin() returns trigger
language plpgsql set search_path from current as $$
declare r reservations%rowtype; pinned record_revisions%rowtype;
  eo uuid; ei uuid; to_ uuid; ti uuid; is_cp boolean := tg_table_name = 'task_checkpoints';
begin
  select * into r from reservations where id = new.reservation_id;
  perform require_ok(r.state = 'active', 'pin needs an active reservation');
  perform require_ok(new.write_actor_id = r.claimant_id, 'only the claimant may pin');
  eo := coalesce(r.checkpoint_revision_origin_id, r.base_revision_origin_id);
  ei := coalesce(r.checkpoint_revision_id, r.base_revision_id);
  if is_cp then to_ := new.revision_origin_id; ti := new.revision_id;
  else
    to_ := new.submitted_revision_origin_id; ti := new.submitted_revision_id;
    perform require_ok((new.based_on_origin_id, new.based_on_id) = (eo, ei),
      'submission must be based on the current checkpoint or base');
  end if;
  select * into pinned from record_revisions where origin_id = eo and id = ei;
  perform require_ok(exists (select from record_revisions n where n.origin_id = to_
      and n.id = ti and n.record_id = pinned.record_id and n.origin_id = pinned.origin_id)
    and revision_descends_from(to_, ti, eo, ei), 'pin must descend from current checkpoint or base');
  return new;
end $$;

create function check_review() returns trigger
language plpgsql set search_path from current as $$
begin
  perform require_ok(new.author_effective_owner_id = actor_effective_owner(new.author_id), 'author owner mismatch');
  perform require_ok(new.reviewer_id is null or (new.reviewer_id <> new.author_id
    and new.reviewer_id <> new.author_effective_owner_id), 'author side cannot review');
  perform require_ok(new.assigned_reviewer_id is null or new.reviewer_id is null
    or new.reviewer_id = new.assigned_reviewer_id, 'only the assigned reviewer may act');
  perform require_ok(new.state <> 'approved' or not exists (
    select from review_dissents d where d.review_id = new.id and d.status = 'open'),
    'open dissent blocks approval');
  return new;
end $$;

create function check_review_dissent() returns trigger
language plpgsql set search_path from current as $$
declare rv reviews%rowtype;
begin
  select * into rv from reviews where id = new.review_id;
  perform require_ok((new.subject_revision_origin_id, new.subject_revision_id)
    = (rv.subject_revision_origin_id, rv.subject_revision_id), 'dissent subject mismatch');
  if tg_op = 'INSERT' then
    perform require_ok(new.effective_owner_id = actor_effective_owner(new.actor_id), 'owner mismatch');
    perform require_ok(new.actor_id <> rv.author_id
      and new.effective_owner_id <> rv.author_effective_owner_id, 'author side cannot dissent');
  end if;
  perform require_ok(new.status <> 'resolved' or new.resolved_by_actor_id is null or (
    new.resolved_by_actor_id <> new.actor_id
    and new.resolved_by_actor_id <> new.effective_owner_id
    and new.resolved_by_actor_id <> rv.author_id
    and new.resolved_by_actor_id <> rv.author_effective_owner_id), 'resolver must be independent');
  return new;
end $$;

create function check_review_decision() returns trigger
language plpgsql set search_path from current as $$
declare rv reviews%rowtype; d review_dissents%rowtype; human boolean; author_side boolean;
begin
  select * into rv from reviews where id = new.review_id;
  perform require_ok((new.subject_revision_origin_id, new.subject_revision_id)
    = (rv.subject_revision_origin_id, rv.subject_revision_id), 'decision subject mismatch');
  perform require_ok(new.effective_owner_id = actor_effective_owner(new.actor_id), 'owner mismatch');
  perform require_ok(new.write_actor_id = new.actor_id, 'actor must be the operation actor');
  author_side := new.actor_id = rv.author_id
    or new.effective_owner_id = rv.author_effective_owner_id;
  human := new.actor_kind = 'human' and new.actor_role in ('reviewer', 'owner') and not author_side;
  perform require_ok(new.action not in ('begin', 'accept', 'request-changes', 'reject', 'reopen', 'resolve-dissent')
    or human, 'only an independent human reviewer or owner may decide');
  perform require_ok(new.action not in ('begin', 'accept', 'request-changes', 'reject')
    or rv.assigned_reviewer_id is null or new.actor_id = rv.assigned_reviewer_id,
    'only the assigned reviewer may decide');
  perform require_ok(new.action <> 'dissent' or (new.actor_kind = 'human'
    and new.actor_role in ('member', 'reviewer', 'owner') and not author_side),
    'only a human contributor may dissent');
  perform require_ok(new.action <> 'appeal' or (author_side
    and new.actor_role in ('member', 'reviewer', 'owner')), 'only the author side may appeal');
  perform require_ok(new.action <> 'withdraw' or ((new.actor_id = rv.assigned_reviewer_id and human)
    or (author_side and new.actor_role in ('member', 'reviewer', 'owner'))),
    'only the assigned reviewer or author side may withdraw');
  if new.action = 'resolve-dissent' then
    select * into d from review_dissents where id = new.dissent_id;
    perform require_ok(d.id is not null and d.review_id = new.review_id and d.status = 'open'
      and new.actor_id <> d.actor_id and new.effective_owner_id <> d.effective_owner_id,
      'no such open dissent, or dissenter side');
  end if;
  return new;
end $$;

create trigger reservation_valid before insert or update on reservations
  for each row execute function check_reservation();
create trigger checkpoint_valid before insert on task_checkpoints
  for each row execute function check_task_pin();
create trigger submission_valid before insert on task_submissions
  for each row execute function check_task_pin();
create trigger review_valid before insert or update on reviews
  for each row execute function check_review();
create trigger dissent_valid before insert or update on review_dissents
  for each row execute function check_review_dissent();
create trigger decision_valid before insert on review_decisions
  for each row execute function check_review_decision();

do $$
declare t text;
begin
  foreach t in array array['tasks', 'reservations', 'task_checkpoints', 'task_submissions',
      'reviews', 'review_dissents', 'review_decisions', 'corrections'] loop
    execute format('create trigger open_operation before insert on %I
      for each row execute function require_open_operation()', t);
    execute format('create trigger no_delete before delete on %I
      for each row execute function guard_history()', t);
    execute format('create trigger no_truncate before truncate on %I
      for each statement execute function guard_history()', t);
  end loop;
  foreach t in array array['tasks', 'reservations', 'reviews', 'review_dissents', 'corrections'] loop
    execute format('create trigger open_operation_update before update on %I
      for each row execute function require_open_operation()', t);
  end loop;
end $$;

create trigger append_only before update or delete on task_checkpoints
  for each row execute function guard_history();
create trigger append_only before update or delete on task_submissions
  for each row execute function guard_history();
create trigger append_only before update or delete on review_decisions
  for each row execute function guard_history();
create trigger tasks_fixed after update on tasks
  for each row execute function guard_history('state', 'write_actor_id', 'write_operation_id');
create trigger reservations_fixed after update on reservations
  for each row execute function guard_history('state', 'checkpoint_revision_origin_id',
    'checkpoint_revision_id', 'submitted_revision_origin_id', 'submitted_revision_id',
    'expires_at', 'write_actor_id', 'write_operation_id');
create trigger reviews_fixed after update on reviews
  for each row execute function guard_history('state', 'assigned_reviewer_id',
    'assigned_reviewer_kind', 'reviewer_id', 'reviewer_kind',
    'write_actor_id', 'write_operation_id');
create trigger dissents_fixed after update on review_dissents
  for each row execute function guard_history('status', 'resolved_by_actor_id',
    'resolved_by_kind', 'resolved_at', 'write_actor_id', 'write_operation_id');
create trigger corrections_fixed after update on corrections
  for each row execute function guard_history('state', 'write_actor_id', 'write_operation_id');
