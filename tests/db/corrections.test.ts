import { randomUUID } from "node:crypto";
import type {
  RecordContent,
  RecordKind,
  Relation,
  RevisionRef,
  Visibility,
} from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  buildQuestionSummary,
  fanOutPendingNotifications,
  listConclusionImpacts,
  listInboxNotifications,
  listProjectSubscriptions,
  markNotificationRead,
  type RecordCorrectionInput,
  type ResolveImpactInput,
  rebuildDerivedConclusionStatuses,
  recordCorrection,
  resolveCorrectionImpact,
  setProjectSubscription,
  walkReverseDependencies,
} from "../../packages/core/src/corrections";
import {
  createResearchRecord,
  getRecord,
  getRevision,
  reviseResearchRecord,
} from "../../packages/core/src/records";
import {
  createConclusion,
  decideReview,
  listProjectConclusions,
  requestReview,
  transitionConclusionState,
} from "../../packages/core/src/review";

const schema = `corrections_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 6,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
/** Belongs to both projects, so can link B's work to A's private premise. */
const author = randomUUID();
const keeper = randomUUID();
const reviewer = randomUUID();
const second = randomUUID();
const member = randomUUID();
const stranger = randomUUID();
const agent = randomUUID();
const SECRET = "Confidential roster";
/** Private. */
let a: string;
/** Public. */
let b: string;

type Links = { relation: Relation; to: RevisionRef }[];
const op = () => ({ operationId: randomUUID() });
const on = (...refs: RevisionRef[]): Links =>
  refs.map((to) => ({ relation: "depends_on", to }));
const correctionError = (code: string) => ({ name: "CorrectionError", code });
const shared = {
  reuseTerms: { type: "no_reuse_granted" as const },
  provenance: { sources: [] },
};

async function add(
  projectId: string,
  title: string,
  links: Links = [],
  options: {
    kind?: RecordKind;
    visibility?: Visibility;
    details?: object;
    actorId?: string;
  } = {},
): Promise<RevisionRef> {
  const { kind = "result", visibility = "public", details } = options;
  const { revision } = await createResearchRecord(sql, {
    ...shared,
    ...op(),
    actorId: options.actorId ?? author,
    projectId,
    content: {
      kind,
      title,
      body: `${title} body`,
      ...(details && { details }),
    } as RecordContent,
    visibility,
    links,
  });
  return revision.ref;
}
const addPremise = () =>
  add(a, SECRET, [], { kind: "evidence", visibility: "private" });
async function revise(
  { recordId, revisionId }: RevisionRef,
  title: string,
  links: Links = [],
) {
  const { revision } = await reviseResearchRecord(sql, {
    ...shared,
    ...op(),
    actorId: author,
    projectId: b,
    recordId,
    baseRevisionId: revisionId,
    content: { kind: "result", title, body: "Repaired" },
    visibility: "public",
    links,
  });
  return revision.ref;
}
async function review(
  subjectRef: RevisionRef,
  action: "accept" | "reject" | null = "accept",
) {
  const { reviewId } = await requestReview(sql, {
    actorId: author,
    ...op(),
    projectId: b,
    subjectRef,
  });
  const { revisionId: subjectRevisionId } = subjectRef;
  const decision = { actorId: reviewer, reviewId, subjectRevisionId };
  if (action) {
    await decideReview(sql, { ...decision, ...op(), action: "begin" });
    await decideReview(sql, { ...decision, ...op(), action });
  }
  return reviewId;
}
async function draft(subjectRef: RevisionRef, questionRef?: RevisionRef) {
  const { conclusionId } = await createConclusion(sql, {
    actorId: author,
    ...op(),
    projectId: b,
    subjectRef,
    ...(questionRef && { questionRef }),
  });
  return conclusionId;
}
const submit = (conclusionId: string) =>
  transitionConclusionState(sql, {
    actorId: author,
    ...op(),
    conclusionId,
    action: "submit-for-review",
  });
const accept = (conclusionId: string, reviewId: string) =>
  transitionConclusionState(sql, {
    actorId: reviewer,
    ...op(),
    conclusionId,
    action: "accept",
    reviewId,
  });
/** An accepted conclusion and the review it stands on. */
async function conclude(subjectRef: RevisionRef, questionRef?: RevisionRef) {
  const reviewId = await review(subjectRef);
  const id = await draft(subjectRef, questionRef);
  await submit(id);
  await accept(id, reviewId);
  return { id, reviewId };
}
const correct = (
  targetRef: RevisionRef,
  overrides: Partial<Omit<RecordCorrectionInput, "identity">> = {},
) =>
  recordCorrection(sql, {
    ...shared,
    ...op(),
    actorId: author,
    projectId: a,
    targetRef,
    content: { kind: "evidence", title: `${SECRET} fixed`, body: "Fixed" },
    visibility: "private",
    note: `${SECRET} note`,
    ...overrides,
  } as RecordCorrectionInput);
const correctResult = (targetRef: RevisionRef) =>
  correct(targetRef, {
    projectId: b,
    visibility: "public",
    content: { kind: "result", title: "Corrected result", body: "Fixed" },
  });
const resolve = (
  input: Omit<ResolveImpactInput, "actorId" | "operationId">,
  actorId = reviewer,
) => resolveCorrectionImpact(sql, { actorId, ...op(), ...input });
const states = async (...ids: string[]) => {
  const rows = await sql<{ id: string; state: string }[]>`
    select id, state from conclusions where id = any(${ids}::uuid[])`;
  return ids.map((id) => rows.find((row) => row.id === id)?.state);
};
const summarize = (question: RevisionRef, viewerActorId: string | null) =>
  buildQuestionSummary(sql, {
    viewerActorId,
    questionRecordId: question.recordId,
  });
const inbox = (actorId: string, unreadOnly = false) =>
  listInboxNotifications(sql, { actorId, unreadOnly });
async function deliver() {
  while ((await fanOutPendingNotifications(sql)).processedCount > 0);
}

/** Runs raw SQL inside an operation opened by `actorId`. */
async function inOperation(
  actorId: string,
  work: (tx: postgres.TransactionSql, operationId: string) => Promise<unknown>,
) {
  await sql.begin(async (tx) => {
    const id = randomUUID();
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${actorId}, ${id}, ${"a".repeat(64)})`;
    await work(tx, id);
    await tx`update operations set completed_at = now(), response_status = 201
      where actor_id = ${actorId} and id = ${id}`;
  });
}
async function addProject(visibility: string, members: [string, string][]) {
  const id = randomUUID();
  await inOperation(author, async (tx, operationId) => {
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, ${`${visibility} project`}, ${visibility},
        ${author}, ${operationId})`;
    for (const [actorId, role] of members)
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
  });
  return id;
}
const setState = (conclusionId: string, state: string) =>
  inOperation(
    author,
    (tx, operationId) => tx`
      update conclusions set state = ${state}, write_actor_id = ${author},
        write_operation_id = ${operationId} where id = ${conclusionId}`,
  );

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  for (const id of [author, keeper, reviewer, second, member, stranger])
    await sql`insert into actors (id, kind, display_name)
      values (${id}, 'human', 'Person')`;
  await sql`insert into actors (id, kind, display_name, owner_id)
    values (${agent}, 'agent', 'Agent', ${author})`;
});

beforeEach(async () => {
  a = await addProject("private", [
    [author, "member"],
    [keeper, "owner"],
  ]);
  b = await addProject("public", [
    [author, "owner"],
    [reviewer, "reviewer"],
    [second, "owner"],
    [member, "member"],
  ]);
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("09.01 a correction is a new revision that keeps its target", async () => {
  const premise = await addPremise();
  const before = await getRevision(sql, { viewerActorId: author, ...premise });
  const input = { operationId: randomUUID() };
  const made = await correct(premise, input);
  expect(made).toMatchObject({
    affectedConclusionIds: [],
    affectedRevisionCount: 0,
    replayed: false,
  });
  expect(made.correctionRef.recordId).toBe(premise.recordId);
  expect(await correct(premise, input)).toEqual({ ...made, replayed: true });

  const now = await getRecord(sql, {
    viewerActorId: author,
    recordId: premise.recordId,
  });
  expect(now?.revision).toMatchObject({
    ref: made.correctionRef,
    parents: [premise],
  });
  expect(now?.outgoingLinks).toMatchObject([
    { relation: "replaces", to: premise },
  ]);
  const after = await getRevision(sql, { viewerActorId: author, ...premise });
  expect(after?.revision).toEqual(before?.revision);

  // The target is no longer current, so this makes a side branch.
  const side = await correct(premise);
  const head = await getRecord(sql, {
    viewerActorId: author,
    recordId: premise.recordId,
  });
  expect(head?.revision.ref).toEqual(made.correctionRef);
  expect(side.correctionRef).not.toEqual(made.correctionRef);
  const rows = await sql`select state from corrections
    where id in (${made.correctionId}, ${side.correctionId})`;
  expect(rows).toMatchObject([{ state: "applied" }, { state: "applied" }]);
});

test("09.01 only people who may revise the target can correct it", async () => {
  const premise = await addPremise();
  const open = await add(b, "Open result");
  for (const [target, overrides, code] of [
    [premise, { actorId: reviewer }, "not_found"],
    [premise, { actorId: stranger }, "not_found"],
    [premise, { projectId: b }, "not_found"],
    [open, { projectId: b, actorId: stranger }, "forbidden"],
    [premise, { actorId: agent }, "forbidden"],
    [
      premise,
      { content: { kind: "gap", title: "T", body: "B" } },
      "invalid_input",
    ],
    [premise, { note: " " }, "invalid_input"],
    [premise, { reviewId: randomUUID() }, "not_found"],
    [premise, { taskId: randomUUID() }, "not_found"],
    [
      premise,
      { links: on({ ...open, revisionId: randomUUID() }) },
      "not_found",
    ],
  ] as const)
    await expect(
      correct(target, overrides as Partial<RecordCorrectionInput>),
    ).rejects.toMatchObject(correctionError(code));
  const rows =
    await sql`select from corrections where project_id in (${a}, ${b})`;
  expect(rows).toHaveLength(0);
});

test("09.02 the walk crosses projects once and follows depends_on only", async () => {
  const root = await addPremise();
  const left = await add(b, "Left", on(root));
  const right = await add(b, "Right", on(root));
  const bottom = await add(b, "Bottom", on(left, right));
  const back = await add(a, "Back in A", on(bottom));
  for (const relation of ["inspired_by", "contradicts", "reproduces"] as const)
    await add(b, relation, [{ relation, to: root }]);
  const keys = (refs: RevisionRef[]) =>
    refs.map(({ revisionId }) => revisionId).sort();
  const expected = keys([left, right, bottom, back]);
  const found = await walkReverseDependencies(sql, root);
  expect(keys(found)).toEqual(expected);
  expect(await walkReverseDependencies(sql, root)).toEqual(found);

  // The schema refuses cycles, so force one and undo it.
  const undo = new Error("undo");
  await expect(
    sql.begin(async (tx) => {
      await tx`alter table revision_links disable trigger user`;
      await tx`
        insert into revision_links (from_origin_id, from_record_id,
          from_revision_id, relation, to_origin_id, to_record_id,
          to_revision_id, write_actor_id, write_operation_id)
        select ${root.originId}, ${root.recordId}, ${root.revisionId},
          'depends_on', ${bottom.originId}, ${bottom.recordId},
          ${bottom.revisionId}, write_actor_id, write_operation_id
        from record_revisions where id = ${root.revisionId}`;
      expect(keys(await walkReverseDependencies(tx, root))).toEqual(expected);
      throw undo;
    }),
  ).rejects.toBe(undo);
});

test("09.08 a private correction flags only true dependents and leaks nothing", async () => {
  const premise = await addPremise();
  const question = await add(b, "How long?", [], { kind: "question" });
  const r1 = await add(b, "First", on(premise));
  const r1b = await add(b, "Sibling", on(premise));
  const r2 = await add(b, "Second", on(r1, r1b));
  const r3 = await add(b, "Inspired", [
    { relation: "inspired_by", to: premise },
  ]);
  const c1 = await conclude(r1, question);
  const c2 = await conclude(r2, question);
  const c3 = await conclude(r3, question);
  const untouched = await draft(r1b);

  const made = await correct(premise);
  expect(made.affectedConclusionIds.toSorted()).toEqual(
    [c1.id, c2.id].toSorted(),
  );
  expect(made.affectedRevisionCount).toBe(3);
  expect(await states(c1.id, c2.id, c3.id, untouched)).toEqual([
    "pending-recheck",
    "pending-recheck",
    "accepted",
    "draft",
  ]);

  const hidden = [
    SECRET,
    a,
    premise.recordId,
    premise.revisionId,
    made.correctionRef.revisionId,
  ];
  await deliver();
  for (const viewerActorId of [null, stranger, member, reviewer]) {
    const seen: unknown[] = [];
    for (const { id } of [c1, c2]) {
      const impacts = await listConclusionImpacts(sql, {
        viewerActorId,
        conclusionId: id,
      });
      expect(impacts).toMatchObject([
        { status: "pending", upstreamRedacted: true, upstream: null },
      ]);
      seen.push(impacts);
    }
    const summary = await summarize(question, viewerActorId);
    const answer = (ref: RevisionRef) =>
      summary?.competingAnswers.find(
        (each) => each.ref.revisionId === ref.revisionId,
      );
    expect(answer(r1)).toMatchObject({
      state: "pending-recheck",
      pendingRecheck: true,
      unreviewed: true,
    });
    expect(answer(r2)?.pendingRecheck).toBe(true);
    expect(answer(r3)).toMatchObject({ state: "accepted", unreviewed: false });
    expect(summary?.strongestSupport.map(({ ref }) => ref)).toEqual([r3]);
    expect(summary?.pendingCorrectionCount).toBe(2);
    seen.push(
      summary,
      await listProjectConclusions(sql, { viewerActorId, projectId: b }),
      viewerActorId && (await inbox(viewerActorId)),
    );
    for (const secret of hidden)
      expect(JSON.stringify(seen)).not.toContain(secret);
  }
  // Someone who may read both projects sees the cause.
  expect(
    await listConclusionImpacts(sql, {
      viewerActorId: author,
      conclusionId: c1.id,
    }),
  ).toMatchObject([
    {
      upstreamRedacted: false,
      upstream: {
        projectId: a,
        targetRef: premise,
        correctionRef: made.correctionRef,
        note: `${SECRET} note`,
      },
    },
  ]);
  expect(await rebuildDerivedConclusionStatuses(sql, b)).toEqual({
    totalChecked: 4,
    matches: true,
    mismatches: [],
  });
});

test("09.08 the corrector is not told about conclusions they cannot read", async () => {
  const root = await add(b, "Public root");
  const secretResult = await add(a, SECRET, on(root), {
    visibility: "private",
  });
  const { conclusionId } = await createConclusion(sql, {
    actorId: author,
    ...op(),
    projectId: a,
    subjectRef: secretResult,
  });
  await transitionConclusionState(sql, {
    actorId: author,
    ...op(),
    conclusionId,
    action: "submit-for-review",
  });
  const made = await correct(root, {
    actorId: member,
    projectId: b,
    content: { kind: "result", title: "Better root", body: "Fixed" },
    visibility: "public",
  });
  expect(made).toMatchObject({
    affectedConclusionIds: [],
    affectedRevisionCount: 1,
  });
  expect(await states(conclusionId)).toEqual(["pending-recheck"]);
  await expect(
    listConclusionImpacts(sql, { viewerActorId: member, conclusionId }),
  ).rejects.toMatchObject(correctionError("not_found"));
});

test("09.03 only a review newer than the correction settles a recheck", async () => {
  const premise = await addPremise();
  const r1 = await add(b, "First", on(premise));
  const c1 = await conclude(r1);
  const { correctionId } = await correct(premise);
  const target = { correctionId, conclusionId: c1.id };
  const recheck = (reviewId: string, actorId: typeof reviewer = reviewer) =>
    resolve({ ...target, resolution: "rechecked", reviewId }, actorId);

  await expect(accept(c1.id, c1.reviewId)).rejects.toMatchObject({
    code: "invalid_state",
  });
  await expect(recheck(c1.reviewId)).rejects.toMatchObject(
    correctionError("superseded_review"),
  );
  const unfinished = await review(r1, null);
  await expect(recheck(unfinished)).rejects.toMatchObject(
    correctionError("invalid_state"),
  );
  const fresh = await review(r1);
  const unrelated = await review(await add(b, "Other"));
  for (const [reviewId, actorId, code] of [
    [unfinished, reviewer, "superseded_review"],
    [unrelated, reviewer, "invalid_state"],
    [randomUUID(), reviewer, "not_found"],
    [fresh, author, "forbidden"],
    [fresh, member, "forbidden"],
    [fresh, stranger, "forbidden"],
    [fresh, agent, "forbidden"],
  ] as const)
    await expect(recheck(reviewId, actorId)).rejects.toMatchObject(
      correctionError(code),
    );
  for (const bad of [
    { resolution: "rechecked" as const },
    { resolution: "repaired" as const, reviewId: fresh },
    { resolution: "withdrawn" as const, reviewId: fresh },
  ])
    await expect(resolve({ ...target, ...bad })).rejects.toMatchObject(
      correctionError("invalid_input"),
    );
  expect(await states(c1.id)).toEqual(["pending-recheck"]);

  const operationId = randomUUID();
  const input = {
    ...target,
    actorId: reviewer,
    operationId,
    resolution: "rechecked" as const,
    reviewId: fresh,
  };
  const done = await resolveCorrectionImpact(sql, input);
  expect(done).toMatchObject({ state: "accepted", pendingImpactCount: 0 });
  expect(await resolveCorrectionImpact(sql, input)).toEqual({
    ...done,
    replayed: true,
  });
  await expect(recheck(fresh)).rejects.toMatchObject(
    correctionError("invalid_state"),
  );
  const [conclusion] = await listProjectConclusions(sql, {
    viewerActorId: null,
    projectId: b,
  });
  expect(conclusion).toMatchObject({
    state: "accepted",
    reviewStatus: "approved",
    acceptedReviewId: fresh,
  });
  expect((await rebuildDerivedConclusionStatuses(sql, b)).matches).toBe(true);
});

test("09.03 a conclusion waits for every correction", async () => {
  const premises = [await addPremise(), await addPremise()];
  const r1 = await add(b, "First", on(...premises));
  const { id: conclusionId } = await conclude(r1);
  const [p1, p2] = premises as [RevisionRef, RevisionRef];
  const { correctionId: first } = await correct(p1);
  const between = await review(r1);
  const { correctionId: next } = await correct(p2);
  const recheck = (correctionId: string, reviewId: string) =>
    resolve({ correctionId, conclusionId, resolution: "rechecked", reviewId });
  // Newer than the first correction, but not than the second.
  await expect(recheck(first, between)).rejects.toMatchObject(
    correctionError("superseded_review"),
  );
  const fresh = await review(r1);
  expect(await recheck(first, fresh)).toMatchObject({
    state: "pending-recheck",
    pendingImpactCount: 1,
  });
  expect((await rebuildDerivedConclusionStatuses(sql, b)).matches).toBe(true);
  expect(
    await resolve({
      correctionId: next,
      conclusionId,
      resolution: "withdrawn",
    }),
  ).toMatchObject({ state: "withdrawn" });
  expect((await rebuildDerivedConclusionStatuses(sql, b)).matches).toBe(true);
});

test("09.03 a repaired conclusion rests on its repair from then on", async () => {
  const premise = await addPremise();
  const r1 = await add(b, "First", on(premise));
  const question = await add(b, "Why?", [], { kind: "question" });
  const { id: conclusionId } = await conclude(r1, question);
  const { correctionId, correctionRef } = await correct(premise);
  const r2 = await revise(r1, "First, repaired", on(correctionRef));
  const reviewId = await review(r2);
  const repair = (replacementRevisionRef: RevisionRef, id = reviewId) =>
    resolve({
      correctionId,
      conclusionId,
      resolution: "repaired",
      reviewId: id,
      replacementRevisionRef,
    });
  const other = await add(b, "Other");
  await expect(repair(other, await review(other))).rejects.toMatchObject(
    correctionError("invalid_state"),
  );
  expect(await repair(r2)).toMatchObject({ state: "accepted" });
  expect((await summarize(question, null))?.competingAnswers).toMatchObject([
    { ref: r2, state: "accepted", unreviewed: false },
  ]);
  expect((await rebuildDerivedConclusionStatuses(sql, b)).matches).toBe(true);

  // Only the repair depends on this revision; the first subject never did.
  const again = await correct(correctionRef);
  expect(again.affectedConclusionIds).toEqual([conclusionId]);
  expect(await states(conclusionId)).toEqual(["pending-recheck"]);
  expect((await rebuildDerivedConclusionStatuses(sql, b)).matches).toBe(true);
});

test("09.03 an acceptance racing a correction never survives it", async () => {
  const premise = await addPremise();
  const r1 = await add(b, "First", on(premise));
  const reviewId = await review(r1);
  const id = await draft(r1);
  await submit(id);
  const [made] = await Promise.all([
    correct(premise),
    accept(id, reviewId).catch((error: { code: string }) =>
      expect(["invalid_state", "busy"]).toContain(error.code),
    ),
  ]);
  expect(made.affectedConclusionIds).toEqual([id]);
  expect(await states(id)).toEqual(["pending-recheck"]);
});

test("09.04 a correction queues one job and tells each project", async () => {
  const premise = await addPremise();
  const r1 = await add(b, "First", on(premise));
  await deliver();
  await setProjectSubscription(sql, {
    actorId: member,
    projectId: b,
    muted: true,
  });
  const { correctionId } = await correct(premise);
  const jobs = await sql`select kind, payload, state from jobs
    where dedupe_key = ${correctionId}`;
  expect(jobs).toEqual([
    { kind: "derived.invalidate", payload: { correctionId }, state: "pending" },
  ]);
  const pending = await sql`
    select h.project_id, h.type from pending_notifications n
    join project_changes h on h.project_id = n.project_id and h.seq = n.change_seq
    where n.state = 'pending' and h.project_id in (${a}, ${b})
    order by h.project_id = ${b}`;
  expect(pending).toEqual([
    { project_id: a, type: "correction.applied" },
    { project_id: b, type: "correction.applied" },
  ]);
  const top = async (actorId: string) => (await inbox(actorId))[0];
  expect(await top(reviewer)).toMatchObject({
    projectId: b,
    type: "correction.applied",
    revisionRef: r1,
    title: "First",
  });
  expect(await top(keeper)).toMatchObject({ projectId: a });
  expect((await top(member))?.type).not.toBe("correction.applied");
  const count = (await inbox(reviewer)).length;
  await deliver();
  expect(await inbox(reviewer)).toHaveLength(count);
});

test("09.05 the summary cites each side of a question", async () => {
  const question = await add(b, "Which is faster?", [], { kind: "question" });
  const asks = on(question);
  const proof = await add(b, "Benchmark", [], { kind: "evidence" });
  const hiddenProof = await add(b, SECRET, [], {
    kind: "evidence",
    visibility: "private",
  });
  const best = await add(b, "Sorting wins", on(question, proof, hiddenProof));
  const plain = await add(b, "Hashing wins", asks);
  const rival = await add(b, "Neither wins", [
    ...asks,
    { relation: "contradicts", to: best },
  ]);
  const waiting = await add(b, "Under review", asks);
  const refused = await add(b, "Refused", asks);
  const hidden = await add(b, `${SECRET} answer`, asks, {
    visibility: "private",
  });
  const tried = await add(b, "Naive try", asks, {
    kind: "attempt",
    details: { outcome: "failed" },
  });
  await add(b, "Good try", asks, {
    kind: "attempt",
    details: { outcome: "succeeded" },
  });
  const gap = await add(b, "Large inputs", asks, { kind: "gap" });
  await add(b, `${SECRET} gap`, asks, { kind: "gap", visibility: "private" });
  const critique = await add(
    b,
    "Cache was warm",
    [{ relation: "contradicts", to: best }],
    { kind: "review" },
  );
  const plainConclusion = await conclude(plain, question);
  const bestConclusion = await conclude(best, question);
  await conclude(hidden, question);
  await submit(await draft(waiting, question));
  const refusedReview = await review(refused, "reject");
  const refusedId = await draft(refused, question);
  await submit(refusedId);
  await transitionConclusionState(sql, {
    actorId: reviewer,
    ...op(),
    conclusionId: refusedId,
    action: "reject",
    reviewId: refusedReview,
  });
  const dissentId = randomUUID();
  await decideReview(sql, {
    actorId: second,
    ...op(),
    reviewId: bestConclusion.reviewId,
    subjectRevisionId: best.revisionId,
    action: "dissent",
    dissentId,
  });

  const summary = await summarize(question, null);
  if (!summary) throw new Error("Question is not visible");
  expect(summary.question).toMatchObject({
    ref: question,
    body: "Which is faster? body",
    isCurrent: true,
  });
  expect(summary.question.citation).toContain(question.revisionId);
  const answers = summary.competingAnswers.map(
    ({ title, state, unreviewed, pendingRecheck }) => [
      title,
      state,
      unreviewed,
      pendingRecheck,
    ],
  );
  expect(answers).toEqual([
    ["Hashing wins", "accepted", false, false],
    ["Sorting wins", "accepted", false, false],
    ["Under review", "under-review", true, false],
    ["Refused", "rejected", false, false],
    ["Neither wins", null, true, false],
  ]);
  expect(summary.competingAnswers.at(-1)?.contradicts).toEqual([best]);
  expect(summary.strongestSupport).toMatchObject([
    { ref: best, conclusionId: bestConclusion.id },
    { ref: plain, conclusionId: plainConclusion.id },
    { ref: proof, conclusionId: null, supports: [best] },
  ]);
  expect(summary.unresolvedObjections).toMatchObject([
    { type: "dissent", dissentId, against: best },
    { type: "contradiction", ref: rival, against: best },
    { type: "contradiction", ref: critique, against: best },
  ]);
  expect(summary.failedAttempts).toMatchObject([{ ref: tried }]);
  expect(summary.openGaps).toMatchObject([{ ref: gap }]);
  expect(summary.pendingCorrectionCount).toBe(0);
  expect(JSON.stringify(summary)).not.toContain(SECRET);

  const inside = await summarize(question, member);
  expect(inside?.competingAnswers).toHaveLength(6);
  expect(inside?.openGaps).toHaveLength(2);

  await correctResult(best);
  const later = await summarize(question, null);
  expect(later?.strongestSupport.map(({ ref }) => ref)).toEqual([plain]);
  expect(later?.pendingCorrectionCount).toBe(1);
});

test("09.05 an unreadable question has no summary", async () => {
  const question = await add(a, SECRET, [], {
    kind: "question",
    visibility: "private",
  });
  expect(await summarize(question, reviewer)).toBeNull();
  expect(await summarize(question, null)).toBeNull();
  expect(await summarize(question, author)).not.toBeNull();
  expect(await summarize(await add(b, "Not a question"), null)).toBeNull();
  await expect(
    buildQuestionSummary(sql, { viewerActorId: null, questionRecordId: "x" }),
  ).rejects.toMatchObject(correctionError("invalid_input"));
});

test("09.06 mutes stop delivery and revoked access hides the past", async () => {
  await deliver();
  await setProjectSubscription(sql, {
    actorId: member,
    projectId: b,
    muted: true,
  });
  await setProjectSubscription(sql, {
    actorId: stranger,
    projectId: b,
    muted: false,
  });
  const open = await add(b, "Public news");
  const closed = await add(b, "Private news", [], { visibility: "private" });
  await deliver();
  const titles = async (actorId: string) =>
    (await inbox(actorId)).map(({ title }) => title);
  expect(await titles(member)).not.toContain("Public news");
  expect(await titles(reviewer)).toEqual(
    expect.arrayContaining(["Public news", "Private news"]),
  );
  expect(await titles(author)).not.toContain("Public news");
  expect(await titles(stranger)).toEqual(["Public news"]);

  const find = async (ref: RevisionRef) => {
    const found = (await inbox(reviewer)).find(
      ({ revisionRef }) => revisionRef?.revisionId === ref.revisionId,
    );
    if (!found) throw new Error("Notification is missing");
    return { actorId: reviewer, projectId: b, changeSeq: found.changeSeq };
  };
  const openItem = await find(open);
  const closedItem = await find(closed);
  const { readAt } = await markNotificationRead(sql, openItem);
  expect(await markNotificationRead(sql, openItem)).toEqual({ readAt });
  const unread = (await inbox(reviewer, true)).filter(
    ({ projectId }) => projectId === b,
  );
  expect(unread.map(({ changeSeq }) => changeSeq)).not.toContain(
    openItem.changeSeq,
  );

  await sql`delete from memberships
    where project_id = ${b} and actor_id = ${reviewer}`;
  const left = await titles(reviewer);
  expect(left).toContain("Public news");
  expect(left).not.toContain("Private news");
  await expect(markNotificationRead(sql, closedItem)).rejects.toMatchObject(
    correctionError("not_found"),
  );
  await sql`update projects set visibility = 'private' where id = ${b}`;
  expect(await titles(reviewer)).not.toContain("Public news");
  expect(await titles(stranger)).toEqual([]);
  expect(await listProjectSubscriptions(sql, stranger)).toEqual([]);
  expect(await listProjectSubscriptions(sql, member)).toContainEqual(
    expect.objectContaining({
      projectId: b,
      projectTitle: "public project",
      muted: true,
    }),
  );
  for (const actorId of [stranger, agent])
    await expect(
      setProjectSubscription(sql, { actorId, projectId: b, muted: false }),
    ).rejects.toMatchObject(correctionError("not_found"));
});

test("09.07 the rebuild finds tampered and stale conclusions", async () => {
  const premise = await addPremise();
  const r1 = await add(b, "First", on(premise));
  const { id } = await conclude(r1);
  const { id: steady } = await conclude(await add(b, "Steady"));
  const late = await add(b, "Late", on(premise));
  const oldReview = await review(late);
  const lateId = await draft(late);
  await correct(premise);
  const check = () => rebuildDerivedConclusionStatuses(sql, b);
  expect(await check()).toEqual({
    totalChecked: 3,
    matches: true,
    mismatches: [],
  });

  await setState(id, "accepted");
  await setState(steady, "rejected");
  const report = await check();
  expect(report.matches).toBe(false);
  expect(report.mismatches).toHaveLength(2);
  expect(report.mismatches).toEqual(
    expect.arrayContaining([
      {
        conclusionId: id,
        liveState: "accepted",
        derivedState: "pending-recheck",
      },
      {
        conclusionId: steady,
        liveState: "rejected",
        derivedState: "accepted",
      },
    ]),
  );
  await setState(id, "pending-recheck");
  await setState(steady, "accepted");
  expect((await check()).matches).toBe(true);

  // A draft cannot be accepted on a review that predates an upstream correction;
  // if tampered into accepted, the rebuild still flags it as pending-recheck.
  await submit(lateId);
  await expect(accept(lateId, oldReview)).rejects.toMatchObject({
    name: "ReviewError",
    code: "stale_revision",
  });
  await inOperation(
    reviewer,
    (tx, operationId) =>
      tx`
      update conclusions
      set state = 'accepted', accepted_review_id = ${oldReview},
        write_actor_id = ${reviewer}, write_operation_id = ${operationId}
      where id = ${lateId}`,
  );
  expect((await check()).mismatches).toEqual([
    {
      conclusionId: lateId,
      liveState: "accepted",
      derivedState: "under-review",
    },
  ]);
  const everything = await rebuildDerivedConclusionStatuses(sql);
  expect(everything.totalChecked).toBeGreaterThan(3);
});
