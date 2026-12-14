import { randomUUID } from "node:crypto";
import {
  type Conclusion,
  type ConclusionState,
  conclusionActionSchema,
  type Decision,
  type DecisionCode,
  type Dissent,
  type Id,
  idSchema,
  type Principal,
  type RecordKind,
  type Review,
  type ReviewAction,
  type ReviewState,
  type RevisionRef,
  type Role,
  reviewActionSchema,
  reviewStateSchema,
  revisionRefSchema,
  timestampSchema,
  transitionConclusion,
  transitionReview,
  type Visibility,
} from "@furtherwork/contracts";
import {
  CommandError,
  parseInput,
  runOperation,
  type Tx,
  type WriteIdentity,
  type Writer,
} from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction, type DbAuthRequest } from "../access/authorize";

const errors = {
  invalid_input: [400, "Input is invalid"],
  forbidden: [403, "You do not have permission to do this"],
  not_found: [404, "Target does not exist"],
  self_review: [403, "People cannot review their own work or dissent"],
  same_effective_owner: [403, "Reviewer answers to the same person"],
  agent_principal: [403, "Only a person can do this"],
  assigned_reviewer_mismatch: [403, "Another reviewer is responsible"],
  dissent_open: [409, "An open dissent must be resolved first"],
  stale_revision: [409, "This is not the revision under review"],
  missing_approved_review: [409, "No current approved review of this revision"],
  invalid_state: [409, "Current state does not allow this"],
  conflict_recused: [403, "This person is recused from the review"],
  busy: [503, "Concurrent changes collided; try again"],
  storage_failure: [500, "Database rejected the request"],
} as const;
export type ReviewErrorCode = keyof typeof errors;

/** Never carries row data, SQL, or parameters. */
export class ReviewError extends Error {
  override readonly name = "ReviewError";
  readonly status: number;
  constructor(
    readonly code: ReviewErrorCode,
    options?: ErrorOptions,
  ) {
    super(errors[code][1], options);
    this.status = errors[code][0];
  }
}

const decisionErrors: Partial<Record<DecisionCode, ReviewErrorCode>> = {
  "forbidden-role": "forbidden",
  "not-author": "forbidden",
  "agent-principal": "agent_principal",
  "self-review": "self_review",
  "same-effective-owner": "same_effective_owner",
  "assigned-reviewer-mismatch": "assigned_reviewer_mismatch",
  "revision-mismatch": "stale_revision",
  "dissent-open": "dissent_open",
  "missing-approved-review": "missing_approved_review",
};
function unwrap<Value>(decision: Decision<Value>): Value {
  if (decision.ok) return decision.value;
  throw new ReviewError(decisionErrors[decision.code] ?? "invalid_state");
}

// Commands

/** A person by actor ID, or any identity the server authenticated. */
export type ReviewWriter =
  | { actorId: Id; identity?: never }
  | { identity: WriteIdentity; actorId?: never };

interface Author {
  authorId: Id;
  authorKind: "human" | "agent";
  authorEffectiveOwnerId: Id;
}
interface Subject {
  ref: RevisionRef;
  kind: RecordKind;
  isCurrent: boolean;
  /** Null when the first contributor has no account here. */
  author: Author | null;
}
interface Context {
  tx: Tx;
  originId: Id;
  operationId: Id;
  projectId: Id;
  principal: Principal;
}
interface ReviewContext extends Context {
  review: Review;
  subject: RevisionRef;
  taskId: Id | null;
  recused: Id[];
}

interface Command<Data, Scope, Receipt> {
  name: string;
  schema: z.ZodType<Data>;
  humanOnly: boolean;
  /** Locks and checks access. Runs on replays too. */
  open(tx: Tx, writer: Writer, data: NoInfer<Data>): Promise<Scope>;
  write(scope: Scope, data: NoInfer<Data>): Promise<Receipt>;
}

/** Results describe the moment of the write, so a replay repeats them. */
async function runCommand<
  Data extends { operationId: Id },
  Scope,
  Receipt extends postgres.JSONValue & object,
>(
  sql: postgres.Sql,
  { actorId, identity, ...input }: ReviewWriter & object,
  command: Command<Data, Scope, Receipt>,
): Promise<Receipt & { replayed: boolean }> {
  try {
    const data = parseInput(command.schema, input);
    const { result, replayed } = await runOperation(sql, {
      identity: identity ?? { type: "person", actorId },
      operationId: data.operationId,
      request: { command: command.name, ...data },
      authorize: (tx, writer) => {
        if (command.humanOnly && writer.contributor.type === "agent") {
          throw new ReviewError("agent_principal");
        }
        return command.open(tx, writer, data);
      },
      write: (_tx, _writer, scope) => command.write(scope, data),
      load: async (_tx, receipt: Receipt) => receipt,
    });
    return { ...result, replayed };
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    const { code } = error;
    if (code === "identity_rejected") {
      const id = actorId ?? identity?.actorId ?? null;
      const agents = await sql`
        select from actors where id = ${id} and kind = 'agent'`;
      const isAgent = !identity && agents.length > 0;
      throw new ReviewError(isAgent ? "agent_principal" : "forbidden");
    }
    if (
      code === "invalid_input" ||
      code === "busy" ||
      code === "storage_failure"
    ) {
      throw new ReviewError(code, { cause: error });
    }
    throw error;
  }
}

const may = async (tx: Tx, request: DbAuthRequest) =>
  (await authorizeDbAction(tx, request)).allowed;

/** Serializes review and record writes in a project; needs a contributor. */
async function openProject(
  tx: Tx,
  { originId, contributor }: Writer,
  { operationId, projectId }: { operationId: Id; projectId: Id },
): Promise<Context> {
  const { actorId } = contributor.actor;
  const locked = await tx`
    select id from projects
    where id = ${projectId} and origin_id = ${originId}
    for no key update`;
  const access = { actorId, projectId };
  if (
    locked.length === 0 ||
    !(await may(tx, { ...access, action: "project.read" }))
  ) {
    throw new ReviewError("not_found");
  }
  if (!(await may(tx, { ...access, action: "record.create" }))) {
    throw new ReviewError("forbidden");
  }
  const isAgent = contributor.type === "agent";
  const effectiveOwnerId = isAgent ? contributor.operator.actorId : actorId;
  const [live] = await tx<{ role: Role }[]>`
    select role from memberships
    where project_id = ${projectId} and actor_id = ${effectiveOwnerId}
    for share`;
  if (!live) throw new ReviewError("forbidden");
  const kind = isAgent ? "agent" : "human";
  const principal = { actorId, kind, effectiveOwnerId, role: live.role };
  return { tx, originId, operationId, projectId, principal } as Context;
}

