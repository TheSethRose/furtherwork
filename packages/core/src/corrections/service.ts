import { randomUUID } from "node:crypto";
import {
  type Id,
  idSchema,
  provenanceSchema,
  type RecordKind,
  type RevisionRef,
  recordContentSchema,
  recordRevisionSchema,
  relationSchema,
  reuseTermsSchema,
  revisionRefSchema,
  type Visibility,
  visibilitySchema,
} from "@furtherwork/contracts";
import {
  CommandError,
  parseInput,
  runOperation,
  type Tx,
  type Writer,
} from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import {
  authorizeDbAction,
  createDbRevisionAuthorizer,
  type DbAuthRequest,
} from "../access/authorize";
import type { ReviewWriter, StoredConclusionState } from "../review/service";

const errors = {
  invalid_input: [400, "Input is invalid"],
  forbidden: [403, "You do not have permission to do this"],
  not_found: [404, "Target does not exist"],
  superseded_review: [409, "The review is older than a correction or review"],
  invalid_state: [409, "Current state does not allow this"],
  busy: [503, "Concurrent changes collided; try again"],
  storage_failure: [500, "Database rejected the request"],
} as const;
export type CorrectionErrorCode = keyof typeof errors;

/** Never carries row data, SQL, or parameters. */
export class CorrectionError extends Error {
  override readonly name = "CorrectionError";
  readonly status: number;
  constructor(
    readonly code: CorrectionErrorCode,
    options?: ErrorOptions,
  ) {
    super(errors[code][1], options);
    this.status = errors[code][0];
  }
}

// Shared helpers

const may = async (tx: Tx, request: DbAuthRequest) =>
  (await authorizeDbAction(tx, request)).allowed;

export function parseRequest<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  try {
    return parseInput(schema, input);
  } catch (error) {
    throw new CorrectionError("invalid_input", { cause: error });
  }
}

