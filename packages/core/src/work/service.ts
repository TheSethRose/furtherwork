import { randomUUID } from "node:crypto";
import {
  checkpointReservation,
  claimTask,
  type Decision,
  type DecisionCode,
  expireReservation,
  type Id,
  idSchema,
  isReservationLiveAt,
  type Principal,
  type Provenance,
  provenanceSchema,
  type RecordContent,
  type RecordKind,
  type Relation,
  type Reservation,
  type ReuseTerms,
  type RevisionRef,
  type Role,
  recordContentSchema,
  recordRevisionSchema,
  releaseReservation,
  renewReservation,
  reuseTermsSchema,
  revisionRefSchema,
  submitReservation,
  type TaskState,
  type Visibility,
  visibilitySchema,
} from "@furtherwork/contracts";
import {
  CommandError,
  parseInput,
  runOperation,
  type Tx,
  type WriteIdentity,
  type Writer,
} from "@furtherwork/db/operations";
import type { RevisionWrite } from "@furtherwork/db/revisions";
import postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction, type DbAuthRequest } from "../access/authorize";
import { AccessError } from "../access/errors";
import {
  createResearchRecord,
  getRecord,
  type LinkedRecordSummary,
} from "../records";

const errors = {
  already_claimed: [409, "Task is held by another live claim"],
  claim_lapsed: [409, "The last claim expired; claim again and allow resuming"],
  task_finished: [409, "Task already has a submission"],
  no_base_revision: [409, "Task has no base revision to work from"],
  not_claimant: [403, "Only the claimant may act on this reservation"],
  not_expired: [409, "The claim has not expired yet"],
  stale_reservation: [409, "Reservation is no longer current"],
  based_on_mismatch: [409, "Work must build on the current checkpoint or base"],
  invalid_expiry: [400, "Expiry must move forward, within the longest lease"],
} as const;
export type WorkErrorCode = keyof typeof errors;

/** Never carries row data, SQL, or parameters. */
export class WorkError extends Error {
  override readonly name: string = "WorkError";
  readonly status: number;
  constructor(readonly code: WorkErrorCode) {
    super(errors[code][1]);
    this.status = errors[code][0];
  }
}

/** The claim was lost, but the work was kept as its own draft record. */
export class StaleReservationError extends WorkError {
  override readonly name = "StaleReservationError";
  constructor(
    readonly lateDraftRef: RevisionRef,
    /** True when this operation had already saved the draft. */
    readonly replayed: boolean,
  ) {
    super("stale_reservation");
  }
}

const workErrorCodes: Partial<Record<DecisionCode, WorkErrorCode>> = {
  "already-claimed": "already_claimed",
  "not-claimant": "not_claimant",
  "forbidden-role": "not_claimant",
  "not-yet-expired": "not_expired",
  "based-on-mismatch": "based_on_mismatch",
  "invalid-expiry": "invalid_expiry",
};
function unwrap<Value>(decision: Decision<Value>): Value {
  if (decision.ok) return decision.value;
  throw new WorkError(workErrorCodes[decision.code] ?? "stale_reservation");
}

/** A person by actor ID, or any identity the server authenticated. */
type WorkWriter =
  | { actorId: Id; identity?: never }
  | { identity: WriteIdentity; actorId?: never };

// Discovery and proposals. Neither creates a task.

interface DraftTerms {
  operationId: Id;
  projectId: Id;
  targetRef: RevisionRef;
  title: string;
  body: string;
  visibility: Visibility;
  reuseTerms: ReuseTerms;
  provenance: Provenance;
}
export type CreateGapInput = WorkWriter &
  DraftTerms & { resolvedWhen?: string[] };
export type ProposalKind =
  | "challenge_question"
  | "branch_approach"
  | "request_tool"
  | "independent_repeat"
  | "general";
export type CreateProposalInput = WorkWriter &
  DraftTerms & {
    proposalKind: ProposalKind;
    test: string;
    costEstimate: string;
    openIssueRef?: RevisionRef;
  };

export async function createGapFromRevision(
  sql: postgres.Sql,
  input: CreateGapInput,
): Promise<RevisionWrite> {
  const { targetRef, title, body, resolvedWhen, ...draft } = input;
  return createResearchRecord(sql, {
    ...draft,
    content: {
      kind: "gap",
      title,
      body,
      ...(resolvedWhen && { details: { resolvedWhen } }),
    },
    links: [{ relation: "depends_on", to: targetRef }],
  });
}

const proposalRelations: Record<ProposalKind, Relation> = {
  challenge_question: "contradicts",
  branch_approach: "inspired_by",
  request_tool: "depends_on",
  independent_repeat: "reproduces",
  general: "depends_on",
};

/** Posts an idea. It is not runnable until a contributor calls `createTask`. */
export async function createProposalFromRevision(
  sql: postgres.Sql,
  input: CreateProposalInput,
): Promise<RevisionWrite> {
  const { targetRef, proposalKind, openIssueRef, ...rest } = input;
  const { title, body, test, costEstimate, ...draft } = rest;
  const relation = proposalRelations[proposalKind];
  const links = [{ relation, to: targetRef }];
  const repeatsTarget =
    relation === "depends_on" &&
    openIssueRef?.originId === targetRef.originId &&
    openIssueRef.revisionId === targetRef.revisionId;
  if (openIssueRef && !repeatsTarget) {
    links.push({ relation: "depends_on", to: openIssueRef });
  }
  const details = { test, costEstimate };
  return createResearchRecord(sql, {
    ...draft,
    content: { kind: "proposal", title, body, details },
    links,
  });
}

export interface ProposalContext {
  relatedAttempts: LinkedRecordSummary[];
  unblocksQuestions: LinkedRecordSummary[];
  conflictingApproaches: LinkedRecordSummary[];
}