/** Authorship comes from the revision, never from whoever asks. */
async function loadSubject(
  { tx, originId, projectId, principal }: Context,
  ref: Omit<RevisionRef, "recordId"> & { recordId?: Id },
): Promise<Subject> {
  type Row = Omit<Subject, "author"> & { visibility: Visibility } & {
    [Key in keyof Author]: Author[Key] | null;
  };
  const [row] = await tx<Row[]>`
    select r.document -> 'ref' as ref, r.kind, r.visibility,
      k.current_revision_id = r.id as "isCurrent", a.id as "authorId",
      a.kind as "authorKind",
      actor_effective_owner(a.id) as "authorEffectiveOwnerId"
    from record_revisions r
    join records k on k.origin_id = r.origin_id and k.id = r.record_id
    left join actors a
      on a.id = (r.document #>> '{contributors,0,actor,actorId}')::uuid
      and r.document #>> '{contributors,0,actor,originId}' = ${originId}
    where r.origin_id = ${ref.originId} and r.id = ${ref.revisionId}
      and r.project_id = ${projectId}
      ${ref.recordId ? tx`and r.record_id = ${ref.recordId}` : tx``}`;
  const readable =
    row &&
    (await may(tx, {
      actorId: principal.actorId,
      action: "record.read",
      projectId,
      recordVisibility: row.visibility,
    }));
  if (!readable) throw new ReviewError("not_found");
  const { authorId, authorKind, authorEffectiveOwnerId } = row;
  return {
    ref: row.ref,
    kind: row.kind,
    isCurrent: row.isCurrent,
    author:
      authorId && authorKind && authorEffectiveOwnerId
        ? { authorId, authorKind, authorEffectiveOwnerId }
        : null,
  };
}

function requireAuthor({ author }: Subject): Author {
  if (!author) throw new ReviewError("invalid_state");
  return author;
}

function requireIndependent(
  person: Pick<Principal, "actorId" | "kind" | "effectiveOwnerId">,
  author: Omit<Author, "authorKind">,
): void {
  if (person.kind === "agent") throw new ReviewError("agent_principal");
  if (person.actorId === author.authorId) throw new ReviewError("self_review");
  if (person.effectiveOwnerId === author.authorEffectiveOwnerId) {
    throw new ReviewError("same_effective_owner");
  }
}

/** An independent person with a live reviewer or owner role, not recused. */
async function requireReviewer(
  { tx, projectId }: Context,
  actorId: Id,
  author: Omit<Author, "authorKind">,
  recused: Id[] = [],
  action: "review.decide" | "conclusion.accept" = "review.decide",
): Promise<void> {
  const { authorId, authorEffectiveOwnerId } = author;
  const [person] = await tx<Pick<Principal, "kind" | "effectiveOwnerId">[]>`
    select kind, coalesce(owner_id, id) as "effectiveOwnerId"
    from actors where id = ${actorId}`;
  if (!person) throw new ReviewError("not_found");
  requireIndependent({ actorId, ...person }, author);
  const scope = { projectId, authorId, authorEffectiveOwnerId };
  if (!(await may(tx, { actorId, action, ...scope }))) {
    throw new ReviewError("forbidden");
  }
  if (recused.includes(actorId)) throw new ReviewError("conflict_recused");
}

const loadDissents = (tx: Tx, where: postgres.Fragment) => tx<Dissent[]>`
  select d.id as "dissentId", d.actor_id as "actorId",
    d.effective_owner_id as "effectiveOwnerId", d.actor_kind as kind,
    d.subject_revision_id as "subjectRevisionId", d.status
  from review_dissents d where ${where} order by d.created_at, d.id`;

async function loadReview(context: Context, id: Id): Promise<ReviewContext> {
  const { tx, projectId } = context;
  type Row = Omit<Review, "dissents"> &
    Pick<ReviewContext, "subject" | "taskId" | "recused">;
  const [row] = await tx<Row[]>`
    select q.id as "reviewId", q.subject_revision_id as "subjectRevisionId",
      q.author_id as "authorId", q.state, q.reviewer_id as "reviewerId",
      q.author_effective_owner_id as "authorEffectiveOwnerId",
      q.assigned_reviewer_id as "assignedReviewerId", q.task_id as "taskId",
      r.document -> 'ref' as subject,
      coalesce(m.recused_actor_ids, '{}') as recused
    from reviews q
    join record_revisions r on r.origin_id = q.subject_revision_origin_id
      and r.id = q.subject_revision_id
    left join review_queue_meta m on m.review_id = q.id
    where q.id = ${id} and q.project_id = ${projectId}
    for update of q`;
  if (!row) throw new ReviewError("not_found");
  const { subject, taskId, recused, ...review } = row;
  await loadSubject(context, subject);
  const dissents = [...(await loadDissents(tx, tx`d.review_id = ${id}`))];
  return {
    ...context,
    review: { ...review, dissents },
    subject,
    taskId,
    recused,
  };
}

async function openReview(
  tx: Tx,
  writer: Writer,
  { operationId, reviewId }: { operationId: Id; reviewId: Id },
): Promise<ReviewContext> {
  const [found] = await tx<{ projectId: Id }[]>`
    select project_id as "projectId" from reviews where id = ${reviewId}`;
  if (!found) throw new ReviewError("not_found");
  const scope = { operationId, projectId: found.projectId };
  return loadReview(await openProject(tx, writer, scope), reviewId);
}

async function recordChange(
  { tx, projectId, principal, operationId }: Context,
  type: string,
  about: { subject?: RevisionRef; reviewId?: Id; taskId?: Id | null } = {},
): Promise<void> {
  const { subject, reviewId, taskId } = about;
  await tx`
    insert into project_changes (
      project_id, type, revision_origin_id, revision_id, review_id, task_id,
      write_actor_id, write_operation_id
    ) values (
      ${projectId}, ${type}, ${subject?.originId ?? null},
      ${subject?.revisionId ?? null}, ${reviewId ?? null}, ${taskId ?? null},
      ${principal.actorId}, ${operationId}
    )`;
}

async function saveReview(context: ReviewContext, next: Review) {
  const { tx, principal, operationId } = context;
  await tx`
    update reviews set state = ${next.state}, reviewer_id = ${next.reviewerId},
      assigned_reviewer_id = ${next.assignedReviewerId},
      write_actor_id = ${principal.actorId}, write_operation_id = ${operationId}
    where id = ${next.reviewId}`;
}
const reviewChange = (context: ReviewContext, type: string) =>
  recordChange(context, type, {
    subject: context.subject,
    reviewId: context.review.reviewId,
    taskId: context.taskId,
  });