/** One transaction, so the rights it checks hold until it has finished. */
export async function transact<Result>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<Result>,
  isolation: "read committed" | "repeatable read" = "read committed",
): Promise<Result> {
  try {
    return (await sql.begin(`isolation level ${isolation}`, work)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new CorrectionError(busy ? "busy" : "storage_failure");
  }
}

/** Null visibility asks about the project alone. */
export type CanRead = (
  projectId: Id,
  visibility: Visibility | null,
) => Promise<boolean>;

/** Remembers answers for one transaction, whose locks keep them true. */
export function readerFor(tx: Tx, actorId: Id | null): CanRead {
  const known = new Map<string, boolean>();
  return async (projectId, recordVisibility) => {
    const key = `${projectId}/${recordVisibility}`;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const scope = { actorId, projectId };
    const allowed =
      (await may(tx, { ...scope, action: "project.read" })) &&
      (recordVisibility === null ||
        (await may(tx, { ...scope, action: "record.read", recordVisibility })));
    known.set(key, allowed);
    return allowed;
  };
}

type RevisionKey = Pick<RevisionRef, "originId" | "revisionId">;
export const revisionKey = ({ originId, revisionId }: RevisionKey) =>
  `${originId}/${revisionId}`;

/** A subquery of (origin_id, id) pairs, for `in`. */
export const pairsOf = (q: postgres.ISql, refs: readonly RevisionKey[]) => q`(
  select * from unnest(${refs.map(({ originId }) => originId)}::uuid[],
    ${refs.map(({ revisionId }) => revisionId)}::uuid[]))`;

/**
 * Every revision the conclusion `c` has rested on: its subject, then the
 * revisions that repaired it. The latest one is what it says now.
 */
export const basesOf = (q: postgres.ISql) => q`(
  select c.subject_revision_origin_id as origin_id,
    c.subject_revision_id as id, '-infinity'::timestamptz as since
  union all
  select i.resolved_by_revision_origin_id, i.resolved_by_revision_id,
    i.resolved_at
  from correction_impacts i
  where i.affected_conclusion_id = c.id and i.status = 'repaired')`;

/** Locks the project first, as every other write to it does. */
async function lockReadableProject(
  tx: Tx,
  { originId, contributor }: Writer,
  projectId: Id,
): Promise<Id> {
  const { actorId } = contributor.actor;
  const locked = await tx`
    select id from projects where id = ${projectId} and origin_id = ${originId}
    for no key update`;
  const readable =
    locked.length > 0 &&
    (await may(tx, { actorId, projectId, action: "project.read" }));
  if (!readable) throw new CorrectionError("not_found");
  return actorId;
}

interface Command<Data, Scope, Receipt> {
  name: string;
  schema: z.ZodType<Data>;
  /** Locks and checks access. Runs on replays too. */
  open(tx: Tx, writer: Writer, data: NoInfer<Data>): Promise<Scope>;
  write(
    tx: Tx,
    writer: Writer,
    data: NoInfer<Data>,
    scope: Scope,
  ): Promise<Receipt>;
}

/** Results describe the moment of the write, so a replay repeats them. */
async function runCommand<
  Data extends { operationId: Id },
  Scope,
  Receipt extends postgres.JSONValue & object,
>(
  sql: postgres.Sql,
  { actorId, identity, ...input }: ReviewWriter & object,
  { name, schema, open, write }: Command<Data, Scope, Receipt>,
): Promise<Receipt & { replayed: boolean }> {
  try {
    const data = parseInput(schema, input);
    const { result, replayed } = await runOperation(sql, {
      identity: identity ?? { type: "person", actorId },
      operationId: data.operationId,
      request: { command: name, ...data },
      authorize: (tx, writer) => open(tx, writer, data),
      write: (tx, writer, scope) => write(tx, writer, data, scope),
      load: async (_tx, receipt: Receipt) => receipt,
    });
    return { ...result, replayed };
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    const { code } = error;
    if (code === "identity_rejected") throw new CorrectionError("forbidden");
    if (
      code === "invalid_input" ||
      code === "busy" ||
      code === "storage_failure"
    ) {
      throw new CorrectionError(code, { cause: error });
    }
    throw error;
  }
}

// Corrections

/**
 * Every revision, in any project, that rests on `rootRef` through `depends_on`
 * links, directly or not. Other relations never carry a correction, and links
 * name exact revisions, so a newer revision counts only by its own links.
 * Excludes the root. Not filtered by who is asking; callers must do that.
 */
export async function walkReverseDependencies(
  q: postgres.Sql | Tx,
  rootRef: RevisionRef,
): Promise<RevisionRef[]> {
  const visited = new Set([revisionKey(rootRef)]);
  const found: RevisionRef[] = [];
  let frontier: RevisionRef[] = [rootRef];
  while (frontier.length > 0) {
    const rows = await q<RevisionRef[]>`
      select distinct from_origin_id as "originId",
        from_record_id as "recordId", from_revision_id as "revisionId"
      from revision_links
      where relation = 'depends_on'
        and (to_origin_id, to_revision_id) in ${pairsOf(q, frontier)}`;
    frontier = rows.filter((ref) => !visited.has(revisionKey(ref)));
    for (const ref of frontier) visited.add(revisionKey(ref));
    found.push(...frontier);
  }
  return found.sort((a, b) => (revisionKey(a) < revisionKey(b) ? -1 : 1));
}

const recordCorrectionSchema = z.strictObject({
  operationId: idSchema,
  projectId: idSchema,
  targetRef: revisionRefSchema,
  content: recordContentSchema,
  visibility: visibilitySchema,
  reuseTerms: reuseTermsSchema,
  provenance: provenanceSchema,
  /** As with any edit, the target's own links and files are not copied. */
  links: z
    .array(z.strictObject({ relation: relationSchema, to: revisionRefSchema }))
    .max(100)
    .default([]),
  note: z.string().regex(/\S/).max(20_000).optional(),
  taskId: idSchema.optional(),
  reviewId: idSchema.optional(),
});
type CorrectionDraft = z.output<typeof recordCorrectionSchema>;
export type RecordCorrectionInput = ReviewWriter &
  z.input<typeof recordCorrectionSchema>;

interface CorrectionTarget {
  kind: RecordKind;
  isCurrent: boolean;
}

async function openCorrection(
  tx: Tx,
  writer: Writer,
  draft: CorrectionDraft,
): Promise<CorrectionTarget> {
  const { projectId, targetRef, visibility } = draft;
  const actorId = await lockReadableProject(tx, writer, projectId);
  const [target] = await tx<(CorrectionTarget & { visibility: Visibility })[]>`
    select k.kind, k.current_revision_id = r.id as "isCurrent", r.visibility
    from records k join record_revisions r
      on r.origin_id = k.origin_id and r.record_id = k.id
    where k.origin_id = ${targetRef.originId} and k.id = ${targetRef.recordId}
      and r.id = ${targetRef.revisionId} and k.project_id = ${projectId}
    for no key update of k`;
  const readable =
    target &&
    (await may(tx, {
      actorId,
      projectId,
      action: "record.read",
      recordVisibility: target.visibility,
    }));
  if (!readable) throw new CorrectionError("not_found");
  const allows = createDbRevisionAuthorizer();
  const revise = {
    action: "record.revise" as const,
    projectId,
    recordId: targetRef.recordId,
    currentVisibility: target.visibility,
    visibility,
  };
  if (!(await allows(tx, writer.contributor, revise))) {
    throw new CorrectionError("forbidden");
  }
  for (const { relation, to } of draft.links) {
    const [end] = await tx<{ projectId: Id; visibility: Visibility }[]>`
      select project_id as "projectId", visibility from record_revisions
      where origin_id = ${to.originId} and record_id = ${to.recordId}
        and id = ${to.revisionId}`;
    const allowed =
      end &&
      (await allows(tx, writer.contributor, {
        action: "revision.link",
        projectId: end.projectId,
        target: to,
        targetVisibility: end.visibility,
        relation,
        fromProjectId: projectId,
        fromVisibility: visibility,
      }));
    if (!allowed) throw new CorrectionError("not_found");
  }
  for (const [table, id] of [
    ["tasks", draft.taskId],
    ["reviews", draft.reviewId],
  ] as const) {
    if (id === undefined) continue;
    const rows = await tx`
      select id from ${tx(table)} where id = ${id} and project_id = ${projectId}`;
    if (rows.length === 0) throw new CorrectionError("not_found");
  }
  return target;
}

/** Appends the correction to the target's record; the target never changes. */
async function insertCorrectionRevision(
  tx: Tx,
  { originId, contributor }: Writer,
  draft: CorrectionDraft,
  isCurrent: boolean,
): Promise<RevisionRef> {
  const { targetRef, operationId, projectId } = draft;
  const { actorId } = contributor.actor;
  const ref: RevisionRef = { ...targetRef, revisionId: randomUUID() };
  const [clock] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
  const revision = recordRevisionSchema.parse({
    schemaVersion: 1,
    ref,
    projectId,
    operationId,
    parents: [targetRef],
    createdAt: clock?.now.toISOString(),
    contributors: [contributor],
    visibility: draft.visibility,
    reuseTerms: draft.reuseTerms,
    provenance: draft.provenance,
    content: draft.content,
  });
  await tx`
    insert into record_revisions (document, write_actor_id, write_operation_id)
    values (${tx.json(revision as postgres.JSONValue)}, ${actorId},
      ${operationId})`;
  // Correcting an old revision makes a side branch and leaves the head alone.
  if (isCurrent) {
    await tx`
      update records set current_revision_id = ${ref.revisionId}
      where origin_id = ${originId} and id = ${ref.recordId}`;
  }
  const replaces = { relation: "replaces" as const, to: targetRef };
  for (const { relation, to } of [replaces, ...draft.links]) {
    await tx`
      insert into revision_links (
        from_origin_id, from_record_id, from_revision_id, relation,
        to_origin_id, to_record_id, to_revision_id,
        write_actor_id, write_operation_id
      ) values (
        ${ref.originId}, ${ref.recordId}, ${ref.revisionId}, ${relation},
        ${to.originId}, ${to.recordId}, ${to.revisionId},
        ${actorId}, ${operationId}
      ) on conflict do nothing`;
  }
  return ref;
}

/** Flags every live conclusion resting on `revisions`; returns all of them. */
async function flagConclusions(
  tx: Tx,
  correctionId: Id,
  revisions: RevisionRef[],
  write: { actorId: Id; operationId: Id },
) {
  type Row = RevisionKey & { id: Id; projectId: Id; visibility: Visibility };
  const affected = await tx<Row[]>`
    select c.id, c.project_id as "projectId", b.origin_id as "originId",
      b.id as "revisionId", r.visibility
    from conclusions c
    cross join lateral (
      select * from ${basesOf(tx)} s
      where (s.origin_id, s.id) in ${pairsOf(tx, revisions)}
      order by s.since desc limit 1
    ) b
    join record_revisions r on r.origin_id = b.origin_id and r.id = b.id
    where c.state in ('accepted', 'under-review', 'pending-recheck')
    order by c.id
    for update of c`;
  const ids = affected.map(({ id }) => id);
  await tx`
    insert into correction_impacts (correction_id, affected_conclusion_id,
      affected_revision_origin_id, affected_revision_id, status)
    select ${correctionId}, a.conclusion_id, a.origin_id, a.revision_id,
      'pending'
    from unnest(${ids}::uuid[],
      ${affected.map(({ originId }) => originId)}::uuid[],
      ${affected.map(({ revisionId }) => revisionId)}::uuid[]
    ) a (conclusion_id, origin_id, revision_id)`;
  await tx`
    update conclusions set state = 'pending-recheck', updated_at = now(),
      write_actor_id = ${write.actorId},
      write_operation_id = ${write.operationId}
    where id = any(${ids}::uuid[]) and state <> 'pending-recheck'`;
  return affected;
}

/**
 * Stores a correction and, in the same transaction, flags every conclusion that
 * rests on the corrected revision, so no stale one is ever served as accepted.
 * The result names only conclusions the writer may read.
 */
export const recordCorrection = (
  sql: postgres.Sql,
  input: RecordCorrectionInput,
) =>
  runCommand(sql, input, {
    name: "correction.record",
    schema: recordCorrectionSchema,
    open: openCorrection,
    async write(tx, writer, draft, { kind, isCurrent }) {
      const { projectId, operationId, targetRef } = draft;
      const { actorId } = writer.contributor.actor;
      if (draft.content.kind !== kind) {
        throw new CorrectionError("invalid_input");
      }
      // The link trigger serializes link writes, so the walk misses none.
      const correctionRef = await insertCorrectionRevision(
        tx,
        writer,
        draft,
        isCurrent,
      );
      const dependents = await walkReverseDependencies(tx, targetRef);
      // Waits for acceptances in progress, so the flags below see them.
      await tx`
        select id from projects where id in (
          select project_id from record_revisions
          where (origin_id, id) in ${pairsOf(tx, dependents)})
        order by id for no key update`;
      const correctionId = randomUUID();
      // now() is when the transaction began, which can be before a lock wait.
      await tx`
        insert into corrections (
          id, project_id, target_revision_origin_id, target_revision_id,
          correction_revision_origin_id, correction_revision_id, task_id,
          review_id, state, note, write_actor_id, write_operation_id, created_at
        ) values (
          ${correctionId}, ${projectId}, ${targetRef.originId},
          ${targetRef.revisionId}, ${correctionRef.originId},
          ${correctionRef.revisionId}, ${draft.taskId ?? null},
          ${draft.reviewId ?? null}, 'applied', ${draft.note ?? null},
          ${actorId}, ${operationId}, clock_timestamp()
        )`;
      const affected = await flagConclusions(
        tx,
        correctionId,
        [targetRef, ...dependents],
        { actorId, operationId },
      );
      // Each change points at the project's own revision, never at the cause.
      await tx`
        insert into project_changes (project_id, type, revision_origin_id,
          revision_id, write_actor_id, write_operation_id)
        select project_id, 'correction.applied', origin_id, id,
          ${actorId}, ${operationId}
        from record_revisions
        where (origin_id, id) in ${pairsOf(tx, [correctionRef, ...dependents])}
        order by project_id, id`;
      await tx`
        insert into jobs (id, kind, dedupe_key, payload)
        values (${randomUUID()}, 'derived.invalidate', ${correctionId},
          ${tx.json({ correctionId })})`;
      await notifyPeople(
        tx,
        tx`h.write_actor_id = ${actorId}
          and h.write_operation_id = ${operationId}`,
      );
      const canRead = readerFor(tx, actorId);
      const affectedConclusionIds: Id[] = [];
      for (const { id, projectId: home, visibility } of affected) {
        if (await canRead(home, visibility)) affectedConclusionIds.push(id);
      }
      return {
        correctionId,
        correctionRef,
        affectedConclusionIds,
        /** Dependents everywhere, without saying where. */
        affectedRevisionCount: dependents.length,
      };
    },
  });

const resolveImpactSchema = z
  .strictObject({
    operationId: idSchema,
    correctionId: idSchema,
    conclusionId: idSchema,
    resolution: z.enum(["rechecked", "repaired", "withdrawn"]),
    reviewId: idSchema.optional(),
    replacementRevisionRef: revisionRefSchema.optional(),
  })
  .refine(
    ({ resolution, reviewId }) =>
      (resolution === "withdrawn") === (reviewId === undefined),
    { path: ["reviewId"], message: "Required unless withdrawn" },
  )
  .refine(
    ({ resolution, replacementRevisionRef }) =>
      (resolution === "repaired") === (replacementRevisionRef !== undefined),
    { path: ["replacementRevisionRef"], message: "Only for repaired" },
  );
export type ResolveImpactInput = { actorId: Id } & z.input<
  typeof resolveImpactSchema
>;

/** A repair is a later revision of the record the conclusion rests on. */
async function requireRepair(
  tx: Tx,
  projectId: Id,
  from: RevisionKey,
  to: RevisionRef,
): Promise<void> {
  const rows = await tx`
    select from record_revisions
    where origin_id = ${to.originId} and record_id = ${to.recordId}
      and id = ${to.revisionId} and project_id = ${projectId}`;
  if (rows.length === 0) throw new CorrectionError("not_found");
  const [check] = await tx<{ descends: boolean }[]>`
    select revision_descends_from(${to.originId}, ${to.revisionId},
      ${from.originId}, ${from.revisionId}) as descends`;
  if (!check?.descends || revisionKey(from) === revisionKey(to)) {
    throw new CorrectionError("invalid_state");
  }
}

/** Must be approved, undisputed, and newer than every correction involved. */
async function requireFreshReview(
  tx: Tx,
  scope: { projectId: Id; conclusionId: Id; actorId: Id },
  reviewId: Id,
  { originId, revisionId }: RevisionKey,
): Promise<void> {
  type Row = Record<"fresh" | "sound" | "recused", boolean>;
  const [review] = await tx<Row[]>`
    select q.created_at > all (
        select k.created_at from correction_impacts i
        join corrections k on k.id = i.correction_id
        where i.affected_conclusion_id = ${scope.conclusionId}
      ) and not exists (
        select from reviews later
        where later.subject_revision_origin_id = q.subject_revision_origin_id
          and later.subject_revision_id = q.subject_revision_id
          and later.state <> 'withdrawn'
          and (later.created_at, later.id) > (q.created_at, q.id)
      ) as fresh,
      q.state = 'approved' and q.subject_revision_origin_id = ${originId}
        and q.subject_revision_id = ${revisionId} and not exists (
          select from review_dissents d
          where d.subject_revision_origin_id = q.subject_revision_origin_id
            and d.subject_revision_id = q.subject_revision_id
            and d.status = 'open'
      ) as sound,
      exists (select from review_queue_meta m where m.review_id = q.id
        and ${scope.actorId}::uuid = any(m.recused_actor_ids)) as recused
    from reviews q
    where q.id = ${reviewId} and q.project_id = ${scope.projectId}
    for update of q`;
  if (!review) throw new CorrectionError("not_found");
  if (!review.fresh) throw new CorrectionError("superseded_review");
  if (!review.sound) throw new CorrectionError("invalid_state");
  if (review.recused) throw new CorrectionError("forbidden");
}

/**
 * Settles one correction for one conclusion. The conclusion stays pending until
 * every correction is settled; a single withdrawal then withdraws it.
 */
export const resolveCorrectionImpact = (
  sql: postgres.Sql,
  input: ResolveImpactInput,
) =>
  runCommand(sql, input, {
    name: "correction.resolve",
    schema: resolveImpactSchema,
    async open(tx, writer, { conclusionId }) {
      type Row = Record<
        "projectId" | "authorId" | "authorEffectiveOwnerId",
        Id
      >;
      const [found] = await tx<Row[]>`
        select project_id as "projectId", author_id as "authorId",
          author_effective_owner_id as "authorEffectiveOwnerId"
        from conclusions where id = ${conclusionId}`;
      if (!found) throw new CorrectionError("not_found");
      const actorId = await lockReadableProject(tx, writer, found.projectId);
      const accept = {
        actorId,
        action: "conclusion.accept",
        ...found,
      } as const;
      if (!(await may(tx, accept))) throw new CorrectionError("forbidden");
      return { actorId, projectId: found.projectId };
    },
    async write(tx, _writer, data, { actorId, projectId }) {
      const { operationId, correctionId, conclusionId, resolution } = data;
      const { reviewId = null, replacementRevisionRef } = data;
      const [impact] = await tx<(RevisionKey & { open: boolean })[]>`
        select i.status = 'pending' and c.state = 'pending-recheck' as open,
          b.origin_id as "originId", b.id as "revisionId"
        from correction_impacts i
        join conclusions c on c.id = i.affected_conclusion_id
        cross join lateral (
          select * from ${basesOf(tx)} s order by s.since desc limit 1) b
        where i.correction_id = ${correctionId} and c.id = ${conclusionId}
        for update of i, c`;
      if (!impact) throw new CorrectionError("not_found");
      if (!impact.open) throw new CorrectionError("invalid_state");
      const checked: RevisionKey = replacementRevisionRef ?? impact;
      if (reviewId) {
        const scope = { projectId, conclusionId, actorId };
        await requireFreshReview(tx, scope, reviewId, checked);
      }
      if (replacementRevisionRef) {
        await requireRepair(tx, projectId, impact, replacementRevisionRef);
      }
      await tx`
        update correction_impacts set status = ${resolution},
          resolved_by_revision_origin_id = ${reviewId && checked.originId},
          resolved_by_revision_id = ${reviewId && checked.revisionId},
          resolved_at = clock_timestamp()
        where correction_id = ${correctionId}
          and affected_conclusion_id = ${conclusionId}`;
      const [left] = await tx<{ pending: number; withdrawn: number }[]>`
        select count(*) filter (where status = 'pending')::int as pending,
          count(*) filter (where status = 'withdrawn')::int as withdrawn
        from correction_impacts where affected_conclusion_id = ${conclusionId}`;
      const pendingImpactCount = left?.pending ?? 0;
      let state: StoredConclusionState = "pending-recheck";
      if (pendingImpactCount === 0) {
        state = left?.withdrawn ? "withdrawn" : "accepted";
        await tx`
          update conclusions set state = ${state}, updated_at = now(),
            accepted_review_id = coalesce(${reviewId}, accepted_review_id),
            write_actor_id = ${actorId}, write_operation_id = ${operationId}
          where id = ${conclusionId}`;
      }
      await tx`
        insert into project_changes (project_id, type, revision_origin_id,
          revision_id, review_id, write_actor_id, write_operation_id)
        values (${projectId}, 'correction.resolved', ${checked.originId},
          ${checked.revisionId}, ${reviewId}, ${actorId}, ${operationId})`;
      return {
        correctionId,
        conclusionId,
        resolution,
        state,
        pendingImpactCount,
      };
    },
  });

export interface ConclusionImpact {
  correctionId: Id;
  conclusionId: Id;
  status: "pending" | "rechecked" | "repaired" | "withdrawn";
  /** The revision that settled it; null when the viewer may not read it. */
  resolvedByRef: RevisionRef | null;
  createdAt: Date;
  resolvedAt: Date | null;
  /** True when the viewer may not read what was corrected. */
  upstreamRedacted: boolean;
  upstream: {
    projectId: Id;
    targetRef: RevisionRef;
    correctionRef: RevisionRef;
    note: string | null;
  } | null;
}

const listImpactsSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  conclusionId: idSchema,
});