/**
 * Reads the proposal's links and those of the records it targets, so attempts
 * at the same question show up. `getRecord` drops what the viewer cannot read.
 * Null when the proposal itself is not readable.
 */
export async function getProposalContext(
  sql: postgres.Sql,
  input: { viewerActorId: Id | null; recordId: Id; originId?: Id },
): Promise<ProposalContext | null> {
  const { viewerActorId } = input;
  const proposal = await getRecord(sql, input);
  if (!proposal) return null;
  const direct = [...proposal.outgoingLinks, ...proposal.incomingLinks];
  const nearby: typeof direct = [];
  const targets = new Map(
    proposal.outgoingLinks.map(({ to }) => [to.recordId, to.originId]),
  );
  for (const [recordId, originId] of targets) {
    const target = await getRecord(sql, { viewerActorId, recordId, originId });
    if (target) nearby.push(...target.outgoingLinks, ...target.incomingLinks);
  }
  const all = [...direct, ...nearby];
  const pick = (links: typeof direct) => [
    ...new Map(
      links
        .map(({ peerSummary }) => peerSummary)
        .filter(({ ref }) => ref.recordId !== input.recordId)
        .map((peer) => [`${peer.ref.originId}/${peer.ref.recordId}`, peer]),
    ).values(),
  ];
  const isQuestion = ({ peerSummary }: (typeof all)[number]) =>
    peerSummary.kind === "question";
  return {
    relatedAttempts: pick(
      all.filter(({ peerSummary }) => peerSummary.kind === "attempt"),
    ),
    unblocksQuestions: pick([
      ...direct.filter(isQuestion),
      ...nearby.filter(
        (link) => isQuestion(link) && link.relation === "depends_on",
      ),
    ]),
    conflictingApproaches: pick(
      all.filter(({ relation }) => relation === "contradicts"),
    ),
  };
}

// Task commands

const MAX_LEASE_SECONDS = 7 * 24 * 60 * 60;
const seconds = z.int().min(1).max(MAX_LEASE_SECONDS);
const tag = z.string().regex(/\S/).max(120);
const noteText = z.string().regex(/\S/).max(19_000);

const createTaskSchema = z.strictObject({
  operationId: idSchema,
  projectId: idSchema,
  title: z.string().regex(/\S/).max(300),
  baseRevisionRef: revisionRefSchema,
  proposalRef: revisionRefSchema.optional(),
  exclusive: z.boolean().default(true),
  topic: tag.optional(),
  estimatedMinutes: z.int().positive().max(1_000_000).optional(),
  skill: tag.optional(),
});
const taskCommandSchema = z.strictObject({
  operationId: idSchema,
  taskId: idSchema,
});
const claimSchema = taskCommandSchema.extend({
  leaseSeconds: seconds.default(3600),
  /** False refuses to take over a claim that expired. */
  resumeIfExpired: z.boolean().default(true),
});
const expireSchema = taskCommandSchema.extend({ reservationId: idSchema });
const heldSchema = expireSchema.extend({ expectedGeneration: z.int().min(1) });
const renewSchema = heldSchema.extend({ extendSeconds: seconds });
const workSchema = heldSchema.extend({
  content: recordContentSchema,
  visibility: visibilitySchema,
  reuseTerms: reuseTermsSchema,
  provenance: provenanceSchema,
});
const checkpointNoteSchema = z.strictObject({
  inputs: noteText,
  method: noteText,
  output: noteText,
  uncertainty: noteText,
  failedConditions: noteText,
  nextOpenQuestion: noteText,
});
const checkpointSchema = workSchema.extend({ note: checkpointNoteSchema });
const submitSchema = workSchema.extend({ basedOnRevisionId: idSchema });

export type CheckpointNote = z.output<typeof checkpointNoteSchema>;
export type CreateTaskInput = WorkWriter & z.input<typeof createTaskSchema>;
export type ClaimTaskWorkInput = WorkWriter & z.input<typeof claimSchema>;
export type RenewTaskClaimInput = WorkWriter & z.input<typeof renewSchema>;
export type ReleaseTaskClaimInput = WorkWriter & z.input<typeof heldSchema>;
export type ExpireTaskClaimInput = WorkWriter & z.input<typeof expireSchema>;
export type CheckpointTaskWorkInput = WorkWriter &
  z.input<typeof checkpointSchema>;
export type SubmitTaskWorkInput = WorkWriter & z.input<typeof submitSchema>;
type WorkDraft = z.output<typeof workSchema>;

/** Results describe the moment of the write, so a replay repeats them. */
type Replayable<Result> = Result & { replayed: boolean };
export type TaskClaim = { taskState: TaskState; reservation: Reservation };
export type SavedWork = TaskClaim & {
  accepted: true;
  revisionRef: RevisionRef;
};
type LateWork = { accepted: false; lateDraftRef: RevisionRef };

interface TaskContext {
  tx: Tx;
  writer: Writer;
  actorId: Id;
  operationId: Id;
  task: {
    id: Id;
    projectId: Id;
    exclusive: boolean;
    state: TaskState;
    baseRevisionId: Id | null;
  };
  principal: Principal;
  /** Read after the locks, so a wait cannot keep an expired claim alive. */
  now: string;
}

function readCommand<Schema extends z.ZodType>(
  schema: Schema,
  { actorId, identity, ...input }: WorkWriter,
): { identity: WriteIdentity; data: z.output<Schema> } {
  return {
    identity: identity ?? { type: "person", actorId },
    data: parseInput(schema, input),
  };
}

async function requireAccess(tx: Tx, request: DbAuthRequest): Promise<void> {
  const { allowed } = await authorizeDbAction(tx, request);
  if (!allowed) throw new CommandError("access_denied");
}

