import { randomUUID } from "node:crypto";
import type {
  RecordContent,
  RevisionRef,
  Visibility,
} from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  createResearchRecord,
  getRecord,
  getRevision,
  reviseResearchRecord,
} from "../../packages/core/src/records";
import {
  type CheckpointTaskWorkInput,
  type CreateProposalInput,
  type CreateTaskInput,
  checkpointTaskWork,
  claimTaskWork,
  createGapFromRevision,
  createProposalFromRevision,
  createTask,
  expireTaskClaim,
  getProposalContext,
  getTaskDetail,
  listWorkQueue,
  releaseTaskClaim,
  renewTaskClaim,
  StaleReservationError,
  type SubmitTaskWorkInput,
  submitTaskWork,
  type TaskClaim,
} from "../../packages/core/src/work";

const schema = `work_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 6,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const guest = randomUUID();
const stranger = randomUUID();
const agent = randomUUID();
const helper = {
  identity: { type: "agent" as const, actorId: agent, model: "test-model" },
};
let open: string;
let hidden: string;
let base: RevisionRef;

const workError = (code: string) => ({ name: "WorkError", code });
const commandError = (code: string) => ({ name: "CommandError", code });
const denied = commandError("access_denied");
const question: RecordContent = {
  kind: "question",
  title: "Why does it drift?",
  body: "Body",
  details: { answerCriteria: ["A measured cause"] },
};
const terms = (visibility: Visibility = "public") => ({
  operationId: randomUUID(),
  visibility,
  reuseTerms: { type: "no_reuse_granted" as const },
  provenance: { sources: [] },
});
const note = {
  inputs: "Sensor log",
  method: "Regression",
  output: "Slope of 0.3",
  uncertainty: "Plus or minus 0.1",
  failedConditions: "Breaks below 5 C",
  nextOpenQuestion: "Is it the clock?",
};

async function addRecord(
  content: RecordContent,
  links: {
    relation: "depends_on" | "contradicts" | "reproduces";
    to: RevisionRef;
  }[] = [],
  visibility: Visibility = "public",
  projectId = open,
): Promise<RevisionRef> {
  const input = { ...terms(visibility), projectId, content, links };
  const { revision } = await createResearchRecord(sql, {
    actorId: alice,
    ...input,
  });
  return revision.ref;
}
const attempt = (title: string): RecordContent => ({
  kind: "attempt",
  title,
  body: "Body",
  details: { outcome: "failed" },
});
const propose = (
  overrides: Partial<Omit<CreateProposalInput, "actorId" | "identity">> = {},
) =>
  createProposalFromRevision(sql, {
    actorId: bob,
    ...terms(),
    projectId: open,
    targetRef: base,
    proposalKind: "general",
    title: "Proposal",
    body: "Body",
    test: "Run it twice",
    costEstimate: "Two hours",
    ...overrides,
  });
const addTask = async (
  overrides: Partial<Omit<CreateTaskInput, "actorId" | "identity">> = {},
  actorId = alice,
) =>
  (
    await createTask(sql, {
      actorId,
      operationId: randomUUID(),
      projectId: open,
      title: "Measure the drift",
      baseRevisionRef: base,
      ...overrides,
    })
  ).taskId;
const claim = (
  actorId: string,
  taskId: string,
  rest: { leaseSeconds?: number; resumeIfExpired?: boolean } = {},
) =>
  claimTaskWork(sql, { actorId, operationId: randomUUID(), taskId, ...rest });
const held = ({ reservation }: TaskClaim) => ({
  operationId: randomUUID(),
  taskId: reservation.taskId,
  reservationId: reservation.reservationId,
  expectedGeneration: reservation.generation,
});
const save = (
  actorId: string,
  from: TaskClaim,
  overrides: Partial<
    Omit<CheckpointTaskWorkInput, "actorId" | "identity">
  > = {},
) =>
  checkpointTaskWork(sql, {
    actorId,
    ...terms(),
    ...held(from),
    content: question,
    note,
    ...overrides,
  });
const submission = (
  from: TaskClaim,
  overrides: Partial<Omit<SubmitTaskWorkInput, "actorId" | "identity">> = {},
) => ({
  ...terms(),
  ...held(from),
  content: question,
  basedOnRevisionId:
    from.reservation.checkpointRevisionId ?? from.reservation.baseRevisionId,
  ...overrides,
});
async function staleFrom(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof StaleReservationError)) {
    throw new Error(`Expected a stale reservation, got ${String(error)}`);
  }
  return error;
}
/** Waits on the database clock, which is the one that decides. */
async function waitForExpiry({ reservation }: TaskClaim) {
  await sql`select pg_sleep(greatest(0, extract(epoch from
    ${reservation.expiresAt}::timestamptz - clock_timestamp())) + 0.01)`;
}
const detail = async (taskId: string, viewerActorId: string | null = alice) => {
  const task = await getTaskDetail(sql, { viewerActorId, taskId });
  if (!task) throw new Error("Task is not visible");
  return task;
};
const queue = async (
  filters: Omit<Parameters<typeof listWorkQueue>[1], "viewerActorId"> = {},
  viewerActorId: string | null = alice,
) =>
  (
    await listWorkQueue(sql, { viewerActorId, projectId: open, ...filters })
  ).map(({ taskId }) => taskId);
async function count(table: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from ${sql(table)}`;
  return row?.n ?? 0;
}