/** Oldest first. Throws not_found when the conclusion is not readable. */
export async function listConclusionImpacts(
  sql: postgres.Sql,
  input: z.input<typeof listImpactsSchema>,
): Promise<ConclusionImpact[]> {
  const { viewerActorId, conclusionId } = parseRequest(
    listImpactsSchema,
    input,
  );
  return transact(sql, async (tx) => {
    const canRead = readerFor(tx, viewerActorId);
    const [home] = await tx<{ projectId: Id; visibility: Visibility }[]>`
      select c.project_id as "projectId", r.visibility
      from conclusions c join record_revisions r
        on r.origin_id = c.subject_revision_origin_id
        and r.id = c.subject_revision_id
      where c.id = ${conclusionId}`;
    if (!home || !(await canRead(home.projectId, home.visibility))) {
      throw new CorrectionError("not_found");
    }
    type Row = Omit<ConclusionImpact, "upstream" | "upstreamRedacted"> &
      NonNullable<ConclusionImpact["upstream"]> &
      Record<"targetVisibility" | "correctionVisibility", Visibility> & {
        resolvedVisibility: Visibility | null;
      };
    const rows = await tx<Row[]>`
      select i.correction_id as "correctionId",
        i.affected_conclusion_id as "conclusionId", i.status,
        s.document -> 'ref' as "resolvedByRef",
        s.visibility as "resolvedVisibility",
        i.created_at as "createdAt", i.resolved_at as "resolvedAt",
        k.project_id as "projectId", k.note,
        t.document -> 'ref' as "targetRef", t.visibility as "targetVisibility",
        n.document -> 'ref' as "correctionRef",
        n.visibility as "correctionVisibility"
      from correction_impacts i
      join corrections k on k.id = i.correction_id
      join record_revisions t on t.origin_id = k.target_revision_origin_id
        and t.id = k.target_revision_id
      join record_revisions n on n.origin_id = k.correction_revision_origin_id
        and n.id = k.correction_revision_id
      left join record_revisions s
        on s.origin_id = i.resolved_by_revision_origin_id
        and s.id = i.resolved_by_revision_id
      where i.affected_conclusion_id = ${conclusionId}
      order by i.created_at, i.correction_id`;
    const impacts: ConclusionImpact[] = [];
    for (const row of rows) {
      const { projectId, targetRef, correctionRef, note } = row;
      const readable =
        (await canRead(projectId, row.targetVisibility)) &&
        (await canRead(projectId, row.correctionVisibility));
      const resolvedReadable =
        row.resolvedVisibility !== null &&
        (await canRead(home.projectId, row.resolvedVisibility));
      impacts.push({
        correctionId: row.correctionId,
        conclusionId,
        status: row.status,
        resolvedByRef: resolvedReadable ? row.resolvedByRef : null,
        createdAt: row.createdAt,
        resolvedAt: row.resolvedAt,
        upstreamRedacted: !readable,
        upstream: readable
          ? { projectId, targetRef, correctionRef, note }
          : null,
      });
    }
    return impacts;
  });
}