const isPending = ({ state }: Review) =>
  state === "requested" || state === "in-progress";

const text = z.string().regex(/\S/).max(20_000);
const expertiseSchema = z.string().regex(/\S/).max(120);
const inProject = z.strictObject({
  operationId: idSchema,
  projectId: idSchema,
});
const onReview = z.strictObject({ operationId: idSchema, reviewId: idSchema });

const requestSchema = inProject.extend({
  subjectRef: revisionRefSchema,
  taskId: idSchema.optional(),
  expertise: expertiseSchema.optional(),
  dueAt: timestampSchema.optional(),
  assignedReviewerId: idSchema.optional(),
});
const assignSchema = onReview.extend({ reviewerActorId: idSchema });
const reportSchema = onReview.extend({
  subjectRevisionId: idSchema,
  claimText: text,
  testMethod: text,
  inputsText: text,
  resultText: text,
  scopeText: text,
  uncertaintyText: text,
  /** Whether the check ran clean, apart from whether it was the right check. */
  checkOutcome: z.enum(["passed", "failed", "not_run"]),
  addressesQuestion: z.enum(["yes", "no", "unclear"]),
});
const decideSchema = onReview
  .extend({
    subjectRevisionId: idSchema,
    action: reviewActionSchema,
    /** Names a new dissent; one is generated when left out. */
    dissentId: idSchema.optional(),
    dissentToResolveId: idSchema.optional(),
    note: text.optional(),
  })
  .refine(
    (input) =>
      (input.action === "resolve-dissent") ===
      (input.dissentToResolveId !== undefined),
    { path: ["dissentToResolveId"], message: "Only for resolve-dissent" },
  );
const resolveSourceSchema = inProject.extend({
  normalizedSourceKey: text,
  revisionARef: revisionRefSchema,
  revisionBRef: revisionRefSchema,
  disposition: z.enum(["confirmed_duplicate", "distinct_evidence"]),
  note: text.optional(),
});
const createConclusionSchema = inProject.extend({
  subjectRef: revisionRefSchema,
  questionRef: revisionRefSchema.optional(),
});
const conclusionTransitionSchema = z.strictObject({
  operationId: idSchema,
  conclusionId: idSchema,
  action: conclusionActionSchema,
  reviewId: idSchema.optional(),
  replacementConclusionId: idSchema.optional(),
});

export type RequestReviewInput = ReviewWriter & z.input<typeof requestSchema>;
export type AssignReviewerInput = ReviewWriter & z.input<typeof assignSchema>;
export type RecuseInput = ReviewWriter & z.input<typeof onReview>;
export type ReviewReportInput = ReviewWriter & z.input<typeof reportSchema>;
export type DecideReviewInput = ReviewWriter & z.input<typeof decideSchema>;
export type ResolveSourceInput = ReviewWriter &
  z.input<typeof resolveSourceSchema>;
export type CreateConclusionInput = ReviewWriter &
  z.input<typeof createConclusionSchema>;
export type TransitionConclusionInput = ReviewWriter &
  z.input<typeof conclusionTransitionSchema>;

export const requestReview = (sql: postgres.Sql, input: RequestReviewInput) =>
  runCommand(sql, input, {
    name: "review.request",
    schema: requestSchema,
    humanOnly: false,
    open: openProject,
    async write(context, data) {
      const { tx, projectId, principal, operationId } = context;
      const { taskId = null, assignedReviewerId = null } = data;
      const subject = await loadSubject(context, data.subjectRef);
      const author = requireAuthor(subject);
      if (taskId) {
        const tasks = await tx`
          select id from tasks where id = ${taskId} and project_id = ${projectId}`;
        if (tasks.length === 0) throw new ReviewError("not_found");
      }
      if (assignedReviewerId) {
        await requireReviewer(context, assignedReviewerId, author);
      }
      const reviewId = randomUUID();
      const { originId, revisionId } = subject.ref;
      await tx`
        insert into reviews (
          id, project_id, task_id, subject_revision_origin_id,
          subject_revision_id, author_id, author_kind,
          author_effective_owner_id, assigned_reviewer_id, state,
          write_actor_id, write_operation_id
        ) values (
          ${reviewId}, ${projectId}, ${taskId}, ${originId}, ${revisionId},
          ${author.authorId}, ${author.authorKind},
          ${author.authorEffectiveOwnerId}, ${assignedReviewerId}, 'requested',
          ${principal.actorId}, ${operationId}
        )`;
      await tx`
        insert into review_queue_meta (review_id, project_id, expertise, due_at)
        values (${reviewId}, ${projectId}, ${data.expertise ?? null},
          ${data.dueAt ?? null})`;
      const about = { subject: subject.ref, reviewId, taskId };
      await recordChange(context, "review.requested", about);
      const state: ReviewState = "requested";
      return { reviewId, state, ...author, assignedReviewerId };
    },
  });

/** Owners assign anyone eligible. Reviewers may take an unassigned review. */
export const assignReviewer = (sql: postgres.Sql, input: AssignReviewerInput) =>
  runCommand(sql, input, {
    name: "review.assign",
    schema: assignSchema,
    humanOnly: true,
    open: openReview,
    async write(context, { reviewId, reviewerActorId }) {
      const { principal, review, recused } = context;
      if (principal.role !== "owner") {
        if (principal.actorId !== reviewerActorId) {
          throw new ReviewError("forbidden");
        }
        const { assignedReviewerId } = review;
        if (assignedReviewerId && assignedReviewerId !== reviewerActorId) {
          throw new ReviewError("assigned_reviewer_mismatch");
        }
      }
      await requireReviewer(context, reviewerActorId, review, recused);
      if (!isPending(review)) throw new ReviewError("invalid_state");
      const keepsWork =
        review.reviewerId === null || review.reviewerId === reviewerActorId;
      const next: Review = {
        ...review,
        assignedReviewerId: reviewerActorId,
        ...(!keepsWork && { state: "requested", reviewerId: null }),
      };
      await saveReview(context, next);
      await reviewChange(context, "review.assigned");
      const { state } = next;
      return { reviewId, state, assignedReviewerId: reviewerActorId };
    },
  });