/** Taken before any other lock, in the same order as record writes. */
async function lockProject(tx: Tx, { originId }: Writer, projectId: Id) {
  const rows = await tx`
    select id from projects
    where id = ${projectId} and origin_id = ${originId}
    for no key update`;
  if (rows.length === 0) throw new CommandError("access_denied");
}

async function openTask(
  tx: Tx,
  writer: Writer,
  { operationId, taskId }: z.output<typeof taskCommandSchema>,
): Promise<TaskContext> {
  const { contributor } = writer;
  const { actorId } = contributor.actor;
  const [found] = await tx<{ projectId: Id }[]>`
    select project_id as "projectId" from tasks where id = ${taskId}`;
  if (!found) throw new CommandError("access_denied");
  const { projectId } = found;
  await lockProject(tx, writer, projectId);
  const [task] = await tx<TaskContext["task"][]>`
    select id, project_id as "projectId", exclusive, state,
      base_revision_id as "baseRevisionId"
    from tasks where id = ${taskId} for update`;
  await requireAccess(tx, { actorId, action: "task.claim", projectId });
  const isAgent = contributor.type === "agent";
  const effectiveOwnerId = isAgent ? contributor.operator.actorId : actorId;
  const [live] = await tx<{ role: Role; now: Date }[]>`
    select role, clock_timestamp() as now from memberships
    where project_id = ${projectId} and actor_id = ${effectiveOwnerId}`;
  if (!task || !live) throw new CommandError("access_denied");
  const kind = isAgent ? "agent" : "human";
  return {
    tx,
    writer,
    actorId,
    operationId,
    task,
    principal: { actorId, kind, effectiveOwnerId, role: live.role },
    now: live.now.toISOString(),
  };
}

/** Runs `write` once, with the project and task locked and the rights checked. */
async function runTaskCommand<
  Data extends z.output<typeof taskCommandSchema>,
  Receipt extends postgres.JSONValue & object,
>(
  sql: postgres.Sql,
  command: string,
  schema: z.ZodType<Data>,
  input: WorkWriter,
  write: (context: TaskContext, data: Data) => Promise<Receipt>,
): Promise<Replayable<Receipt>> {
  const { identity, data } = readCommand(schema, input);
  const { result, replayed } = await runOperation(sql, {
    identity,
    operationId: data.operationId,
    request: { command, ...data },
    authorize: (tx, writer) => openTask(tx, writer, data),
    write: (_tx, _writer, context) => write(context, data),
    load: async (_tx, receipt: Receipt) => receipt,
  });
  return { ...result, replayed };
}

/** The latest reservation, or the one named. */
async function findReservation(
  { tx, task }: TaskContext,
  reservationId?: Id,
): Promise<Reservation | null> {
  type Row = Omit<Reservation, "claimedAt" | "expiresAt"> &
    Record<"claimedAt" | "expiresAt", Date>;
  const [row] = await tx<Row[]>`
    select task_id as "taskId", id as "reservationId",
      claimant_id as "claimantId", claimant_kind as "claimantKind",
      effective_owner_id as "effectiveOwnerId", generation, state,
      base_revision_id as "baseRevisionId",
      checkpoint_revision_id as "checkpointRevisionId",
      submitted_revision_id as "submittedRevisionId",
      claimed_at as "claimedAt", expires_at as "expiresAt"
    from reservations
    where task_id = ${task.id}
      ${reservationId ? tx`and id = ${reservationId}` : tx``}
    order by generation desc limit 1`;
  return row
    ? {
        ...row,
        claimedAt: row.claimedAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
      }
    : null;
}

/** The named reservation, if it is the writer's own. */
async function holdAttempt(
  context: TaskContext,
  input: z.output<typeof heldSchema>,
) {
  const { principal, now, actorId } = context;
  const { reservationId, expectedGeneration } = input;
  const reservation = await findReservation(context, reservationId);
  if (!reservation) throw new CommandError("access_denied");
  if (reservation.claimantId !== actorId) throw new WorkError("not_claimant");
  const expectedReservationId = reservationId;
  return {
    principal,
    reservation,
    expectedReservationId,
    expectedGeneration,
    now,
  };
}

async function recordChange(
  { tx, actorId, operationId, task, writer }: TaskContext,
  type: string,
  revisionId: Id | null = null,
): Promise<void> {
  await tx`
    insert into project_changes (
      project_id, type, revision_origin_id, revision_id, task_id,
      write_actor_id, write_operation_id
    ) values (
      ${task.projectId}, ${type}, ${revisionId && writer.originId},
      ${revisionId}, ${task.id}, ${actorId}, ${operationId}
    )`;
}

/** A project and all of its revisions share this installation's origin. */
async function updateReservation(
  { tx, actorId, operationId, writer }: TaskContext,
  { reservationId, ...next }: Reservation,
): Promise<void> {
  const { checkpointRevisionId, submittedRevisionId } = next;
  await tx`
    update reservations set state = ${next.state},
      expires_at = ${next.expiresAt},
      checkpoint_revision_origin_id = ${checkpointRevisionId && writer.originId},
      checkpoint_revision_id = ${checkpointRevisionId},
      submitted_revision_origin_id = ${submittedRevisionId && writer.originId},
      submitted_revision_id = ${submittedRevisionId},
      write_actor_id = ${actorId}, write_operation_id = ${operationId}
    where id = ${reservationId}`;
}

/** Reads every reservation, because a shared task can have several live ones. */
async function refreshTaskState({
  tx,
  actorId,
  operationId,
  task,
}: TaskContext): Promise<TaskState> {
  const [row] = await tx<{ state: TaskState }[]>`
    update tasks t set state = (
        select case
          when t.state = 'completed' then 'completed'
          when bool_or(state = 'consumed') then 'submitted'
          when bool_or(checkpoint_revision_id is not null) then 'checkpointed'
          when bool_or(state = 'active') then 'claimed'
          else 'open' end
        from reservations where task_id = t.id),
      write_actor_id = ${actorId}, write_operation_id = ${operationId}
    where id = ${task.id}
    returning state`;
  if (!row) throw new Error("Locked task is missing");
  return row.state;
}