// Inbox and subscriptions

export interface ProjectSubscription {
  projectId: Id;
  projectTitle: string;
  muted: boolean;
  updatedAt: Date;
}
/** Names no actor: a change here can come from a project the reader cannot see. */
export interface InboxNotification {
  projectId: Id;
  projectTitle: string;
  changeSeq: number;
  type: string;
  revisionRef: RevisionRef | null;
  title: string | null;
  taskId: Id | null;
  reviewId: Id | null;
  readAt: Date | null;
  createdAt: Date;
}

const subscriptionSchema = z.strictObject({
  actorId: idSchema,
  projectId: idSchema,
  muted: z.boolean(),
});
const fanOutSchema = z.strictObject({
  limit: z.int().min(1).max(1000).default(100),
});
const inboxSchema = z.strictObject({
  actorId: idSchema,
  unreadOnly: z.boolean().default(false),
  limit: z.int().min(1).max(100).default(50),
});
const markReadSchema = z.strictObject({
  actorId: idSchema,
  projectId: idSchema,
  changeSeq: z.int().positive(),
});

/**
 * Members hear about a project unless they mute it. Anyone else who can read a
 * public project hears about it after subscribing.
 */
export async function setProjectSubscription(
  sql: postgres.Sql,
  input: z.input<typeof subscriptionSchema>,
): Promise<{ projectId: Id; muted: boolean }> {
  const { actorId, projectId, muted } = parseRequest(subscriptionSchema, input);
  return transact(sql, async (tx) => {
    if (!(await readerFor(tx, actorId)(projectId, null))) {
      throw new CorrectionError("not_found");
    }
    const people = await tx`
      select id from actors where id = ${actorId} and kind = 'human'`;
    if (people.length === 0) throw new CorrectionError("forbidden");
    await tx`
      insert into project_subscriptions (actor_id, project_id, muted)
      values (${actorId}, ${projectId}, ${muted})
      on conflict (actor_id, project_id) do update
        set muted = excluded.muted, updated_at = now()`;
    return { projectId, muted };
  });
}