/** A decided review must be reopened or appealed before anyone steps back. */
export const recuseFromReview = (sql: postgres.Sql, input: RecuseInput) =>
  runCommand(sql, input, {
    name: "review.recuse",
    schema: onReview,
    humanOnly: true,
    open: openReview,
    async write(context, { reviewId }) {
      const { tx, projectId, review, principal } = context;
      const { actorId } = principal;
      if (!isPending(review)) throw new ReviewError("invalid_state");
      const recusedActorIds = [...new Set([...context.recused, actorId])];
      await tx`
        insert into review_queue_meta (review_id, project_id, recused_actor_ids)
        values (${reviewId}, ${projectId}, ${recusedActorIds}::uuid[])
        on conflict (review_id) do update
          set recused_actor_ids = excluded.recused_actor_ids, updated_at = now()`;
      const next: Review = {
        ...review,
        ...(review.assignedReviewerId === actorId && {
          assignedReviewerId: null,
        }),
        ...(review.reviewerId === actorId && {
          state: "requested",
          reviewerId: null,
        }),
      };
      await saveReview(context, next);
      await reviewChange(context, "review.recused");
      const { state, assignedReviewerId } = next;
      return { reviewId, state, assignedReviewerId, recusedActorIds };
    },
  });

/** Any independent reviewer may report, so minority findings are kept too. */
export const recordReviewReport = (
  sql: postgres.Sql,
  input: ReviewReportInput,
) =>
  runCommand(sql, input, {
    name: "review.report",
    schema: reportSchema,
    humanOnly: true,
    open: openReview,
    async write(context, data) {
      const { tx, projectId, operationId, principal, review } = context;
      const { actorId } = principal;
      await requireReviewer(context, actorId, review, context.recused);
      if (data.subjectRevisionId !== review.subjectRevisionId) {
        throw new ReviewError("stale_revision");
      }
      if (review.state === "withdrawn") throw new ReviewError("invalid_state");
      const reportId = randomUUID();
      const { reviewId, checkOutcome, addressesQuestion } = data;
      await tx`
        insert into review_reports (
          id, review_id, project_id, subject_revision_origin_id,
          subject_revision_id, claim_text, test_method, inputs_text,
          result_text, scope_text, uncertainty_text, check_outcome,
          addresses_question, reviewer_actor_id, write_actor_id,
          write_operation_id
        ) values (
          ${reportId}, ${reviewId}, ${projectId}, ${context.subject.originId},
          ${data.subjectRevisionId}, ${data.claimText}, ${data.testMethod},
          ${data.inputsText}, ${data.resultText}, ${data.scopeText},
          ${data.uncertaintyText}, ${checkOutcome}, ${addressesQuestion},
          ${actorId}, ${actorId}, ${operationId}
        )`;
      await reviewChange(context, "review.reported");
      return { reportId, reviewId, checkOutcome, addressesQuestion };
    },
  });

/** Moves a review. Decisions and dissents are only ever added to. */
export const decideReview = (sql: postgres.Sql, input: DecideReviewInput) =>
  runCommand(sql, input, {
    name: "review.decide",
    schema: decideSchema,
    humanOnly: true,
    open: openReview,
    async write(context, data) {
      const { tx, projectId, operationId, principal, subject } = context;
      const { review } = context;
      const { action, reviewId, subjectRevisionId, note = null } = data;
      const { actorId } = principal;
      if (action !== "appeal" && action !== "withdraw") {
        requireIndependent(principal, review);
        if (context.recused.includes(actorId)) {
          throw new ReviewError("conflict_recused");
        }
      }
      if (subjectRevisionId !== review.subjectRevisionId) {
        throw new ReviewError("stale_revision");
      }
      const dissentId = data.dissentId ?? randomUUID();
      const { dissentToResolveId } = data;
      const next = unwrap(
        transitionReview({
          review,
          action,
          principal,
          subjectRevisionId,
          dissentId,
          ...(dissentToResolveId && { dissentToResolveId }),
        }),
      );
      const { assignedReviewerId, reviewerId, state, dissents } = next;
      if (
        assignedReviewerId &&
        reviewerId &&
        assignedReviewerId !== reviewerId
      ) {
        throw new ReviewError("assigned_reviewer_mismatch");
      }
      const isDissent = action === "dissent";
      if (isDissent) {
        await tx`
          insert into review_dissents (
            id, review_id, project_id, subject_revision_origin_id,
            subject_revision_id, actor_id, actor_kind, effective_owner_id,
            write_actor_id, write_operation_id
          ) values (
            ${dissentId}, ${reviewId}, ${projectId}, ${subject.originId},
            ${subjectRevisionId}, ${actorId}, 'human', ${actorId},
            ${actorId}, ${operationId}
          )`;
      }
      const decisionId = randomUUID();
      await tx`
        insert into review_decisions (
          id, review_id, project_id, subject_revision_origin_id,
          subject_revision_id, action, actor_id, actor_kind,
          effective_owner_id, actor_role, dissent_id,
          write_actor_id, write_operation_id
        ) values (
          ${decisionId}, ${reviewId}, ${projectId}, ${subject.originId},
          ${subjectRevisionId}, ${action}, ${actorId}, 'human', ${actorId},
          ${principal.role},
          ${isDissent ? dissentId : (dissentToResolveId ?? null)},
          ${actorId}, ${operationId}
        )`;
      // The decision trigger needs the dissent to be open, so it closes after.
      if (dissentToResolveId) {
        await tx`
          update review_dissents set status = 'resolved',
            resolved_by_actor_id = ${actorId}, resolved_at = now(),
            write_actor_id = ${actorId}, write_operation_id = ${operationId}
          where id = ${dissentToResolveId}`;
      }
      // A late dissent leaves an approved row alone; its trigger would refuse.
      if (state !== review.state || reviewerId !== review.reviewerId) {
        await saveReview(context, next);
      }
      await reviewChange(context, "review.decided");
      // review_decisions has no note column; `loadReviews` reads this receipt.
      return {
        decisionId,
        reviewId,
        action,
        state,
        assignedReviewerId,
        reviewerId,
        dissents,
        note,
      };
    },
  });

// Duplicate sources. People decide; nothing here merges evidence.

/** The digest of the copy, else its URL, else the citation text. */
const sourceKey = (tx: Tx) => tx`coalesce(c.sha256,
  lower(rtrim(btrim(c.url), '/')),
  lower(btrim(regexp_replace(c.citation, '\\s+', ' ', 'g'))))`;