async function settle(
  context: TaskContext,
  reservation: Reservation,
  type: string,
  revisionId: Id | null = null,
): Promise<TaskClaim> {
  await updateReservation(context, reservation);
  const taskState = await refreshTaskState(context);
  await recordChange(context, type, revisionId);
  return { taskState, reservation };
}

/** A contributor gives their own capacity, which makes the work runnable. */
export async function createTask(
  sql: postgres.Sql,
  input: CreateTaskInput,
): Promise<Replayable<{ taskId: Id; taskState: TaskState }>> {
  const { identity, data } = readCommand(createTaskSchema, input);
  const { operationId, projectId, baseRevisionRef, proposalRef } = data;
  const { actorId } = identity;
  const { result, replayed } = await runOperation(sql, {
    identity,
    operationId,
    request: { command: "task.create", ...data },
    async authorize(tx, writer) {
      await lockProject(tx, writer, projectId);
      await requireAccess(tx, { actorId, action: "task.claim", projectId });
      for (const ref of [baseRevisionRef, proposalRef]) {
        if (!ref) continue;
        const [row] = await tx<{ kind: RecordKind; visibility: Visibility }[]>`
          select kind, visibility from record_revisions
          where origin_id = ${ref.originId} and record_id = ${ref.recordId}
            and id = ${ref.revisionId} and project_id = ${projectId}`;
        if (!row) throw new CommandError("access_denied");
        const recordVisibility = row.visibility;
        const action = "record.read";
        await requireAccess(tx, {
          actorId,
          action,
          projectId,
          recordVisibility,
        });
        if (ref === proposalRef && row.kind !== "proposal") {
          throw new CommandError("invalid_input", {
            issues: [{ path: "proposalRef", message: "Must be a proposal" }],
          });
        }
      }
    },
    async write(tx) {
      const taskId = randomUUID();
      await tx`
        insert into tasks (
          id, project_id, title, exclusive, base_revision_origin_id,
          base_revision_id, write_actor_id, write_operation_id
        ) values (
          ${taskId}, ${projectId}, ${data.title}, ${data.exclusive},
          ${baseRevisionRef.originId}, ${baseRevisionRef.revisionId},
          ${actorId}, ${operationId}
        )`;
      await tx`
        insert into task_metadata (
          task_id, project_id, proposal_origin_id, proposal_revision_id, topic,
          estimated_minutes, skill, allocated_by_actor_id
        ) values (
          ${taskId}, ${projectId}, ${proposalRef?.originId ?? null},
          ${proposalRef?.revisionId ?? null}, ${data.topic ?? null},
          ${data.estimatedMinutes ?? null}, ${data.skill ?? null}, ${actorId}
        )`;
      await tx`
        insert into project_changes (
          project_id, type, task_id, write_actor_id, write_operation_id
        ) values (
          ${projectId}, 'task.created', ${taskId}, ${actorId}, ${operationId}
        )`;
      return { taskId, taskState: "open" as const };
    },
    load: async (_tx, receipt) => receipt,
  });
  return { ...result, replayed };
}

/** Claims an open task, or resumes one from its last checkpoint. */
export async function claimTaskWork(
  sql: postgres.Sql,
  input: ClaimTaskWorkInput,
): Promise<Replayable<TaskClaim>> {
  return runTaskCommand(
    sql,
    "task.claim",
    claimSchema,
    input,
    async (context, data) => {
      const { tx, writer, task, actorId, operationId, now } = context;
      if (task.state === "submitted" || task.state === "completed") {
        throw new WorkError("task_finished");
      }
      if (!task.baseRevisionId) throw new WorkError("no_base_revision");
      let prior = await findReservation(context);
      const isLive = prior !== null && isReservationLiveAt(prior, now);
      if (prior && !isLive) {
        const lapsed = prior.state === "active" || prior.state === "expired";
        if (lapsed && !data.resumeIfExpired) {
          throw new WorkError("claim_lapsed");
        }
        if (prior.state === "active") {
          prior = { ...prior, state: "expired" };
          await updateReservation(context, prior);
          await recordChange(context, "task.expired");
        }
      }
      // The contract models exclusive claims, so a live claim on a shared task
      // is passed as one that no longer blocks.
      const existing: Reservation | null =
        prior && isLive && !task.exclusive
          ? { ...prior, state: "released" }
          : prior;
      const next = unwrap(
        claimTask({
          principal: context.principal,
          taskId: task.id,
          reservationId: randomUUID(),
          baseRevisionId: task.baseRevisionId,
          generation: prior ? prior.generation + 1 : 1,
          expiresAt: addSeconds(now, data.leaseSeconds),
          now,
          existing,
        }),
      );
      const checkpointId = next.checkpointRevisionId;
      await tx`
        insert into reservations (
          id, task_id, project_id, generation, claimant_id, claimant_kind,
          effective_owner_id, exclusive, base_revision_origin_id,
          base_revision_id, checkpoint_revision_origin_id,
          checkpoint_revision_id, claimed_at, expires_at,
          write_actor_id, write_operation_id
        ) values (
          ${next.reservationId}, ${task.id}, ${task.projectId},
          ${next.generation}, ${next.claimantId}, ${next.claimantKind},
          ${next.effectiveOwnerId}, ${task.exclusive}, ${writer.originId},
          ${next.baseRevisionId}, ${checkpointId && writer.originId},
          ${checkpointId}, ${next.claimedAt}, ${next.expiresAt},
          ${actorId}, ${operationId}
        )`;
      const taskState = await refreshTaskState(context);
      await recordChange(context, "task.claimed");
      return { taskState, reservation: next };
    },
  );
}