/** Leaves out projects the person can no longer read. */
export async function listProjectSubscriptions(
  sql: postgres.Sql,
  actorId: Id,
): Promise<ProjectSubscription[]> {
  const id = parseRequest(idSchema, actorId);
  return transact(sql, async (tx) => {
    const canRead = readerFor(tx, id);
    const rows = await tx<ProjectSubscription[]>`
      select s.project_id as "projectId", p.title as "projectTitle", s.muted,
        s.updated_at as "updatedAt"
      from project_subscriptions s join projects p on p.id = s.project_id
      where s.actor_id = ${id} order by p.title, p.id`;
    const readable: ProjectSubscription[] = [];
    for (const row of rows) {
      if (await canRead(row.projectId, null)) readable.push(row);
    }
    return readable;
  });
}

/** `changes` picks rows of project_changes, aliased `h`. Safe to repeat. */
async function notifyPeople(
  tx: Tx,
  changes: postgres.Fragment,
): Promise<number> {
  const { count } = await tx`
    insert into notifications (recipient_actor_id, project_id, change_seq)
    select a.id, h.project_id, h.seq
    from project_changes h
    join projects p on p.id = h.project_id
    join (
      select project_id, actor_id, true as member from memberships
      union all
      select s.project_id, s.actor_id, false from project_subscriptions s
      where not exists (select from memberships m
        where m.project_id = s.project_id and m.actor_id = s.actor_id)
    ) w on w.project_id = h.project_id
      and (w.member or p.visibility = 'public')
    join actors a on a.id = w.actor_id and a.suspended_at is null
    where ${changes} and a.id <> h.write_actor_id
      and not exists (select from project_subscriptions s
        where s.project_id = h.project_id and s.actor_id = a.id and s.muted)
    on conflict do nothing`;
  return count;
}