/** Needs a reviewer or owner independent of both revisions' authors. */
export const resolveSourceDuplicate = (
  sql: postgres.Sql,
  input: ResolveSourceInput,
) =>
  runCommand(sql, input, {
    name: "source.resolve",
    schema: resolveSourceSchema,
    humanOnly: true,
    open: openProject,
    async write(context, data) {
      const { tx, projectId, principal, operationId } = context;
      const { normalizedSourceKey, disposition, note = null } = data;
      const { actorId, role } = principal;
      const a = await loadSubject(context, data.revisionARef);
      const b = await loadSubject(context, data.revisionBRef);
      if (role !== "reviewer" && role !== "owner") {
        throw new ReviewError("forbidden");
      }
      for (const { author } of [a, b]) {
        if (author) requireIndependent(principal, author);
      }
      const citing = await tx`
        select distinct c.origin_id, c.revision_id from revision_citations c
        where (c.origin_id, c.revision_id) in (
            (${a.ref.originId}::uuid, ${a.ref.revisionId}::uuid),
            (${b.ref.originId}::uuid, ${b.ref.revisionId}::uuid))
          and ${sourceKey(tx)} = ${normalizedSourceKey}`;
      if (citing.length !== 2) throw new ReviewError("invalid_input");
      const resolutionId = randomUUID();
      await tx`
        insert into source_duplicate_resolutions (
          id, project_id, normalized_source_key, revision_a_origin_id,
          revision_a_id, revision_b_origin_id, revision_b_id, disposition,
          note, resolved_by_actor_id, write_actor_id, write_operation_id
        ) values (
          ${resolutionId}, ${projectId}, ${normalizedSourceKey},
          ${a.ref.originId}, ${a.ref.revisionId}, ${b.ref.originId},
          ${b.ref.revisionId}, ${disposition}, ${note}, ${actorId},
          ${actorId}, ${operationId}
        )`;
      await recordChange(context, "source.resolved");
      return { resolutionId, normalizedSourceKey, disposition };
    },
  });

// Conclusions. Finishing a task never touches them.

/** Migration 0007 adds `pending-recheck`, which only corrections may leave. */
export type StoredConclusionState = ConclusionState | "pending-recheck";

/** Starts as an unreviewed draft, credited to the subject's own author. */
export const createConclusion = (
  sql: postgres.Sql,
  input: CreateConclusionInput,
) =>
  runCommand(sql, input, {
    name: "conclusion.create",
    schema: createConclusionSchema,
    humanOnly: false,
    open: openProject,
    async write(context, { subjectRef, questionRef }) {
      const { tx, projectId, principal, operationId } = context;
      const subject = await loadSubject(context, subjectRef);
      const { authorId, authorEffectiveOwnerId } = requireAuthor(subject);
      const question = questionRef && (await loadSubject(context, questionRef));
      if (question && question.kind !== "question") {
        throw new ReviewError("invalid_input");
      }
      const conclusionId = randomUUID();
      const state: StoredConclusionState = "draft";
      await tx`
        insert into conclusions (
          id, project_id, question_revision_origin_id, question_revision_id,
          subject_revision_origin_id, subject_revision_id, author_id,
          author_effective_owner_id, state, write_actor_id, write_operation_id
        ) values (
          ${conclusionId}, ${projectId}, ${question?.ref.originId ?? null},
          ${question?.ref.revisionId ?? null}, ${subject.ref.originId},
          ${subject.ref.revisionId}, ${authorId}, ${authorEffectiveOwnerId},
          ${state}, ${principal.actorId}, ${operationId}
        )`;
      const about = { subject: subject.ref };
      await recordChange(context, "conclusion.created", about);
      return { conclusionId, state, authorId, authorEffectiveOwnerId };
    },
  });

/** The review, if it covers this revision and no later review replaced it. */
async function findCurrentReview(
  context: Context,
  reviewId: Id,
  { originId, revisionId }: RevisionRef,
): Promise<ReviewContext | null> {
  const [latest] = await context.tx<{ id: Id }[]>`
    select id from reviews
    where subject_revision_origin_id = ${originId}
      and subject_revision_id = ${revisionId} and state <> 'withdrawn'
    order by created_at desc, id desc limit 1`;
  return latest?.id === reviewId ? loadReview(context, reviewId) : null;
}

export const transitionConclusionState = (
  sql: postgres.Sql,
  input: TransitionConclusionInput,
) =>
  runCommand(sql, input, {
    name: "conclusion.transition",
    schema: conclusionTransitionSchema,
    humanOnly: false,
    async open(tx, writer, { operationId, conclusionId }) {
      const [found] = await tx<{ projectId: Id }[]>`
        select project_id as "projectId" from conclusions
        where id = ${conclusionId}`;
      if (!found) throw new ReviewError("not_found");
      const scope = { operationId, projectId: found.projectId };
      return openProject(tx, writer, scope);
    },
    async write(context, data) {
      const { tx, projectId, principal, operationId } = context;
      const { conclusionId, action, replacementConclusionId } = data;
      type Row = Omit<Conclusion, "dissents" | "state"> & {
        state: StoredConclusionState;
        originId: Id;
      };
      const [row] = await tx<Row[]>`
        select id as "conclusionId", state, author_id as "authorId",
          subject_revision_origin_id as "originId",
          subject_revision_id as "subjectRevisionId",
          author_effective_owner_id as "authorEffectiveOwnerId",
          accepted_review_id as "acceptedReviewId",
          replacement_conclusion_id as "replacementConclusionId"
        from conclusions where id = ${conclusionId} for update`;
      if (!row) throw new ReviewError("not_found");
      const { originId, state, ...stored } = row;
      const revisionId = stored.subjectRevisionId;
      const subject = await loadSubject(context, { originId, revisionId });
      let current: ReviewContext | null = null;
      if (action === "accept" || action === "reject") {
        const { actorId } = principal;
        const right = "conclusion.accept";
        await requireReviewer(context, actorId, stored, [], right);
      }
      if (state === "pending-recheck") throw new ReviewError("invalid_state");
      if (action === "accept") {
        if (!subject.isCurrent) throw new ReviewError("stale_revision");
        current =
          data.reviewId === undefined
            ? null
            : await findCurrentReview(context, data.reviewId, subject.ref);
        if (current?.recused.includes(principal.actorId)) {
          throw new ReviewError("conflict_recused");
        }
        if (current !== null) {
          const [superseded] = await tx<{ id: Id }[]>`
            with recursive deps(origin_id, revision_id) as (
              values (${originId}::uuid, ${revisionId}::uuid)
              union
              select l.to_origin_id, l.to_revision_id
              from revision_links l
              join deps d
                on l.from_origin_id = d.origin_id
                and l.from_revision_id = d.revision_id
              where l.relation = 'depends_on'
            ),
            approved as (
              select max(created_at) as at
              from review_decisions
              where review_id = ${current.review.reviewId}
                and action = 'accept'
            )
            select k.id
            from corrections k
            join deps d
              on k.target_revision_origin_id = d.origin_id
              and k.target_revision_id = d.revision_id
            cross join approved
            where approved.at is not null and k.created_at > approved.at
            limit 1`;
          if (superseded) throw new ReviewError("stale_revision");
        }
      }
      if (action === "supersede" && replacementConclusionId) {
        const [replacement] = await tx<{ state: StoredConclusionState }[]>`
          select state from conclusions
          where id = ${replacementConclusionId} and project_id = ${projectId}`;
        if (!replacement) throw new ReviewError("not_found");
        const dead = ["rejected", "withdrawn", "superseded"];
        if (dead.includes(replacement.state)) {
          throw new ReviewError("invalid_state");
        }
      }
      // Every review of this revision counts, so a fresh review cannot be
      // used to leave an open dissent behind.
      const dissents = await loadDissents(
        tx,
        tx`d.subject_revision_origin_id = ${originId}
          and d.subject_revision_id = ${revisionId}`,
      );
      const next = unwrap(
        transitionConclusion({
          conclusion: { ...stored, state, dissents: [...dissents] },
          action,
          principal,
          review: current?.review ?? null,
          ...(replacementConclusionId && { replacementConclusionId }),
        }),
      );
      const { acceptedReviewId } = next;
      const replacementId = next.replacementConclusionId;
      await tx`
        update conclusions set state = ${next.state},
          accepted_review_id = ${acceptedReviewId},
          replacement_conclusion_id = ${replacementId},
          write_actor_id = ${principal.actorId},
          write_operation_id = ${operationId}, updated_at = now()
        where id = ${conclusionId}`;
      await recordChange(context, `conclusion.${action.replaceAll("-", "_")}`, {
        subject: subject.ref,
        ...(current && { reviewId: current.review.reviewId }),
      });
      return {
        conclusionId,
        state: next.state,
        acceptedReviewId,
        replacementConclusionId: replacementId,
      };
    },
  });