const addSeconds = (instant: string, amount: number) =>
  new Date(Date.parse(instant) + amount * 1000).toISOString();

/** Adds time to the current expiry. No feed entry, since clients repeat this. */
export async function renewTaskClaim(
  sql: postgres.Sql,
  input: RenewTaskClaimInput,
): Promise<Replayable<TaskClaim>> {
  return runTaskCommand(
    sql,
    "task.renew",
    renewSchema,
    input,
    async (context, data) => {
      const attempt = await holdAttempt(context, data);
      const { expiresAt } = attempt.reservation;
      const newExpiresAt = addSeconds(expiresAt, data.extendSeconds);
      const reservation = unwrap(
        renewReservation({ ...attempt, newExpiresAt }),
      );
      if (newExpiresAt > addSeconds(context.now, MAX_LEASE_SECONDS)) {
        throw new WorkError("invalid_expiry");
      }
      await updateReservation(context, reservation);
      return { taskState: context.task.state, reservation };
    },
  );
}

export async function releaseTaskClaim(
  sql: postgres.Sql,
  input: ReleaseTaskClaimInput,
): Promise<Replayable<TaskClaim>> {
  return runTaskCommand(
    sql,
    "task.release",
    heldSchema,
    input,
    async (context, data) => {
      const attempt = await holdAttempt(context, data);
      return settle(
        context,
        unwrap(releaseReservation(attempt)),
        "task.released",
      );
    },
  );
}

/** Any contributor may free a task whose claim ran out. */
export async function expireTaskClaim(
  sql: postgres.Sql,
  input: ExpireTaskClaimInput,
): Promise<Replayable<TaskClaim>> {
  return runTaskCommand(
    sql,
    "task.expire",
    expireSchema,
    input,
    async (context, data) => {
      const reservation = await findReservation(context, data.reservationId);
      if (!reservation) throw new CommandError("access_denied");
      const expired = expireReservation({ reservation, now: context.now });
      return settle(context, unwrap(expired), "task.expired");
    },
  );
}

async function insertRevision(
  context: TaskContext,
  draft: WorkDraft,
  ref: RevisionRef,
  parents: RevisionRef[],
  type: "record.created" | "record.revised",
): Promise<void> {
  const { tx, writer, task, actorId, operationId, now } = context;
  const { visibility, reuseTerms, provenance, content } = draft;
  const document = recordRevisionSchema.parse({
    schemaVersion: 1,
    ref,
    projectId: task.projectId,
    operationId,
    parents,
    createdAt: now,
    contributors: [writer.contributor],
    visibility,
    reuseTerms,
    provenance,
    content,
  });
  await tx`
    insert into record_revisions (document, write_actor_id, write_operation_id)
    values (${tx.json(document as postgres.JSONValue)}, ${actorId},
      ${operationId})`;
  await recordChange(context, type, ref.revisionId);
}

/**
 * Adds a child of the pinned revision. When someone edited the record since the
 * claim, the child stays a branch and never replaces that edit.
 */
async function appendToPin(
  context: TaskContext,
  draft: WorkDraft,
  parentId: Id,
  revisionId: Id,
): Promise<RevisionRef> {
  const { tx, writer, task, actorId } = context;
  const { originId } = writer;
  const [record] = await tx<{ id: Id; kind: RecordKind; headId: Id }[]>`
    select c.id, c.kind, c.current_revision_id as "headId"
    from records c
    join record_revisions r on r.origin_id = c.origin_id and r.record_id = c.id
    where r.origin_id = ${originId} and r.id = ${parentId}
    for no key update of c`;
  if (!record) throw new Error("Pinned revision has no record");
  await requireAccess(tx, {
    actorId,
    action: "record.revise",
    projectId: task.projectId,
    recordVisibility: draft.visibility,
  });
  if (draft.content.kind !== record.kind) {
    throw new CommandError("kind_changed");
  }
  const ref = { originId, recordId: record.id, revisionId };
  const parent = { ...ref, revisionId: parentId };
  await insertRevision(context, draft, ref, [parent], "record.revised");
  if (record.headId === parentId) {
    await tx`
      update records set current_revision_id = ${revisionId}
      where origin_id = ${originId} and id = ${record.id}`;
  }
  return ref;
}

/** Keeps the note, and any details another kind had, as observations. */
function toLateContent(
  { title, body, ...content }: RecordContent,
  note?: CheckpointNote,
): RecordContent {
  const isAttempt = content.kind === "attempt";
  const details = isAttempt ? content.details : undefined;
  const original =
    !isAttempt && content.details
      ? JSON.stringify({ kind: content.kind, details: content.details })
      : "";
  const observations = [
    ...(details?.observations ?? []),
    ...Object.entries(note ?? {}).map(([name, text]) => `${name}: ${text}`),
    ...(original.match(/.{1,10000}/gsu) ?? []),
  ];
  return parseInput(recordContentSchema, {
    kind: "attempt",
    title,
    body,
    details: {
      outcome: "inconclusive",
      ...details,
      ...(observations.length > 0 && { observations }),
    },
  });
}