/** Delivers due changes to inboxes. Workers may run this side by side. */
export async function fanOutPendingNotifications(
  sql: postgres.Sql,
  input: z.input<typeof fanOutSchema> = {},
): Promise<{ processedCount: number; notificationCount: number }> {
  const { limit } = parseRequest(fanOutSchema, input);
  return transact(sql, async (tx) => {
    const due = await tx<{ projectId: Id; seq: string }[]>`
      select project_id as "projectId", change_seq::text as seq
      from pending_notifications
      where (state = 'pending' and next_attempt_at <= clock_timestamp())
        or (state = 'processing' and claim_expires_at <= clock_timestamp())
      order by next_attempt_at, project_id, change_seq
      limit ${limit}
      for update skip locked`;
    if (due.length === 0) return { processedCount: 0, notificationCount: 0 };
    const keys = tx`(select * from unnest(
      ${due.map(({ projectId }) => projectId)}::uuid[],
      ${due.map(({ seq }) => seq)}::bigint[]))`;
    const notificationCount = await notifyPeople(
      tx,
      tx`(h.project_id, h.seq) in ${keys}`,
    );
    await tx`
      update pending_notifications set state = 'done', claim_token = null,
        claim_expires_at = null, attempt_count = attempt_count + 1
      where (project_id, change_seq) in ${keys}`;
    return { processedCount: due.length, notificationCount };
  });
}