// Reads. Anything about a revision the viewer cannot read is left out whole,
// because reports and dissents describe what it says.

export interface SubjectSummary {
  ref: RevisionRef;
  kind: RecordKind;
  title: string;
  visibility: Visibility;
  /** False once the record has a newer revision. */
  isCurrent: boolean;
}
export interface ReviewReport {
  reportId: Id;
  subjectRevisionId: Id;
  claimText: string;
  testMethod: string;
  inputsText: string;
  resultText: string;
  scopeText: string;
  uncertaintyText: string;
  checkOutcome: "passed" | "failed" | "not_run";
  addressesQuestion: "yes" | "no" | "unclear";
  reviewerActorId: Id;
  createdAt: Date;
}
export interface ReviewDissent extends Dissent {
  resolvedByActorId: Id | null;
  resolvedAt: Date | null;
  createdAt: Date;
}
export interface ReviewDecision {
  decisionId: Id;
  action: ReviewAction;
  actorId: Id;
  actorRole: Role;
  dissentId: Id | null;
  note: string | null;
  createdAt: Date;
}
/** `unreviewed` means that no decision stands. */
export type ReviewStatus = "unreviewed" | "approved" | "not-approved";
interface ReviewSummary extends Author {
  reviewId: Id;
  projectId: Id;
  taskId: Id | null;
  state: ReviewState;
  reviewStatus: ReviewStatus;
  assignedReviewerId: Id | null;
  reviewerId: Id | null;
  expertise: string | null;
  dueAt: Date | null;
  isOverdue: boolean;
  /** The viewer is the author, answers for the author, or is recused. */
  hasConflict: boolean;
  openDissentCount: number;
  createdAt: Date;
  subject: SubjectSummary;
}
export interface ReviewQueueItem extends ReviewSummary {
  latestReport: ReviewReport | null;
}
/** Lists are oldest first. */
export interface ReviewDetail extends ReviewSummary {
  recusedActorIds: Id[];
  reports: ReviewReport[];
  dissents: ReviewDissent[];
  decisions: ReviewDecision[];
}
export interface ProjectConclusion {
  conclusionId: Id;
  projectId: Id;
  state: StoredConclusionState;
  /** `approved` only while accepted on a review that is still approved. */
  reviewStatus: ReviewStatus;
  authorId: Id;
  authorEffectiveOwnerId: Id;
  acceptedReviewId: Id | null;
  replacementConclusionId: Id | null;
  createdAt: Date;
  updatedAt: Date;
  subject: SubjectSummary;
  /** Null when there is none, or the viewer may not read it. */
  questionRef: RevisionRef | null;
  openDissentCount: number;
  /** Every review of the exact subject revision. */
  reviews: ReviewDetail[];
}
export interface DuplicateSourceCandidate {
  normalizedSourceKey: string;
  references: {
    ref: RevisionRef;
    kind: RecordKind;
    title: string;
    citation: string;
    url: string | null;
    sha256: string | null;
  }[];
  /** Oldest first; a later one is a newer opinion, not a replacement. */
  resolutions: {
    resolutionId: Id;
    revisionARef: RevisionRef;
    revisionBRef: RevisionRef;
    disposition: "confirmed_duplicate" | "distinct_evidence";
    note: string | null;
    resolvedByActorId: Id;
    createdAt: Date;
  }[];
}

type Readable = Record<"projects" | Visibility, Id[]>;

