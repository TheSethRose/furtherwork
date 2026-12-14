import { randomUUID } from "node:crypto";
import type {
  RecordContent,
  RevisionRef,
  Source,
  Visibility,
} from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  createResearchRecord,
  reviseResearchRecord,
} from "../../packages/core/src/records";
import {
  assignReviewer,
  createConclusion,
  type DecideReviewInput,
  decideReview,
  findDuplicateSourceCandidates,
  getReviewDetail,
  listProjectConclusions,
  listReviewQueue,
  type RequestReviewInput,
  type ReviewReportInput,
  recordReviewReport,
  recuseFromReview,
  requestReview,
  resolveSourceDuplicate,
  type TransitionConclusionInput,
  transitionConclusionState,
} from "../../packages/core/src/review";
import { createTask } from "../../packages/core/src/work";

const schema = `review_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 6,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const author = randomUUID();
const owner = randomUUID();
const reviewer = randomUUID();
const second = randomUUID();
const member = randomUUID();
const projectAdmin = randomUUID();
const instanceAdmin = randomUUID();
const stranger = randomUUID();
const writerAgent = randomUUID();
const reviewAgent = randomUUID();
const asAgent = (actorId: string) => ({
  identity: { type: "agent" as const, actorId, model: "test-model" },
});
let open: string;
let other: string;
/** Written by the author's first agent. */
let subject: RevisionRef;

type Loose<Input> = Partial<Omit<Input, "actorId" | "identity">>;
const op = () => ({ operationId: randomUUID() });
const reviewError = (code: string) => ({ name: "ReviewError", code });
const result = (title = "Drift is thermal"): RecordContent => ({
  kind: "result",
  title,
  body: "Body",
});

async function addRecord(
  writer: { actorId: string } | ReturnType<typeof asAgent>,
  options: {
    content?: RecordContent;
    sources?: Source[];
    visibility?: Visibility;
    projectId?: string;
  } = {},
): Promise<RevisionRef> {
  const { revision } = await createResearchRecord(sql, {
    ...writer,
    ...op(),
    projectId: options.projectId ?? open,
    content: options.content ?? result(),
    visibility: options.visibility ?? "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: { sources: options.sources ?? [] },
    links: [],
  });
  return revision.ref;
}
const request = async (overrides: Loose<RequestReviewInput> = {}) =>
  (
    await requestReview(sql, {
      actorId: author,
      ...op(),
      projectId: open,
      subjectRef: subject,
      ...overrides,
    })
  ).reviewId;
const assign = (actorId: string, reviewId: string, reviewerActorId: string) =>
  assignReviewer(sql, { actorId, ...op(), reviewId, reviewerActorId });
const recuse = (actorId: string, reviewId: string) =>
  recuseFromReview(sql, { actorId, ...op(), reviewId });
const decide = (
  actorId: string,
  reviewId: string,
  action: DecideReviewInput["action"],
  overrides: Loose<DecideReviewInput> = {},
) =>
  decideReview(sql, {
    actorId,
    ...op(),
    reviewId,
    subjectRevisionId: subject.revisionId,
    action,
    ...overrides,
  });
const report = (
  actorId: string,
  reviewId: string,
  overrides: Loose<ReviewReportInput> = {},
) =>
  recordReviewReport(sql, {
    actorId,
    ...op(),
    reviewId,
    subjectRevisionId: subject.revisionId,
    claimText: "Drift follows temperature",
    testMethod: "Repeat the regression",
    inputsText: "Sensor log v2",
    resultText: "Slope of 0.3",
    scopeText: "5 C to 30 C",
    uncertaintyText: "Plus or minus 0.1",
    checkOutcome: "passed",
    addressesQuestion: "yes",
    ...overrides,
  });
const queue = async (
  filters: Loose<Parameters<typeof listReviewQueue>[1]> = {},
  viewerActorId: string | null = owner,
) =>
  (
    await listReviewQueue(sql, { projectId: open, ...filters, viewerActorId })
  ).map(({ reviewId }) => reviewId);
async function detail(reviewId: string, viewerActorId: string | null = owner) {
  const found = await getReviewDetail(sql, { viewerActorId, reviewId });
  if (!found) throw new Error("Review is not visible");
  return found;
}
const conclude = async (subjectRef = subject) =>
  (
    await createConclusion(sql, {
      actorId: author,
      ...op(),
      projectId: open,
      subjectRef,
    })
  ).conclusionId;
const move = (
  actorId: string,
  conclusionId: string,
  action: TransitionConclusionInput["action"],
  overrides: Loose<TransitionConclusionInput> = {},
) =>
  transitionConclusionState(sql, {
    actorId,
    ...op(),
    conclusionId,
    action,
    ...overrides,
  });
async function conclusion(conclusionId: string) {
  const all = await listProjectConclusions(sql, {
    viewerActorId: owner,
    projectId: open,
  });
  const found = all.find((item) => item.conclusionId === conclusionId);
  if (!found) throw new Error("Conclusion is not visible");
  return found;
}
async function changeTypes() {
  const rows = await sql<{ type: string }[]>`
    select type from project_changes where project_id = ${open} order by seq`;
  return rows.map(({ type }) => type);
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
      where id = ${id}`;
  });
}
async function addProject(visibility: string, members: [string, string][]) {
  const id = randomUUID();
  await inOperation(owner, async (tx, operationId) => {
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, 'Project', ${visibility}, ${owner},
        ${operationId})`;
    for (const [actorId, role] of members)
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
  });
  return id;
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  for (const id of [
    author,
    owner,
    reviewer,
    second,
    member,
    projectAdmin,
    instanceAdmin,
    stranger,
  ])
    await sql`insert into actors (id, kind, display_name)
      values (${id}, 'human', 'Person')`;
  for (const id of [writerAgent, reviewAgent])
    await sql`insert into actors (id, kind, display_name, owner_id)
      values (${id}, 'agent', 'Agent', ${author})`;
  await sql`insert into local_accounts
    (actor_id, username, password_hash, is_admin)
    values (${instanceAdmin}, 'root', 'unused', true)`;
});

beforeEach(async () => {
  open = await addProject("public", [
    // The strongest role, so only authorship can be what stops them.
    [author, "owner"],
    [owner, "owner"],
    [reviewer, "reviewer"],
    [second, "reviewer"],
    [member, "member"],
    [projectAdmin, "admin"],
  ]);
  other = await addProject("private", [
    [author, "owner"],
    [reviewer, "reviewer"],
  ]);
  const actions = [
    "project.read",
    "record.read",
    "record.create",
    // Even a grant that names it must not let an agent decide.
    "review.decide",
  ];
  for (const agentId of [writerAgent, reviewAgent])
    await sql`insert into agent_grants
      (id, project_id, agent_id, owner_id, actions, expires_at)
      values (${randomUUID()}, ${open}, ${agentId}, ${author}, ${actions},
        now() + interval '1 day')`;
  subject = await addRecord(asAgent(writerAgent));
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("08.01 the queue is ordered by age and filters", async () => {
  const past = "2020-01-01T00:00:00Z";
  const future = "2999-01-01T00:00:00Z";
  const first = await request({ expertise: "statistics", dueAt: past });
  const next = await request({ expertise: "optics", dueAt: future });
  const last = await request({ assignedReviewerId: reviewer });
  const hiddenSubject = await addRecord(
    { actorId: author },
    { projectId: other, visibility: "private" },
  );
  const hidden = await request({ projectId: other, subjectRef: hiddenSubject });

  expect(await queue()).toEqual([first, next, last]);
  expect(await queue({ limit: 2 })).toEqual([first, next]);
  expect(await queue({ expertise: "optics" })).toEqual([next]);
  expect(await queue({ onlyOverdue: true })).toEqual([first]);
  expect(await queue({ projectId: other }, reviewer)).toEqual([hidden]);
  expect(await queue({ projectId: other })).toEqual([]);
  const everywhere = await listReviewQueue(sql, { viewerActorId: reviewer });
  expect(everywhere.map(({ reviewId }) => reviewId)).toEqual(
    expect.arrayContaining([first, next, last, hidden]),
  );
  expect(await queue({}, null)).toEqual([first, next, last]);

  await recuse(second, next);
  expect(await queue({ conflictFreeForActorId: second })).toEqual([
    first,
    last,
  ]);
  expect(await queue({ conflictFreeForActorId: author })).toEqual([]);

  await decide(reviewer, last, "begin");
  expect(await queue({ state: "in-progress" })).toEqual([last]);
  await decide(reviewer, last, "reject");
  expect(await queue()).toEqual([first, next]);
  expect(await queue({ state: "rejected" })).toEqual([last]);

  const [item] = await listReviewQueue(sql, {
    viewerActorId: author,
    projectId: open,
  });
  expect(item).toMatchObject({
    reviewId: first,
    isOverdue: true,
    hasConflict: true,
    openDissentCount: 0,
    latestReport: null,
    reviewStatus: "unreviewed",
    subject: { ref: subject, title: "Drift is thermal", isCurrent: true },
  });
  expect((await detail(next)).isOverdue).toBe(false);
  expect((await detail(first)).hasConflict).toBe(false);
});

test("08.01 private subjects stay hidden in a public project", async () => {
  const subjectRef = await addRecord(
    { actorId: author },
    { visibility: "private" },
  );
  const reviewId = await request({ subjectRef });
  await conclude(subjectRef);
  const scope = { viewerActorId: stranger, projectId: open };
  expect(await queue({}, stranger)).toEqual([]);
  expect(
    await getReviewDetail(sql, { viewerActorId: stranger, reviewId }),
  ).toBeNull();
  expect(await listProjectConclusions(sql, scope)).toEqual([]);
  expect(await queue({}, member)).toEqual([reviewId]);
});

test("08.01 a request credits the agent's owner and checks access", async () => {
  const operationId = randomUUID();
  const input = {
    ...asAgent(writerAgent),
    operationId,
    projectId: open,
    subjectRef: subject,
  };
  const made = await requestReview(sql, input);
  expect(made).toMatchObject({
    authorId: writerAgent,
    authorKind: "agent",
    authorEffectiveOwnerId: author,
    replayed: false,
  });
  expect(await requestReview(sql, input)).toEqual({ ...made, replayed: true });
  expect(await queue()).toEqual([made.reviewId]);
  expect(await changeTypes()).toContain("review.requested");

  const asked = (actorId: string, overrides = {}) =>
    requestReview(sql, {
      actorId,
      ...op(),
      projectId: open,
      subjectRef: subject,
      ...overrides,
    });
  for (const actorId of [stranger, projectAdmin, instanceAdmin])
    await expect(asked(actorId)).rejects.toMatchObject(
      reviewError("forbidden"),
    );
  await expect(asked(owner, { projectId: other })).rejects.toMatchObject(
    reviewError("not_found"),
  );
  await expect(
    asked(author, { subjectRef: { ...subject, revisionId: randomUUID() } }),
  ).rejects.toMatchObject(reviewError("not_found"));
  await expect(asked(author, { taskId: randomUUID() })).rejects.toMatchObject(
    reviewError("not_found"),
  );
  await expect(asked(author, { dueAt: "soon" })).rejects.toMatchObject(
    reviewError("invalid_input"),
  );
  for (const [assignedReviewerId, code] of [
    [author, "same_effective_owner"],
    [writerAgent, "agent_principal"],
    [reviewAgent, "agent_principal"],
    [member, "forbidden"],
    [projectAdmin, "forbidden"],
    [randomUUID(), "not_found"],
  ] as const)
    await expect(request({ assignedReviewerId })).rejects.toMatchObject(
      reviewError(code),
    );
  const own = await addRecord({ actorId: author });
  await expect(
    request({ subjectRef: own, assignedReviewerId: author }),
  ).rejects.toMatchObject(reviewError("self_review"));
});

test("08.01 assignment, recusal, and reassignment", async () => {
  const reviewId = await request();
  await expect(assign(reviewer, reviewId, second)).rejects.toMatchObject(
    reviewError("forbidden"),
  );
  for (const [target, code] of [
    [author, "same_effective_owner"],
    [reviewAgent, "agent_principal"],
    [member, "forbidden"],
  ] as const)
    await expect(assign(owner, reviewId, target)).rejects.toMatchObject(
      reviewError(code),
    );

  await assign(reviewer, reviewId, reviewer);
  await expect(assign(second, reviewId, second)).rejects.toMatchObject(
    reviewError("assigned_reviewer_mismatch"),
  );
  await expect(decide(second, reviewId, "accept")).rejects.toMatchObject(
    reviewError("assigned_reviewer_mismatch"),
  );
  await decide(reviewer, reviewId, "begin");
  expect(await recuse(reviewer, reviewId)).toMatchObject({
    state: "requested",
    assignedReviewerId: null,
    recusedActorIds: [reviewer],
  });
  for (const actorId of [owner, reviewer])
    await expect(assign(actorId, reviewId, reviewer)).rejects.toMatchObject(
      reviewError("conflict_recused"),
    );
  await expect(decide(reviewer, reviewId, "accept")).rejects.toMatchObject(
    reviewError("conflict_recused"),
  );
  await expect(report(reviewer, reviewId)).rejects.toMatchObject(
    reviewError("conflict_recused"),
  );

  await assign(owner, reviewId, second);
  await decide(second, reviewId, "begin");
  // Reassigning restarts the work under the new reviewer.
  expect(await assign(owner, reviewId, owner)).toMatchObject({
    state: "requested",
    assignedReviewerId: owner,
  });
  await decide(owner, reviewId, "accept");
  expect(await detail(reviewId)).toMatchObject({
    state: "approved",
    reviewerId: owner,
    recusedActorIds: [reviewer],
  });
  await expect(recuse(owner, reviewId)).rejects.toMatchObject(
    reviewError("invalid_state"),
  );
  await expect(assign(owner, reviewId, second)).rejects.toMatchObject(
    reviewError("invalid_state"),
  );
});

test("08.02 shared sources are shown to people and never merged", async () => {
  const retrieval = (url: string, sha256: string | null = null) => ({
    url,
    retrievedAt: "2026-01-01T00:00:00Z",
    sha256,
  });
  const sha = "b".repeat(64);
  const cite = (title: string, sources: Source[], visibility?: Visibility) =>
    addRecord(
      { actorId: author },
      { content: result(title), sources, ...(visibility && { visibility }) },
    );
  const a = await cite("A", [
    { citation: "Paper", retrieval: retrieval("https://Example.org/Paper/") },
    { citation: "Copy one", retrieval: retrieval("https://a.org/x", sha) },
    { citation: "Smith  2020" },
    { citation: "Only here" },
    { citation: "Only here" },
  ]);
  const b = await cite("B", [
    { citation: "Same", retrieval: retrieval("https://example.org/paper") },
    { citation: "Copy two", retrieval: retrieval("https://b.org/y", sha) },
    { citation: " smith 2020 " },
  ]);
  await cite("Secret", [{ citation: "Only here" }], "private");

  const find = (viewerActorId: string | null) =>
    findDuplicateSourceCandidates(sql, { viewerActorId, projectId: open });
  const url = "https://example.org/paper";
  const before = await find(stranger);
  expect(before.map((found) => found.normalizedSourceKey).sort()).toEqual(
    [sha, url, "smith 2020"].sort(),
  );
  for (const { references, resolutions } of before) {
    expect(references.map(({ ref }) => ref)).toEqual([a, b]);
    expect(resolutions).toEqual([]);
  }
  expect(await find(member)).toHaveLength(4);

  const resolve = (actorId: string, normalizedSourceKey = url) =>
    resolveSourceDuplicate(sql, {
      actorId,
      ...op(),
      projectId: open,
      normalizedSourceKey,
      revisionARef: a,
      revisionBRef: b,
      disposition: "confirmed_duplicate",
      note: "Same paper",
    });
  for (const [actorId, code] of [
    [author, "self_review"],
    [reviewAgent, "agent_principal"],
    [member, "forbidden"],
    [projectAdmin, "forbidden"],
  ] as const)
    await expect(resolve(actorId)).rejects.toMatchObject(reviewError(code));
  await expect(resolve(reviewer, "only here")).rejects.toMatchObject(
    reviewError("invalid_input"),
  );
  await resolve(reviewer);

  const after = await find(stranger);
  const resolved = after.find((found) => found.normalizedSourceKey === url);
  expect(resolved?.references.map(({ ref }) => ref)).toEqual([a, b]);
  expect(resolved?.resolutions).toMatchObject([
    {
      revisionARef: a,
      revisionBRef: b,
      disposition: "confirmed_duplicate",
      note: "Same paper",
      resolvedByActorId: reviewer,
    },
  ]);
});

test("08.03 a passed check that misses the question is kept apart", async () => {
  const reviewId = await request();
  await report(reviewer, reviewId, { addressesQuestion: "no" });
  await report(second, reviewId, {
    checkOutcome: "failed",
    resultText: "No slope",
  });
  const { reports, state } = await detail(reviewId);
  expect(state).toBe("requested");
  expect(reports).toMatchObject([
    {
      subjectRevisionId: subject.revisionId,
      claimText: "Drift follows temperature",
      testMethod: "Repeat the regression",
      inputsText: "Sensor log v2",
      resultText: "Slope of 0.3",
      scopeText: "5 C to 30 C",
      uncertaintyText: "Plus or minus 0.1",
      checkOutcome: "passed",
      addressesQuestion: "no",
      reviewerActorId: reviewer,
    },
    { checkOutcome: "failed", reviewerActorId: second },
  ]);
  const [item] = await listReviewQueue(sql, {
    viewerActorId: owner,
    projectId: open,
  });
  expect(item?.latestReport).toMatchObject({ resultText: "No slope" });

  await expect(
    report(reviewer, reviewId, { subjectRevisionId: randomUUID() }),
  ).rejects.toMatchObject(reviewError("stale_revision"));
  await expect(
    report(reviewer, reviewId, { scopeText: " " }),
  ).rejects.toMatchObject(reviewError("invalid_input"));
  for (const [actorId, code] of [
    [author, "same_effective_owner"],
    [reviewAgent, "agent_principal"],
    [member, "forbidden"],
    [projectAdmin, "forbidden"],
    [instanceAdmin, "forbidden"],
  ] as const)
    await expect(report(actorId, reviewId)).rejects.toMatchObject(
      reviewError(code),
    );
});

test("08.05 and 08.08 only a separate person can decide", async () => {
  const reviewId = await request();
  for (const action of ["begin", "accept", "reject"] as const) {
    for (const [actorId, code] of [
      [author, "same_effective_owner"],
      [writerAgent, "agent_principal"],
      [reviewAgent, "agent_principal"],
      [projectAdmin, "forbidden"],
      [instanceAdmin, "forbidden"],
      [member, "forbidden"],
      [stranger, "forbidden"],
    ] as const)
      await expect(decide(actorId, reviewId, action)).rejects.toMatchObject(
        reviewError(code),
      );
    // A properly authenticated agent with a live grant fares no better.
    await expect(
      decideReview(sql, {
        ...asAgent(reviewAgent),
        ...op(),
        reviewId,
        subjectRevisionId: subject.revisionId,
        action,
      }),
    ).rejects.toMatchObject(reviewError("agent_principal"));
  }
  expect(await detail(reviewId)).toMatchObject({
    state: "requested",
    decisions: [],
  });

  // A role lost after assignment no longer counts.
  await assign(owner, reviewId, reviewer);
  await sql`update memberships set role = 'member'
    where project_id = ${open} and actor_id = ${reviewer}`;
  await expect(decide(reviewer, reviewId, "accept")).rejects.toMatchObject(
    reviewError("forbidden"),
  );
  await sql`update memberships set role = 'reviewer'
    where project_id = ${open} and actor_id = ${reviewer}`;

  const input = {
    actorId: reviewer,
    ...op(),
    reviewId,
    subjectRevisionId: subject.revisionId,
    action: "accept" as const,
    note: "Repeated it",
  };
  const accepted = await decideReview(sql, input);
  expect(accepted).toMatchObject({ state: "approved", reviewerId: reviewer });
  expect(await decideReview(sql, input)).toEqual({
    ...accepted,
    replayed: true,
  });
  expect(await detail(reviewId)).toMatchObject({
    reviewStatus: "approved",
    decisions: [{ action: "accept", actorId: reviewer, note: "Repeated it" }],
  });
  expect(await changeTypes()).toContain("review.decided");
});

test("08.08 a stale decision is rejected", async () => {
  const reviewId = await request();
  const { revision } = await reviseResearchRecord(sql, {
    actorId: author,
    ...op(),
    projectId: open,
    recordId: subject.recordId,
    baseRevisionId: subject.revisionId,
    content: result("Drift is mostly thermal"),
    visibility: "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: { sources: [] },
    links: [],
  });
  const subjectRevisionId = revision.ref.revisionId;
  for (const action of ["begin", "accept", "dissent"] as const)
    await expect(
      decide(reviewer, reviewId, action, { subjectRevisionId }),
    ).rejects.toMatchObject(reviewError("stale_revision"));
  expect((await detail(reviewId)).subject.isCurrent).toBe(false);

  // The old revision can still be judged, but no longer concluded from.
  const conclusionId = await conclude();
  await move(author, conclusionId, "submit-for-review");
  await decide(reviewer, reviewId, "accept");
  await expect(
    move(reviewer, conclusionId, "accept", { reviewId }),
  ).rejects.toMatchObject(reviewError("stale_revision"));
});

test("08.04 and 08.08 dissent blocks acceptance and stays on record", async () => {
  const reviewId = await request();
  await expect(decide(author, reviewId, "dissent")).rejects.toMatchObject(
    reviewError("same_effective_owner"),
  );
  const dissentId = randomUUID();
  await decide(second, reviewId, "dissent", {
    dissentId,
    note: "Humidity was not controlled",
  });
  await expect(decide(reviewer, reviewId, "accept")).rejects.toMatchObject(
    reviewError("dissent_open"),
  );
  const resolve = (actorId: string) =>
    decide(actorId, reviewId, "resolve-dissent", {
      dissentToResolveId: dissentId,
      note: "Humidity log attached",
    });
  for (const [actorId, code] of [
    [second, "self_review"],
    [author, "same_effective_owner"],
    [member, "forbidden"],
  ] as const)
    await expect(resolve(actorId)).rejects.toMatchObject(reviewError(code));
  await expect(
    decide(reviewer, reviewId, "resolve-dissent"),
  ).rejects.toMatchObject(reviewError("invalid_input"));
  await resolve(reviewer);
  await expect(resolve(reviewer)).rejects.toMatchObject(
    reviewError("invalid_state"),
  );
  await decide(reviewer, reviewId, "accept");

  const history = await detail(reviewId);
  expect(history).toMatchObject({
    state: "approved",
    openDissentCount: 0,
    dissents: [
      {
        dissentId,
        actorId: second,
        status: "resolved",
        resolvedByActorId: reviewer,
      },
    ],
    decisions: [
      { action: "dissent", note: "Humidity was not controlled" },
      { action: "resolve-dissent", note: "Humidity log attached" },
      { action: "accept", note: null },
    ],
  });

  // A dissent can still arrive after approval, and then blocks a conclusion.
  await decide(member, reviewId, "dissent");
  expect(await detail(reviewId)).toMatchObject({
    state: "approved",
    openDissentCount: 1,
  });
  const conclusionId = await conclude();
  await move(author, conclusionId, "submit-for-review");
  await expect(
    move(reviewer, conclusionId, "accept", { reviewId }),
  ).rejects.toMatchObject(reviewError("dissent_open"));

  // Nor can a fresh review be used to leave it behind.
  const fresh = await request();
  await decide(reviewer, fresh, "accept");
  await expect(
    move(reviewer, conclusionId, "accept", { reviewId: fresh }),
  ).rejects.toMatchObject(reviewError("dissent_open"));
});

test("08.06 withdrawal ends a review", async () => {
  const reviewId = await request({ assignedReviewerId: reviewer });
  await expect(decide(second, reviewId, "withdraw")).rejects.toMatchObject(
    reviewError("forbidden"),
  );
  await decide(author, reviewId, "withdraw");
  expect(await detail(reviewId)).toMatchObject({
    state: "withdrawn",
    reviewStatus: "unreviewed",
  });
  for (const action of ["accept", "reopen"] as const)
    await expect(decide(reviewer, reviewId, action)).rejects.toMatchObject(
      reviewError("invalid_state"),
    );
  await expect(report(reviewer, reviewId)).rejects.toMatchObject(
    reviewError("invalid_state"),
  );
  const byReviewer = await request({ assignedReviewerId: reviewer });
  await decide(reviewer, byReviewer, "withdraw");
  expect((await detail(byReviewer)).state).toBe("withdrawn");
});

test("08.06 and 08.08 changes, appeal, reopen, accept, then conclude", async () => {
  const { taskId } = await createTask(sql, {
    actorId: author,
    ...op(),
    projectId: open,
    title: "Measure the drift",
    baseRevisionRef: subject,
  });
  const conclusionId = await conclude();
  expect(await conclusion(conclusionId)).toMatchObject({
    state: "draft",
    reviewStatus: "unreviewed",
    authorId: writerAgent,
    authorEffectiveOwnerId: author,
  });
  await move(author, conclusionId, "submit-for-review");
  const reviewId = await request({ taskId });

  // Finishing the task accepts nothing.
  await inOperation(
    author,
    (tx, operationId) => tx`update tasks set state = 'completed',
      write_actor_id = ${author}, write_operation_id = ${operationId}
      where id = ${taskId}`,
  );
  expect(await conclusion(conclusionId)).toMatchObject({
    state: "under-review",
    reviewStatus: "unreviewed",
    acceptedReviewId: null,
    reviews: [{ reviewId, taskId, reviewStatus: "unreviewed" }],
  });
  const accept = (actorId: string, id?: string) =>
    move(actorId, conclusionId, "accept", id ? { reviewId: id } : {});
  for (const id of [undefined, reviewId, randomUUID()])
    await expect(accept(reviewer, id)).rejects.toMatchObject(
      reviewError("missing_approved_review"),
    );

  await decide(reviewer, reviewId, "begin");
  await decide(reviewer, reviewId, "request-changes");
  await expect(decide(second, reviewId, "appeal")).rejects.toMatchObject(
    reviewError("forbidden"),
  );
  await decide(author, reviewId, "appeal", { note: "The log was attached" });
  expect(await detail(reviewId)).toMatchObject({
    state: "requested",
    reviewerId: null,
  });
  await decide(reviewer, reviewId, "reject");
  await decide(second, reviewId, "reopen");
  expect(await detail(reviewId)).toMatchObject({
    state: "in-progress",
    reviewerId: second,
  });
  await expect(accept(second, reviewId)).rejects.toMatchObject(
    reviewError("missing_approved_review"),
  );
  await decide(second, reviewId, "accept");

  // An approved review of another revision proves nothing here.
  const unrelated = await addRecord(asAgent(writerAgent));
  const elsewhere = await request({ subjectRef: unrelated });
  await decide(second, elsewhere, "accept", {
    subjectRevisionId: unrelated.revisionId,
  });
  await expect(accept(second, elsewhere)).rejects.toMatchObject(
    reviewError("missing_approved_review"),
  );
  for (const [actorId, code] of [
    [author, "same_effective_owner"],
    [reviewAgent, "agent_principal"],
    [projectAdmin, "forbidden"],
    [member, "forbidden"],
    [reviewer, "assigned_reviewer_mismatch"],
  ] as const)
    await expect(accept(actorId, reviewId)).rejects.toMatchObject(
      reviewError(code),
    );
  expect(await accept(second, reviewId)).toMatchObject({
    state: "accepted",
    acceptedReviewId: reviewId,
  });
  expect(await conclusion(conclusionId)).toMatchObject({
    state: "accepted",
    reviewStatus: "approved",
    reviews: [
      {
        reviewId,
        decisions: [
          { action: "begin" },
          { action: "request-changes" },
          { action: "appeal", note: "The log was attached" },
          { action: "reject" },
          { action: "reopen" },
          { action: "accept" },
        ],
      },
    ],
  });

  // Reopening the review takes the approved label away again.
  await decide(second, reviewId, "reopen");
  expect((await conclusion(conclusionId)).reviewStatus).toBe("unreviewed");

  const replacement = await conclude();
  await expect(
    move(author, conclusionId, "supersede", {
      replacementConclusionId: randomUUID(),
    }),
  ).rejects.toMatchObject(reviewError("not_found"));
  await move(author, conclusionId, "supersede", {
    replacementConclusionId: replacement,
  });
  expect(await conclusion(conclusionId)).toMatchObject({
    state: "superseded",
    replacementConclusionId: replacement,
  });
});

test("08.07 a later review replaces an earlier approval", async () => {
  const conclusionId = await conclude();
  await move(author, conclusionId, "submit-for-review");
  const early = await request();
  await decide(reviewer, early, "accept");
  const later = await request();
  await expect(
    move(reviewer, conclusionId, "accept", { reviewId: early }),
  ).rejects.toMatchObject(reviewError("missing_approved_review"));
  await decide(author, later, "withdraw");
  await move(reviewer, conclusionId, "accept", { reviewId: early });
  expect((await conclusion(conclusionId)).state).toBe("accepted");

  const rejected = await conclude();
  await move(author, rejected, "submit-for-review");
  await expect(move(author, rejected, "reject")).rejects.toMatchObject(
    reviewError("same_effective_owner"),
  );
  await move(reviewer, rejected, "reject");
  expect((await conclusion(rejected)).reviewStatus).toBe("not-approved");
  const withdrawn = await conclude();
  await move(author, withdrawn, "withdraw");
  expect((await conclusion(withdrawn)).state).toBe("withdrawn");
});