/**
 * Notifications the person may read right now, newest first. Rights are checked
 * live for each project and revision visibility, so revoked access hides old
 * notifications too.
 */
export async function listInboxNotifications(
  sql: postgres.Sql,
  input: z.input<typeof inboxSchema>,
): Promise<InboxNotification[]> {
  const { actorId, unreadOnly, limit } = parseRequest(inboxSchema, input);
  return transact(sql, async (tx) => {
    const canRead = readerFor(tx, actorId);
    const inbox = tx`
      notifications n
      join project_changes h
        on h.project_id = n.project_id and h.seq = n.change_seq
      left join record_revisions r
        on r.origin_id = h.revision_origin_id and r.id = h.revision_id
      where n.recipient_actor_id = ${actorId}
        ${unreadOnly ? tx`and n.read_at is null` : tx``}`;
    type Scope = { projectId: Id; visibility: Visibility | null };
    const scopes = await tx<Scope[]>`
      select distinct n.project_id as "projectId", r.visibility from ${inbox}`;
    const readable: Scope[] = [];
    for (const scope of scopes) {
      if (await canRead(scope.projectId, scope.visibility)) {
        readable.push(scope);
      }
    }
    return tx<InboxNotification[]>`
      select n.project_id as "projectId",
        (select title from projects p where p.id = n.project_id)
          as "projectTitle",
        n.change_seq::float8 as "changeSeq", h.type,
        r.document -> 'ref' as "revisionRef",
        r.document #>> '{content,title}' as title,
        h.task_id as "taskId", h.review_id as "reviewId",
        n.read_at as "readAt", h.created_at as "createdAt"
      from ${inbox}
        and (n.project_id, coalesce(r.visibility, '')) in (
          select * from unnest(
            ${readable.map(({ projectId }) => projectId)}::uuid[],
            ${readable.map(({ visibility }) => visibility ?? "")}::text[]))
      order by h.created_at desc, n.project_id, n.change_seq desc
      limit ${limit}`;
  });
}