/** One transaction, so the rights it checks hold until it has read the data. */
async function readAs<Result>(
  sql: postgres.Sql,
  actorId: Id | null,
  filter: (tx: Tx) => postgres.Fragment,
  read: (tx: Tx, readable: Readable) => Promise<Result>,
): Promise<Result> {
  const run = async (tx: Tx) => {
    const candidates = await tx<{ id: Id }[]>`
      select p.id from projects p
      where ${filter(tx)} and (p.visibility = 'public' or exists (
        select from memberships m join actors a
          on m.actor_id = coalesce(a.owner_id, a.id)
        where m.project_id = p.id and a.id = ${actorId}::uuid))
      order by p.id`;
    const readable: Readable = { projects: [], public: [], private: [] };
    for (const { id: projectId } of candidates) {
      const scope = { actorId, projectId };
      if (!(await may(tx, { ...scope, action: "project.read" }))) continue;
      readable.projects.push(projectId);
      for (const recordVisibility of ["public", "private"] as const) {
        const request = { ...scope, action: "record.read", recordVisibility };
        if (await may(tx, request as DbAuthRequest)) {
          readable[recordVisibility].push(projectId);
        }
      }
    }
    return read(tx, readable);
  };
  try {
    return (await sql.begin("isolation level read committed", run)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new ReviewError(busy ? "busy" : "storage_failure");
  }
}

function parseQuery<Schema extends z.ZodType>(schema: Schema, input: unknown) {
  try {
    return parseInput(schema, input);
  } catch (error) {
    throw new ReviewError("invalid_input", { cause: error });
  }
}

/** Project and record rights together, for a revision aliased `r`. */
const canRead = (tx: Tx, readable: Readable) => tx`(
  r.project_id = any(${readable.projects}::uuid[]) and
  r.project_id = any(case r.visibility
    when 'public' then ${readable.public}::uuid[]
    else ${readable.private}::uuid[] end))`;
const subjectOf = (tx: Tx) => tx`jsonb_build_object(
  'ref', r.document -> 'ref', 'kind', r.kind,
  'title', r.document #> '{content,title}', 'visibility', r.visibility,
  'isCurrent', exists (select from records k where k.origin_id = r.origin_id
    and k.id = r.record_id and k.current_revision_id = r.id))`;
const hasConflict = (tx: Tx, actorId: Id | null) => tx`coalesce(
  ${actorId}::uuid = q.author_id
  or actor_effective_owner(${actorId}::uuid) = q.author_effective_owner_id
  or ${actorId}::uuid = any(m.recused_actor_ids), false)`;
const isOverdue = (tx: Tx) => tx`coalesce(m.due_at < clock_timestamp(), false)`;

/** `where` sees the review as `q`, its metadata as `m`, its subject as `r`. */
async function loadReviews(
  tx: Tx,
  readable: Readable,
  viewerActorId: Id | null,
  where: postgres.Fragment,
  limit: number | null = null,
): Promise<ReviewDetail[]> {
  type Row = Omit<ReviewDetail, "reports" | "dissents" | "decisions">;
  const reviews = await tx<Row[]>`
    select q.id as "reviewId", q.project_id as "projectId",
      q.task_id as "taskId", q.state, case
        when q.state = 'approved' then 'approved'
        when q.state in ('changes-requested', 'rejected') then 'not-approved'
        else 'unreviewed' end as "reviewStatus",
      q.author_id as "authorId", q.author_kind as "authorKind",
      q.author_effective_owner_id as "authorEffectiveOwnerId",
      q.assigned_reviewer_id as "assignedReviewerId",
      q.reviewer_id as "reviewerId", m.expertise, m.due_at as "dueAt",
      ${isOverdue(tx)} as "isOverdue",
      ${hasConflict(tx, viewerActorId)} as "hasConflict",
      (select count(*)::int from review_dissents d
        where d.review_id = q.id and d.status = 'open') as "openDissentCount",
      q.created_at as "createdAt", ${subjectOf(tx)} as subject,
      coalesce(m.recused_actor_ids, '{}') as "recusedActorIds"
    from reviews q
    join record_revisions r on r.origin_id = q.subject_revision_origin_id
      and r.id = q.subject_revision_id
    left join review_queue_meta m on m.review_id = q.id
    where ${canRead(tx, readable)} and ${where}
    order by q.created_at, q.id
    limit ${limit}`;
  const ids = reviews.map(({ reviewId }) => reviewId);
  type Owned<Row> = Row & { reviewId: Id };
  const reports = await tx<Owned<ReviewReport>[]>`
    select review_id as "reviewId", id as "reportId",
      subject_revision_id as "subjectRevisionId", claim_text as "claimText",
      test_method as "testMethod", inputs_text as "inputsText",
      result_text as "resultText", scope_text as "scopeText",
      uncertainty_text as "uncertaintyText", check_outcome as "checkOutcome",
      addresses_question as "addressesQuestion",
      reviewer_actor_id as "reviewerActorId", created_at as "createdAt"
    from review_reports where review_id = any(${ids}::uuid[])
    order by created_at, id`;
  const dissents = await tx<Owned<ReviewDissent>[]>`
    select review_id as "reviewId", id as "dissentId", actor_id as "actorId",
      effective_owner_id as "effectiveOwnerId", actor_kind as kind,
      subject_revision_id as "subjectRevisionId", status,
      resolved_by_actor_id as "resolvedByActorId",
      resolved_at as "resolvedAt", created_at as "createdAt"
    from review_dissents where review_id = any(${ids}::uuid[])
    order by created_at, id`;
  const decisions = await tx<Owned<ReviewDecision>[]>`
    select d.review_id as "reviewId", d.id as "decisionId", d.action,
      d.actor_id as "actorId", d.actor_role as "actorRole",
      d.dissent_id as "dissentId", o.response_body ->> 'note' as note,
      d.created_at as "createdAt"
    from review_decisions d join operations o
      on o.actor_id = d.write_actor_id and o.id = d.write_operation_id
    where d.review_id = any(${ids}::uuid[])
    order by d.created_at, d.id`;
  const of = <Row>(rows: Owned<Row>[], id: Id) =>
    rows
      .filter(({ reviewId }) => reviewId === id)
      .map(({ reviewId: _, ...row }) => row as Row);
  return reviews.map((review) => ({
    ...review,
    reports: of<ReviewReport>(reports, review.reviewId),
    dissents: of<ReviewDissent>(dissents, review.reviewId),
    decisions: of<ReviewDecision>(decisions, review.reviewId),
  }));
}

const viewerActorId = idSchema.nullable();
const queueSchema = z.strictObject({
  viewerActorId,
  projectId: idSchema.optional(),
  expertise: expertiseSchema.optional(),
  /** Without one, only reviews that still need a decision are listed. */
  state: reviewStateSchema.optional(),
  onlyOverdue: z.boolean().default(false),
  /** Leaves out reviews this person could not decide independently. */
  conflictFreeForActorId: idSchema.optional(),
  limit: z.int().min(1).max(100).default(50),
});
const reviewDetailSchema = z.strictObject({
  viewerActorId,
  reviewId: idSchema,
});
const projectQuerySchema = z.strictObject({
  viewerActorId,
  projectId: idSchema,
});

/** Oldest first, from every project the viewer may read. */
export async function listReviewQueue(
  sql: postgres.Sql,
  input: z.input<typeof queueSchema>,
): Promise<ReviewQueueItem[]> {
  const query = parseQuery(queueSchema, input);
  const { projectId, expertise, state, conflictFreeForActorId } = query;
  return readAs(
    sql,
    query.viewerActorId,
    (tx) =>
      projectId
        ? tx`p.id = ${projectId}`
        : tx`exists (select from reviews q where q.project_id = p.id)`,
    async (tx, readable) => {
      const conflictFree =
        conflictFreeForActorId &&
        tx`and not ${hasConflict(tx, conflictFreeForActorId)}`;
      const where = tx`
        ${state ? tx`q.state = ${state}` : tx`q.state in ('requested', 'in-progress')`}
        ${expertise ? tx`and m.expertise = ${expertise}` : tx``}
        ${query.onlyOverdue ? tx`and ${isOverdue(tx)}` : tx``}
        ${conflictFree || tx``}`;
      const viewer = query.viewerActorId;
      const found = await loadReviews(tx, readable, viewer, where, query.limit);
      return found.map(
        ({
          reports,
          dissents: _d,
          decisions: _e,
          recusedActorIds: _r,
          ...review
        }) => ({
          ...review,
          latestReport: reports.at(-1) ?? null,
        }),
      );
    },
  );
}

/** Null when the review is missing or its subject is not readable. */
export async function getReviewDetail(
  sql: postgres.Sql,
  input: z.input<typeof reviewDetailSchema>,
): Promise<ReviewDetail | null> {
  const { viewerActorId: viewer, reviewId } = parseQuery(
    reviewDetailSchema,
    input,
  );
  return readAs(
    sql,
    viewer,
    (tx) => tx`p.id = (select project_id from reviews where id = ${reviewId})`,
    async (tx, readable) => {
      const where = tx`q.id = ${reviewId}`;
      const [review] = await loadReviews(tx, readable, viewer, where);
      return review ?? null;
    },
  );
}

/** Oldest first. A finished task does not change how any of these read. */
export async function listProjectConclusions(
  sql: postgres.Sql,
  input: z.input<typeof projectQuerySchema>,
): Promise<ProjectConclusion[]> {
  const { viewerActorId: viewer, projectId } = parseQuery(
    projectQuerySchema,
    input,
  );
  return readAs(
    sql,
    viewer,
    (tx) => tx`p.id = ${projectId}`,
    async (tx, readable) => {
      type Row = Omit<
        ProjectConclusion,
        "reviewStatus" | "openDissentCount" | "reviews"
      >;
      const conclusions = await tx<Row[]>`
        select c.id as "conclusionId", c.project_id as "projectId", c.state,
          c.author_id as "authorId",
          c.author_effective_owner_id as "authorEffectiveOwnerId",
          c.accepted_review_id as "acceptedReviewId",
          c.replacement_conclusion_id as "replacementConclusionId",
          c.created_at as "createdAt", c.updated_at as "updatedAt",
          ${subjectOf(tx)} as subject,
          (select r.document -> 'ref' from record_revisions r
            where r.origin_id = c.question_revision_origin_id
              and r.id = c.question_revision_id
              and ${canRead(tx, readable)}) as "questionRef"
        from conclusions c
        join record_revisions r on r.origin_id = c.subject_revision_origin_id
          and r.id = c.subject_revision_id
        where c.project_id = ${projectId} and ${canRead(tx, readable)}
        order by c.created_at, c.id`;
      const found = await loadReviews(
        tx,
        readable,
        viewer,
        tx`exists (select from conclusions c where c.project_id = ${projectId}
          and c.subject_revision_origin_id = q.subject_revision_origin_id
          and c.subject_revision_id = q.subject_revision_id)`,
      );
      return conclusions.map((conclusion) => {
        const { ref } = conclusion.subject;
        const reviews = found.filter(
          ({ subject }) =>
            subject.ref.originId === ref.originId &&
            subject.ref.revisionId === ref.revisionId,
        );
        const accepted = reviews.find(
          ({ reviewId }) => reviewId === conclusion.acceptedReviewId,
        );
        const reviewStatus: ReviewStatus =
          conclusion.state === "accepted" && accepted?.state === "approved"
            ? "approved"
            : conclusion.state === "rejected"
              ? "not-approved"
              : "unreviewed";
        const openDissentCount = reviews.reduce(
          (total, review) => total + review.openDissentCount,
          0,
        );
        return { ...conclusion, reviewStatus, openDissentCount, reviews };
      });
    },
  );
}

/** Current revisions that cite the same source, for a person to judge. */
export async function findDuplicateSourceCandidates(
  sql: postgres.Sql,
  input: z.input<typeof projectQuerySchema>,
): Promise<DuplicateSourceCandidate[]> {
  const { viewerActorId: viewer, projectId } = parseQuery(
    projectQuerySchema,
    input,
  );
  return readAs(
    sql,
    viewer,
    (tx) => tx`p.id = ${projectId}`,
    async (tx, readable) => {
      type Keyed<Row> = Row & { key: string };
      type Reference = DuplicateSourceCandidate["references"][number];
      type Resolution = DuplicateSourceCandidate["resolutions"][number];
      const references = await tx<Keyed<Reference>[]>`
        select distinct on (key, r.recorded_at, r.id) ${sourceKey(tx)} as key,
          r.document -> 'ref' as ref, r.kind,
          r.document #>> '{content,title}' as title,
          c.citation, c.url, c.sha256
        from records k
        join record_revisions r
          on r.origin_id = k.origin_id and r.id = k.current_revision_id
        join revision_citations c
          on c.origin_id = r.origin_id and c.revision_id = r.id
        where k.project_id = ${projectId} and ${canRead(tx, readable)}
        order by key, r.recorded_at, r.id, c.position`;
      const refOf = (origin: string, id: string) => tx`(
        select r.document -> 'ref' from record_revisions r
        where r.origin_id = ${tx(origin)} and r.id = ${tx(id)}
          and ${canRead(tx, readable)})`;
      const resolutions = await tx<Keyed<Resolution>[]>`
        select * from (
          select s.normalized_source_key as key, s.id as "resolutionId",
            ${refOf("s.revision_a_origin_id", "s.revision_a_id")}
              as "revisionARef",
            ${refOf("s.revision_b_origin_id", "s.revision_b_id")}
              as "revisionBRef",
            s.disposition, s.note,
            s.resolved_by_actor_id as "resolvedByActorId",
            s.created_at as "createdAt"
          from source_duplicate_resolutions s
          where s.project_id = ${projectId}
        ) found
        where "revisionARef" is not null and "revisionBRef" is not null
        order by "createdAt", "resolutionId"`;
      const under = <Row>(rows: Keyed<Row>[], wanted: string) =>
        rows
          .filter(({ key }) => key === wanted)
          .map(({ key: _, ...row }) => row as Row);
      return [...new Set(references.map(({ key }) => key))]
        .map((key) => ({
          normalizedSourceKey: key,
          references: under<Reference>(references, key),
          resolutions: under<Resolution>(resolutions, key),
        }))
        .filter(({ references: citing }) => citing.length > 1);
    },
  );
}