/** Saves stale work as a new record, without touching the task or its claims. */
async function saveLateDraft(
  context: TaskContext,
  draft: WorkDraft & { note?: CheckpointNote },
  stale: Reservation,
  reason: string,
): Promise<LateWork> {
  const { tx, writer, task, actorId, operationId } = context;
  const { originId } = writer;
  const { projectId } = task;
  const { visibility } = draft;
  const pinId = stale.checkpointRevisionId ?? stale.baseRevisionId;
  const [pin] = await tx<{ recordId: Id; visibility: Visibility }[]>`
    select record_id as "recordId", visibility from record_revisions
    where origin_id = ${originId} and id = ${pinId}`;
  if (!pin) throw new Error("Pinned revision is missing");
  const access = { actorId, projectId, recordVisibility: visibility };
  await requireAccess(tx, { ...access, action: "record.create" });
  await requireAccess(tx, {
    ...access,
    action: "revision.link",
    targetProjectId: projectId,
    targetRecordVisibility: pin.visibility,
  });
  const content = toLateContent(draft.content, draft.note);
  const ref = {
    originId,
    recordId: randomUUID(),
    revisionId: randomUUID(),
  };
  await tx`
    insert into records (origin_id, id, project_id, kind, current_revision_id)
    values (${originId}, ${ref.recordId}, ${projectId}, 'attempt',
      ${ref.revisionId})`;
  await insertRevision(
    context,
    { ...draft, content },
    ref,
    [],
    "record.created",
  );
  await tx`
    insert into revision_links (
      from_origin_id, from_record_id, from_revision_id, relation,
      to_origin_id, to_record_id, to_revision_id,
      write_actor_id, write_operation_id
    ) values (
      ${originId}, ${ref.recordId}, ${ref.revisionId}, 'inspired_by',
      ${originId}, ${pin.recordId}, ${pinId}, ${actorId}, ${operationId}
    )`;
  await tx`
    insert into task_late_drafts (
      id, task_id, project_id, stale_reservation_id, actor_id,
      draft_revision_origin_id, draft_revision_id, reason
    ) values (
      ${randomUUID()}, ${task.id}, ${projectId}, ${stale.reservationId},
      ${actorId}, ${originId}, ${ref.revisionId}, ${reason}
    )`;
  return { accepted: false, lateDraftRef: ref };
}

const staleCodes: ReadonlySet<DecisionCode> = new Set([
  "replayed",
  "invalid-state",
  "stale-generation",
  "reservation-expired",
]);

/**
 * Saves work under a live claim, or keeps it as a draft when the claim is lost.
 * The error is thrown after commit, so it never rolls back the saved draft.
 */
async function saveWork<Data extends WorkDraft & { note?: CheckpointNote }>(
  sql: postgres.Sql,
  command: "task.checkpointed" | "task.submitted",
  schema: z.ZodType<Data>,
  input: WorkWriter,
  decide: (
    attempt: Awaited<ReturnType<typeof holdAttempt>>,
    revisionId: Id,
    data: Data,
  ) => Decision<Reservation>,
  pin: (
    context: TaskContext,
    held: { reservation: Reservation; pinId: Id; revisionId: Id },
    data: Data,
  ) => Promise<void>,
): Promise<Replayable<SavedWork>> {
  const result = await runTaskCommand<Data, SavedWork | LateWork>(
    sql,
    command,
    schema,
    input,
    async (context, data) => {
      const attempt = await holdAttempt(context, data);
      const { reservation } = attempt;
      const revisionId = randomUUID();
      const decision = decide(attempt, revisionId, data);
      if (!decision.ok && staleCodes.has(decision.code)) {
        return saveLateDraft(context, data, reservation, decision.message);
      }
      const next = unwrap(decision);
      const pinId =
        reservation.checkpointRevisionId ?? reservation.baseRevisionId;
      const revisionRef = await appendToPin(context, data, pinId, revisionId);
      await pin(context, { reservation, pinId, revisionId }, data);
      const claim = await settle(context, next, command, revisionId);
      return { accepted: true, revisionRef, ...claim };
    },
  );
  if (result.accepted) return result;
  throw new StaleReservationError(result.lateDraftRef, result.replayed);
}

/** Throws StaleReservationError, with the saved draft, when the claim is lost. */
export async function checkpointTaskWork(
  sql: postgres.Sql,
  input: CheckpointTaskWorkInput,
): Promise<Replayable<SavedWork>> {
  return saveWork(
    sql,
    "task.checkpointed",
    checkpointSchema,
    input,
    (attempt, checkpointRevisionId) =>
      checkpointReservation({ ...attempt, checkpointRevisionId }),
    async (context, { reservation, revisionId }, { note }) => {
      const { tx, writer, task, actorId, operationId } = context;
      const checkpointId = randomUUID();
      await tx`
        insert into task_checkpoints (
          id, task_id, project_id, reservation_id, generation,
          revision_origin_id, revision_id, write_actor_id, write_operation_id
        ) values (
          ${checkpointId}, ${task.id}, ${task.projectId},
          ${reservation.reservationId}, ${reservation.generation},
          ${writer.originId}, ${revisionId}, ${actorId}, ${operationId}
        )`;
      await tx`
        insert into checkpoint_notes (
          checkpoint_id, inputs, method, output, uncertainty,
          failed_conditions, next_open_question
        ) values (
          ${checkpointId}, ${note.inputs}, ${note.method}, ${note.output},
          ${note.uncertainty}, ${note.failedConditions},
          ${note.nextOpenQuestion}
        )`;
    },
  );
}

/**
 * Hands in the work and ends the claim. It never approves a conclusion. Throws
 * StaleReservationError, with the saved draft, when the claim is lost.
 */
export async function submitTaskWork(
  sql: postgres.Sql,
  input: SubmitTaskWorkInput,
): Promise<Replayable<SavedWork>> {
  return saveWork(
    sql,
    "task.submitted",
    submitSchema,
    input,
    (attempt, submittedRevisionId, { basedOnRevisionId }) =>
      submitReservation({ ...attempt, basedOnRevisionId, submittedRevisionId }),
    async (context, { reservation, pinId, revisionId }) => {
      const { tx, writer, task, actorId, operationId } = context;
      const { originId } = writer;
      await tx`
        insert into task_submissions (
          id, task_id, project_id, reservation_id, generation,
          based_on_origin_id, based_on_id, submitted_revision_origin_id,
          submitted_revision_id, write_actor_id, write_operation_id
        ) values (
          ${randomUUID()}, ${task.id}, ${task.projectId},
          ${reservation.reservationId}, ${reservation.generation},
          ${originId}, ${pinId}, ${originId}, ${revisionId},
          ${actorId}, ${operationId}
        )`;
    },
  );
}