async function addProject(visibility: string, members: [string, string][]) {
  const id = randomUUID();
  await sql.begin(async (tx) => {
    const op = randomUUID();
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${op}, ${"a".repeat(64)})`;
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, 'Project', ${visibility}, ${alice}, ${op})`;
    for (const [actorId, role] of members)
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
    await tx`update operations set completed_at = now(), response_status = 201
      where id = ${op}`;
  });
  return id;
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${guest}, 'human', 'Guest', null),
    (${stranger}, 'human', 'Stranger', null),
    (${agent}, 'agent', 'Helper', ${alice})`;
});

beforeEach(async () => {
  open = await addProject("public", [
    [alice, "owner"],
    [bob, "member"],
    [guest, "guest"],
  ]);
  hidden = await addProject("private", [[alice, "owner"]]);
  base = await addRecord(question);
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("gaps and proposals link to their target and create no task", async () => {
  const before = await count("tasks");
  const gap = await createGapFromRevision(sql, {
    actorId: bob,
    ...terms(),
    projectId: open,
    targetRef: base,
    title: "No cold data",
    body: "Body",
    resolvedWhen: ["A run below 5 C"],
  });
  expect(gap.revision.content).toMatchObject({
    kind: "gap",
    details: { resolvedWhen: ["A run below 5 C"] },
  });
  expect(gap.links).toMatchObject([{ relation: "depends_on", to: base }]);

  const relations = {
    challenge_question: "contradicts",
    branch_approach: "inspired_by",
    request_tool: "depends_on",
    independent_repeat: "reproduces",
    general: "depends_on",
  } as const;
  const issue = gap.revision.ref;
  for (const [kind, relation] of Object.entries(relations)) {
    const { revision, links } = await propose({
      proposalKind: kind as keyof typeof relations,
      openIssueRef: issue,
    });
    expect(revision.content).toMatchObject({
      kind: "proposal",
      details: { test: "Run it twice", costEstimate: "Two hours" },
    });
    expect(links).toHaveLength(2);
    expect(links).toContainEqual({ from: revision.ref, relation, to: base });
    expect(links).toContainEqual({
      from: revision.ref,
      relation: "depends_on",
      to: issue,
    });
  }
  // The same revision as target and open issue is one link.
  expect((await propose({ openIssueRef: base })).links).toHaveLength(1);
  expect(await count("tasks")).toBe(before);

  const secret = await addRecord(question, [], "private", hidden);
  await expect(propose({ targetRef: secret })).rejects.toMatchObject(denied);
});

test("proposal context shows related work and hides what is private", async () => {
  const blocked = await addRecord({ ...question, title: "Blocked question" }, [
    { relation: "depends_on", to: base },
  ]);
  const tried = await addRecord(attempt("Tried"), [
    { relation: "depends_on", to: base },
  ]);
  const secret = await addRecord(
    attempt("Secret"),
    [{ relation: "depends_on", to: base }],
    "private",
  );
  const { revision } = await propose();
  const to = revision.ref;
  const rival = await propose({
    title: "Rival",
    targetRef: to,
    proposalKind: "challenge_question",
  });
  const hiddenRival = await addRecord(
    { kind: "result", title: "Hidden rival", body: "Body" },
    [{ relation: "contradicts", to }],
    "private",
    hidden,
  );
  const context = async (viewerActorId: string | null) => {
    const found = await getProposalContext(sql, {
      viewerActorId,
      recordId: to.recordId,
    });
    const ids = (list: { ref: RevisionRef }[] = []) =>
      list.map(({ ref }) => ref.recordId).sort();
    return {
      attempts: ids(found?.relatedAttempts),
      questions: ids(found?.unblocksQuestions),
      conflicts: ids(found?.conflictingApproaches),
    };
  };
  const questions = [base.recordId, blocked.recordId].sort();
  const rivalId = rival.revision.ref.recordId;
  expect(await context(null)).toEqual({
    attempts: [tried.recordId],
    questions,
    conflicts: [rivalId],
  });
  expect(await context(bob)).toEqual({
    attempts: [tried.recordId, secret.recordId].sort(),
    questions,
    conflicts: [rivalId],
  });
  expect((await context(alice)).conflicts).toEqual(
    [rivalId, hiddenRival.recordId].sort(),
  );
  const unseen = await propose({ visibility: "private" });
  expect(
    await getProposalContext(sql, {
      viewerActorId: stranger,
      recordId: unseen.revision.ref.recordId,
    }),
  ).toBeNull();
});

test("only a contributor can turn a proposal into a task, once", async () => {
  const { revision } = await propose();
  const input = {
    actorId: bob,
    operationId: randomUUID(),
    projectId: open,
    title: "Measure",
    baseRevisionRef: base,
    proposalRef: revision.ref,
  };
  const first = await createTask(sql, input);
  expect(first).toMatchObject({ taskState: "open", replayed: false });
  expect(await createTask(sql, input)).toEqual({ ...first, replayed: true });
  expect(await detail(first.taskId)).toMatchObject({
    state: "open",
    allocatedByActorId: bob,
    baseRevisionRef: base,
    proposalRef: revision.ref,
  });
  const changes = await sql`select type from project_changes
    where task_id = ${first.taskId}`;
  expect(changes.map(({ type }) => type)).toEqual(["task.created"]);

  for (const actor of [guest, stranger]) {
    await expect(addTask({}, actor)).rejects.toMatchObject(denied);
    await expect(claim(actor, first.taskId)).rejects.toMatchObject(denied);
  }
  await expect(addTask({ proposalRef: base })).rejects.toMatchObject(
    commandError("invalid_input"),
  );
});

test("the queue filters tasks and hides private projects and revisions", async () => {
  const optics = await addTask({
    topic: "optics",
    estimatedMinutes: 30,
    skill: "python",
  });
  const long = await addTask({ topic: "optics", estimatedMinutes: 300 });
  const plain = await addTask();
  const secretBase = await addRecord(question, [], "private", hidden);
  const secret = await addTask({
    projectId: hidden,
    baseRevisionRef: secretBase,
  });

  expect(await queue()).toEqual([optics, long, plain]);
  expect(await queue({ topic: "optics" })).toEqual([optics, long]);
  expect(await queue({ maxMinutes: 60 })).toEqual([optics]);
  expect(await queue({ skill: "python" })).toEqual([optics]);
  expect(await queue({ projectId: hidden })).toEqual([secret]);
  expect(await queue({ projectId: hidden }, bob)).toEqual([]);
  expect(await getTaskDetail(sql, { viewerActorId: bob, taskId: secret })).toBe(
    null,
  );
  const everywhere = await listWorkQueue(sql, {
    viewerActorId: alice,
    limit: 100,
  });
  expect(everywhere.map(({ taskId }) => taskId)).toEqual(
    expect.arrayContaining([optics, secret]),
  );

  const working = await claim(bob, optics);
  const lapsed = await claim(alice, long, { leaseSeconds: 1 });
  expect(await queue({ ownerActorId: bob })).toEqual([optics]);
  expect(await queue({ availability: "claimed" })).toEqual([optics, long]);
  expect(await queue({ availability: "open" })).toEqual([plain]);
  expect(await queue({ availability: "claimable" })).toEqual([plain]);
  await waitForExpiry(lapsed);
  expect(await queue({ availability: "claimable" })).toEqual([long, plain]);

  // A checkpoint can be private even when its task is public.
  await save(bob, working, { visibility: "private" });
  const viewer = { projectId: open, topic: "optics", maxMinutes: 60 };
  const [member] = await listWorkQueue(sql, { viewerActorId: bob, ...viewer });
  const [visitor] = await listWorkQueue(sql, {
    viewerActorId: null,
    ...viewer,
  });
  expect(member?.latestCheckpoint?.note).toEqual(note);
  expect(visitor).toMatchObject({
    state: "checkpointed",
    latestCheckpoint: null,
    latestReservation: { checkpointRef: null },
  });
  expect((await detail(optics, null)).checkpoints).toEqual([]);
});

test("a claim can be renewed, released and expired only by the rules", async () => {
  const taskId = await addTask();
  const first = await claim(bob, taskId);
  const later = await renewTaskClaim(sql, {
    actorId: bob,
    ...held(first),
    extendSeconds: 60,
  });
  expect(
    Date.parse(later.reservation.expiresAt) -
      Date.parse(first.reservation.expiresAt),
  ).toBe(60_000);
  const renew = (actorId: string, overrides: object) =>
    renewTaskClaim(sql, {
      actorId,
      ...held(first),
      extendSeconds: 60,
      ...overrides,
    });
  await expect(renew(alice, {})).rejects.toMatchObject(
    workError("not_claimant"),
  );
  await expect(renew(bob, { expectedGeneration: 2 })).rejects.toMatchObject(
    workError("stale_reservation"),
  );
  await expect(
    renew(bob, { extendSeconds: 7 * 24 * 3600 }),
  ).rejects.toMatchObject(workError("invalid_expiry"));
  const expire = (from: TaskClaim) => {
    const { expectedGeneration: _, ...target } = held(from);
    return expireTaskClaim(sql, { actorId: alice, ...target });
  };
  await expect(expire(first)).rejects.toMatchObject(workError("not_expired"));

  const released = await releaseTaskClaim(sql, {
    actorId: bob,
    ...held(first),
  });
  expect(released).toMatchObject({
    taskState: "open",
    reservation: { state: "released" },
  });
  const second = await claim(alice, taskId, { leaseSeconds: 1 });
  expect(second.reservation.generation).toBe(2);
  await waitForExpiry(second);
  await expect(
    claim(bob, taskId, { resumeIfExpired: false }),
  ).rejects.toMatchObject(workError("claim_lapsed"));
  await expect(
    releaseTaskClaim(sql, { actorId: alice, ...held(second) }),
  ).rejects.toMatchObject(workError("stale_reservation"));
  expect(await expire(second)).toMatchObject({
    taskState: "open",
    reservation: { state: "expired" },
  });

  const third = await claim(bob, taskId);
  await save(bob, third);
  expect(
    await releaseTaskClaim(sql, { actorId: bob, ...held(third) }),
  ).toMatchObject({ taskState: "checkpointed" });
  expect(await queue({ availability: "claimable" })).toEqual([taskId]);
});

test("a shared task takes several claims at once", async () => {
  const taskId = await addTask({ exclusive: false });
  const first = await claim(alice, taskId);
  const second = await claim(bob, taskId);
  expect(second.reservation.generation).toBe(2);
  expect(
    await releaseTaskClaim(sql, { actorId: bob, ...held(second) }),
  ).toMatchObject({ taskState: "claimed" });
  const done = await submitTaskWork(sql, {
    actorId: alice,
    ...submission(first),
  });
  expect(done.taskState).toBe("submitted");
  await expect(claim(bob, taskId)).rejects.toMatchObject(
    workError("task_finished"),
  );
});

test("an agent works only under a live grant, for its owner", async () => {
  const taskId = await addTask();
  const claimAsAgent = () =>
    claimTaskWork(sql, { ...helper, operationId: randomUUID(), taskId });
  await expect(claimAsAgent()).rejects.toMatchObject(denied);
  const [grant] = await sql<{ id: string }[]>`
    insert into agent_grants
      (id, project_id, agent_id, owner_id, actions, expires_at)
    values (${randomUUID()}, ${open}, ${agent}, ${alice},
      ${["task.claim", "record.revise"]}, now() + interval '1 hour')
    returning id`;
  const claimed = await claimAsAgent();
  expect(claimed.reservation).toMatchObject({
    claimantKind: "agent",
    effectiveOwnerId: alice,
  });
  expect(await queue({ ownerActorId: alice })).toEqual([taskId]);
  await expect(
    submitTaskWork(sql, { actorId: alice, ...submission(claimed) }),
  ).rejects.toMatchObject(workError("not_claimant"));
  await sql`update agent_grants set revoked_at = now() where id = ${grant?.id ?? null}`;
  await expect(
    submitTaskWork(sql, { ...helper, ...submission(claimed) }),
  ).rejects.toMatchObject(denied);
});

test("work builds on its pin and never replaces someone else's edit", async () => {
  const taskId = await addTask();
  const first = await claim(bob, taskId);
  const saved = await save(bob, first);
  const viewerActorId = alice;
  const { recordId } = base;
  expect(
    (await getRecord(sql, { viewerActorId, recordId }))?.revision.ref,
  ).toEqual(saved.revisionRef);
  await expect(
    submitTaskWork(sql, {
      actorId: bob,
      ...submission(saved, { basedOnRevisionId: base.revisionId }),
    }),
  ).rejects.toMatchObject(workError("based_on_mismatch"));
  await expect(
    save(bob, saved, { content: attempt("Wrong kind") }),
  ).rejects.toMatchObject(commandError("kind_changed"));

  const edit = await reviseResearchRecord(sql, {
    actorId: alice,
    ...terms(),
    projectId: open,
    recordId,
    baseRevisionId: saved.revisionRef.revisionId,
    content: { ...question, body: "Edited" },
  });
  const done = await submitTaskWork(sql, {
    actorId: bob,
    ...submission(saved),
  });
  const submitted = await getRevision(sql, {
    viewerActorId,
    ...done.revisionRef,
  });
  expect(submitted?.revision.parents).toEqual([saved.revisionRef]);
  expect(
    (await getRecord(sql, { viewerActorId, recordId }))?.revision.ref,
  ).toEqual(edit.revision.ref);
});

test("a race, a disconnect, a handoff and a retry accept one submission", async () => {
  const taskId = await addTask();

  // 1. Two contributors race, and one wins generation 1.
  const racers = [alice, bob];
  const results = await Promise.allSettled(
    racers.map((actorId) => claim(actorId, taskId, { leaseSeconds: 2 })),
  );
  const won = results.findIndex(({ status }) => status === "fulfilled");
  const winner = racers[won];
  const loser = racers[1 - won];
  const win = results[won];
  const loss = results[1 - won];
  if (!winner || !loser || win?.status !== "fulfilled") {
    throw new Error("Nobody won the claim");
  }
  expect(win.value).toMatchObject({
    taskState: "claimed",
    reservation: { generation: 1, claimantId: winner },
  });
  expect(loss).toMatchObject({
    status: "rejected",
    reason: { ...workError("already_claimed"), status: 409 },
  });

  // 2. The winner saves a checkpoint with every note.
  const saved = await save(winner, win.value);
  expect(saved).toMatchObject({ accepted: true, taskState: "checkpointed" });
  expect((await detail(taskId)).checkpoints).toMatchObject([
    { generation: 1, revisionRef: saved.revisionRef, note },
  ]);

  // 3. The lease runs out and the other account resumes from the checkpoint.
  await waitForExpiry(saved);
  const resumed = await claim(loser, taskId);
  expect(resumed).toMatchObject({
    taskState: "checkpointed",
    reservation: {
      generation: 2,
      claimantId: loser,
      baseRevisionId: base.revisionId,
      checkpointRevisionId: saved.revisionRef.revisionId,
    },
  });

  // 4. The first owner comes back late. Their work is refused but kept.
  const before = await detail(taskId);
  const lateContent = { ...question, title: "Late answer", body: "Late body" };
  const lateInput = {
    actorId: winner,
    ...submission(saved, { content: lateContent }),
  };
  const late = await staleFrom(submitTaskWork(sql, lateInput));
  expect(late).toMatchObject({ code: "stale_reservation", replayed: false });
  const lateRetry = await staleFrom(submitTaskWork(sql, lateInput));
  expect(lateRetry).toMatchObject({
    replayed: true,
    lateDraftRef: late.lateDraftRef,
  });
  const lateNote = await staleFrom(save(winner, saved));
  const { lateDrafts, ...unchanged } = await detail(taskId);
  expect({ ...unchanged, lateDrafts: [] }).toEqual(before);
  expect(lateDrafts).toMatchObject([
    {
      actorId: winner,
      staleReservationId: win.value.reservation.reservationId,
      draftRef: late.lateDraftRef,
    },
    { actorId: winner, draftRef: lateNote.lateDraftRef },
  ]);
  const draft = await getRevision(sql, {
    viewerActorId: loser,
    ...late.lateDraftRef,
  });
  expect(draft?.revision.content).toEqual({
    kind: "attempt",
    title: "Late answer",
    body: "Late body",
    details: {
      outcome: "inconclusive",
      observations: [
        JSON.stringify({ kind: "question", details: question.details }),
      ],
    },
  });
  expect(draft?.outgoingLinks).toMatchObject([
    { relation: "inspired_by", to: saved.revisionRef },
  ]);
  const noted = await getRevision(sql, {
    viewerActorId: loser,
    ...lateNote.lateDraftRef,
  });
  expect(JSON.stringify(noted?.revision.content)).toContain(
    `nextOpenQuestion: ${note.nextOpenQuestion}`,
  );

  // 5. The new owner submits, also while retrying, and one write is accepted.
  const input = { actorId: loser, ...submission(resumed) };
  const attempts = await Promise.all([
    submitTaskWork(sql, input),
    submitTaskWork(sql, input),
  ]);
  expect(attempts.map(({ replayed }) => replayed).sort()).toEqual([
    false,
    true,
  ]);
  const again = await submitTaskWork(sql, input);
  expect(again).toMatchObject({ accepted: true, replayed: true });
  for (const { replayed: _, ...each } of attempts) {
    expect(again).toMatchObject(each);
  }
  const [accepted] = await sql<{ n: number }[]>`
    select count(*)::int as n from task_submissions where task_id = ${taskId}`;
  expect(accepted?.n).toBe(1);
  const [item] = await listWorkQueue(sql, {
    viewerActorId: null,
    projectId: open,
    availability: "submitted",
  });
  expect(item).toMatchObject({
    taskId,
    state: "submitted",
    claimable: false,
    evidenceRef: again.revisionRef,
    lateDraftCount: 2,
    latestReservation: { generation: 2, state: "consumed" },
    latestCheckpoint: { revisionRef: saved.revisionRef, note },
  });
  const evidence = await getRevision(sql, {
    viewerActorId: null,
    ...again.revisionRef,
  });
  expect(evidence?.revision.parents).toEqual([saved.revisionRef]);
  // Submitting asks for nothing to be approved.
  expect(await count("reviews")).toBe(0);
});