export async function markNotificationRead(
  sql: postgres.Sql,
  input: z.input<typeof markReadSchema>,
): Promise<{ readAt: Date }> {
  const { actorId, projectId, changeSeq } = parseRequest(markReadSchema, input);
  return transact(sql, async (tx) => {
    const [found] = await tx<{ visibility: Visibility | null }[]>`
      select r.visibility from project_changes h
      left join record_revisions r
        on r.origin_id = h.revision_origin_id and r.id = h.revision_id
      where h.project_id = ${projectId} and h.seq = ${changeSeq}`;
    const readable =
      found && (await readerFor(tx, actorId)(projectId, found.visibility));
    const [row] = readable
      ? await tx<{ readAt: Date }[]>`
          update notifications set read_at = coalesce(read_at, now())
          where recipient_actor_id = ${actorId} and project_id = ${projectId}
            and change_seq = ${changeSeq}
          returning read_at as "readAt"`
      : [];
    if (!row) throw new CorrectionError("not_found");
    return row;
  });
}

// Verification

export interface DerivedStatusReport {
  totalChecked: number;
  matches: boolean;
  mismatches: {
    conclusionId: Id;
    liveState: StoredConclusionState;
    derivedState: StoredConclusionState;
  }[];
}

/**
 * Recomputes every conclusion's state and compares it with the stored one.
 * The last ledgered transition gives the state before corrections. Corrections
 * are then found again from the links, not from the stored impacts, and each
 * must be settled by a review newer than itself. Changes nothing. For
 * operators: it checks no reader's rights.
 */
export async function rebuildDerivedConclusionStatuses(
  sql: postgres.Sql,
  projectId?: Id,
): Promise<DerivedStatusReport> {
  const only = parseRequest(idSchema.optional(), projectId);
  return transact(
    sql,
    async (tx) => {
      type Row = DerivedStatusReport["mismatches"][number];
      const rows = await tx<Row[]>`
        with recursive scope as (
          select * from conclusions c
          ${only ? tx`where c.project_id = ${only}` : tx``}
        ), rests_on (conclusion_id, origin_id, id) as (
          select c.id, b.origin_id, b.id
          from scope c cross join lateral ${basesOf(tx)} b
          union
          select o.conclusion_id, l.to_origin_id, l.to_revision_id
          from rests_on o join revision_links l
            on l.from_origin_id = o.origin_id and l.from_revision_id = o.id
            and l.relation = 'depends_on'
        ), upstream as (
          select c.id as conclusion_id, k.id as correction_id, k.created_at, (
              select min(h.seq) from project_changes h
              where h.project_id = c.project_id
                and h.write_actor_id = k.write_actor_id
                and h.write_operation_id = k.write_operation_id) as seq
          from rests_on o
          join scope c on c.id = o.conclusion_id
          join corrections k on k.target_revision_origin_id = o.origin_id
            and k.target_revision_id = o.id and k.state = 'applied'
        ), last_move as (
          select distinct on (c.id) c.id as conclusion_id, h.seq,
            p.response_body ->> 'state' as state,
            (p.response_body ->> 'acceptedReviewId')::uuid as review_id
          from scope c
          join project_changes h on h.project_id = c.project_id
            and h.type like 'conclusion.%'
            and h.revision_origin_id = c.subject_revision_origin_id
            and h.revision_id = c.subject_revision_id
          join operations p on p.actor_id = h.write_actor_id
            and p.id = h.write_operation_id
            and p.response_body ->> 'conclusionId' = c.id::text
          order by c.id, h.seq desc
        )
        select c.id as "conclusionId", c.state as "liveState", case
            when m.state is null then 'draft'
            when m.state not in ('accepted', 'under-review')
              or f.newest is null then m.state
            when f.pending then 'pending-recheck'
            when f.withdrawn then 'withdrawn'
            when q.created_at > f.newest then 'accepted'
            else 'pending-recheck'
          end as "derivedState"
        from scope c
        left join last_move m on m.conclusion_id = c.id
        left join reviews q on q.id = c.accepted_review_id
        cross join lateral (
          select max(u.created_at) as newest,
            coalesce(bool_or(i.status = 'pending'), false) as pending,
            coalesce(bool_or(i.status = 'withdrawn'), false) as withdrawn
          from upstream u
          left join correction_impacts i on i.correction_id = u.correction_id
            and i.affected_conclusion_id = c.id
          where u.conclusion_id = c.id and (u.seq > m.seq or (
            m.state = 'accepted' and not exists (select from reviews a
              where a.id = m.review_id and a.created_at > u.created_at)))
        ) f
        order by c.id`;
      const mismatches = rows.filter(
        ({ liveState, derivedState }) => liveState !== derivedState,
      );
      return {
        totalChecked: rows.length,
        matches: mismatches.length === 0,
        mismatches: [...mismatches],
      };
    },
    "repeatable read",
  );
}