// Work queue. Revision refs are null when the viewer may not read them.

export interface TaskReservation {
  reservationId: Id;
  generation: number;
  claimantId: Id;
  claimantKind: "human" | "agent";
  effectiveOwnerId: Id;
  state: Reservation["state"];
  /** Active and not yet expired. */
  isLive: boolean;
  claimedAt: Date;
  expiresAt: Date;
  checkpointRef: RevisionRef | null;
  submittedRef: RevisionRef | null;
}
export interface TaskCheckpoint {
  checkpointId: Id;
  reservationId: Id;
  generation: number;
  revisionRef: RevisionRef;
  createdAt: Date;
  /** Null for a checkpoint saved without notes. */
  note: CheckpointNote | null;
}
export interface TaskLateDraft {
  lateDraftId: Id;
  staleReservationId: Id;
  actorId: Id;
  reason: string;
  draftRef: RevisionRef;
  createdAt: Date;
}
interface TaskSummary {
  taskId: Id;
  projectId: Id;
  title: string;
  state: TaskState;
  exclusive: boolean;
  claimable: boolean;
  topic: string | null;
  estimatedMinutes: number | null;
  skill: string | null;
  allocatedByActorId: Id | null;
  createdAt: Date;
  baseRevisionRef: RevisionRef | null;
  proposalRef: RevisionRef | null;
  /** The latest submitted revision. */
  evidenceRef: RevisionRef | null;
}
export interface TaskDetail extends TaskSummary {
  /** Oldest first, as are the lists below. */
  reservations: TaskReservation[];
  checkpoints: TaskCheckpoint[];
  lateDrafts: TaskLateDraft[];
}
export interface WorkQueueItem extends TaskSummary {
  latestReservation: TaskReservation | null;
  /** Where the next claimant would resume. */
  latestCheckpoint: TaskCheckpoint | null;
  lateDraftCount: number;
}

const queueSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  projectId: idSchema.optional(),
  topic: tag.optional(),
  /** Leaves out tasks without an estimate. */
  maxMinutes: z.int().positive().max(1_000_000).optional(),
  skill: tag.optional(),
  /** Whoever holds or submitted the work, or is accountable for that agent. */
  ownerActorId: idSchema.optional(),
  availability: z
    .enum([
      "open",
      "claimed",
      "checkpointed",
      "submitted",
      "completed",
      "claimable",
    ])
    .optional(),
  limit: z.int().min(1).max(100).default(50),
});
const taskDetailSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  taskId: idSchema,
});

/** One transaction, so the rights it checks hold until it has read the data. */
async function transact<Result>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  try {
    return (await sql.begin("isolation level read committed", work)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new AccessError(busy ? "busy" : "storage_failure");
  }
}

/** Project IDs the viewer may see, and where each record visibility is readable. */
type Readable = Record<"projects" | Visibility, Id[]>;

async function loadReadable(
  tx: Tx,
  actorId: Id | null,
  filter: postgres.Fragment,
): Promise<Readable> {
  const candidates = await tx<{ id: Id }[]>`
    select p.id from projects p
    where ${filter} and (p.visibility = 'public' or exists (
      select from memberships m join actors a
        on m.actor_id = coalesce(a.owner_id, a.id)
      where m.project_id = p.id and a.id = ${actorId}::uuid))
    order by p.id`;
  const readable: Readable = { projects: [], public: [], private: [] };
  for (const { id: projectId } of candidates) {
    const may = async (request: Omit<DbAuthRequest, "actorId" | "projectId">) =>
      (await authorizeDbAction(tx, { actorId, projectId, ...request })).allowed;
    if (!(await may({ action: "project.read" }))) continue;
    readable.projects.push(projectId);
    for (const recordVisibility of ["public", "private"] as const) {
      const request = { action: "record.read" as const, recordVisibility };
      if (await may(request)) readable[recordVisibility].push(projectId);
    }
  }
  return readable;
}

/** `where` sees the task as `t` and its metadata as `m`. */
async function loadTasks(
  tx: Tx,
  readable: Readable,
  where: postgres.Fragment,
  limit: number,
): Promise<TaskDetail[]> {
  const canRead = tx`r.project_id = any(case r.visibility
    when 'public' then ${readable.public}::uuid[]
    else ${readable.private}::uuid[] end)`;
  const refOf = (origin: string, id: string) => tx`(
    select r.document -> 'ref' from record_revisions r
    where r.origin_id = ${tx(origin)} and r.id = ${tx(id)} and ${canRead})`;
  const tasks = await tx<TaskSummary[]>`
    select t.id as "taskId", t.project_id as "projectId", t.title, t.state,
      t.exclusive, ${claimable(tx)} as claimable, m.topic,
      m.estimated_minutes as "estimatedMinutes", m.skill,
      m.allocated_by_actor_id as "allocatedByActorId",
      t.created_at as "createdAt",
      ${refOf("t.base_revision_origin_id", "t.base_revision_id")}
        as "baseRevisionRef",
      ${refOf("m.proposal_origin_id", "m.proposal_revision_id")}
        as "proposalRef",
      (select r.document -> 'ref' from task_submissions s
        join record_revisions r on r.origin_id = s.submitted_revision_origin_id
          and r.id = s.submitted_revision_id
        where s.task_id = t.id and ${canRead}
        order by s.generation desc limit 1) as "evidenceRef"
    from tasks t left join task_metadata m on m.task_id = t.id
    where t.project_id = any(${readable.projects}::uuid[]) and ${where}
    order by t.created_at, t.id
    limit ${limit}`;
  const ids = tasks.map(({ taskId }) => taskId);
  type Owned<Row> = Row & { taskId: Id };
  const reservations = await tx<Owned<TaskReservation>[]>`
    select v.task_id as "taskId", v.id as "reservationId", v.generation,
      v.claimant_id as "claimantId", v.claimant_kind as "claimantKind",
      v.effective_owner_id as "effectiveOwnerId", v.state,
      v.state = 'active' and v.expires_at > clock_timestamp() as "isLive",
      v.claimed_at as "claimedAt", v.expires_at as "expiresAt",
      ${refOf("v.checkpoint_revision_origin_id", "v.checkpoint_revision_id")}
        as "checkpointRef",
      ${refOf("v.submitted_revision_origin_id", "v.submitted_revision_id")}
        as "submittedRef"
    from reservations v where v.task_id = any(${ids}::uuid[])
    order by v.generation`;
  const checkpoints = await tx<Owned<TaskCheckpoint>[]>`
    select c.task_id as "taskId", c.id as "checkpointId",
      c.reservation_id as "reservationId", c.generation,
      r.document -> 'ref' as "revisionRef", c.created_at as "createdAt",
      case when n.checkpoint_id is not null then jsonb_build_object(
        'inputs', n.inputs, 'method', n.method, 'output', n.output,
        'uncertainty', n.uncertainty, 'failedConditions', n.failed_conditions,
        'nextOpenQuestion', n.next_open_question) end as note
    from task_checkpoints c
    join record_revisions r
      on r.origin_id = c.revision_origin_id and r.id = c.revision_id
    left join checkpoint_notes n on n.checkpoint_id = c.id
    where c.task_id = any(${ids}::uuid[]) and ${canRead}
    order by c.generation, c.created_at, c.id`;
  const lateDrafts = await tx<Owned<TaskLateDraft>[]>`
    select d.task_id as "taskId", d.id as "lateDraftId",
      d.stale_reservation_id as "staleReservationId", d.actor_id as "actorId",
      d.reason, r.document -> 'ref' as "draftRef", d.created_at as "createdAt"
    from task_late_drafts d
    join record_revisions r
      on r.origin_id = d.draft_revision_origin_id and r.id = d.draft_revision_id
    where d.task_id = any(${ids}::uuid[]) and ${canRead}
    order by d.created_at, d.id`;
  const of = <Row>(rows: Owned<Row>[], id: Id) =>
    rows
      .filter(({ taskId }) => taskId === id)
      .map(({ taskId: _, ...row }) => row as Row);
  return tasks.map((task) => ({
    ...task,
    reservations: of<TaskReservation>(reservations, task.taskId),
    checkpoints: of<TaskCheckpoint>(checkpoints, task.taskId),
    lateDrafts: of<TaskLateDraft>(lateDrafts, task.taskId),
  }));
}

/** Matches what `claimTaskWork` accepts. */
const claimable = (tx: Tx) => tx`(
  t.state in ('open', 'claimed', 'checkpointed') and not exists (
    select from reservations h where h.task_id = t.id and h.exclusive
      and h.state = 'active' and h.expires_at > clock_timestamp()))`;

/** Oldest tasks first, from every project the viewer may read. */
export async function listWorkQueue(
  sql: postgres.Sql,
  input: z.input<typeof queueSchema>,
): Promise<WorkQueueItem[]> {
  const query = parseInput(queueSchema, input);
  const { projectId, topic, maxMinutes, skill, ownerActorId } = query;
  return transact(sql, async (tx) => {
    const readable = await loadReadable(
      tx,
      query.viewerActorId,
      projectId
        ? tx`p.id = ${projectId}`
        : tx`exists (select from tasks t where t.project_id = p.id)`,
    );
    const availability =
      query.availability === "claimable"
        ? tx`and ${claimable(tx)}`
        : query.availability
          ? tx`and t.state = ${query.availability}`
          : tx``;
    const owner = tx`and exists (
      select from reservations o where o.task_id = t.id
        and o.state in ('active', 'consumed')
        and ${ownerActorId ?? null}::uuid
          in (o.claimant_id, o.effective_owner_id))`;
    const tasks = await loadTasks(
      tx,
      readable,
      tx`true
        ${topic ? tx`and m.topic = ${topic}` : tx``}
        ${maxMinutes ? tx`and m.estimated_minutes <= ${maxMinutes}` : tx``}
        ${skill ? tx`and m.skill = ${skill}` : tx``}
        ${ownerActorId ? owner : tx``} ${availability}`,
      query.limit,
    );
    return tasks.map(({ reservations, checkpoints, lateDrafts, ...task }) => {
      const latestReservation = reservations.at(-1) ?? null;
      const pin = latestReservation?.checkpointRef?.revisionId;
      return {
        ...task,
        latestReservation,
        latestCheckpoint:
          checkpoints.find(
            ({ revisionRef }) => revisionRef.revisionId === pin,
          ) ?? null,
        lateDraftCount: lateDrafts.length,
      };
    });
  });
}

/** Null when the task is missing or its project is not readable. */
export async function getTaskDetail(
  sql: postgres.Sql,
  input: z.input<typeof taskDetailSchema>,
): Promise<TaskDetail | null> {
  const { viewerActorId, taskId } = parseInput(taskDetailSchema, input);
  return transact(sql, async (tx) => {
    const readable = await loadReadable(
      tx,
      viewerActorId,
      tx`p.id = (select project_id from tasks where id = ${taskId})`,
    );
    const [task] = await loadTasks(tx, readable, tx`t.id = ${taskId}`, 1);
    return task ?? null;
  });
}
