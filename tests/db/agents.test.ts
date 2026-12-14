import { randomUUID } from "node:crypto";
import type { RevisionRef } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  hashOpaqueToken,
  removeMembership,
  upsertMembership,
} from "../../packages/core/src/access";
import {
  AgentError,
  authenticateAgentToken,
  type IssueAgentGrantInput,
  issueAgentGrant,
  listOwnerAgentsAndGrants,
  type ReserveAgentCapacityInput,
  registerAgent,
  releaseAgentCapacity,
  reserveAgentCapacity,
  revokeAgentGrant,
  revokeAllOwnerGrants,
  rotateAgentCredential,
  SERVER_ENFORCEMENT_BOUNDARY,
  setAgentGrantPaused,
  setProjectAutomationControls,
} from "../../packages/core/src/agents";
import {
  createResearchRecord,
  reviseResearchRecord,
} from "../../packages/core/src/records";
import {
  assignReviewer,
  decideReview,
  getReviewDetail,
  requestReview,
} from "../../packages/core/src/review";
import {
  checkpointTaskWork,
  claimTaskWork,
  createTask,
  getTaskDetail,
} from "../../packages/core/src/work";

const schema = `agents_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 6,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const lead = randomUUID();
const author = randomUUID();
const reviewer = randomUUID();
const stranger = randomUUID();
let project: string;
let other: string;
let agentId: string;

const HOUR_MS = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR_MS);
const agentError = (code: string) => ({ name: "AgentError", code });
const asAgent = (actorId: string) => ({
  identity: { type: "agent" as const, actorId, model: "test-model" },
});
const WRITE_ACTIONS: IssueAgentGrantInput["actions"] = [
  "project.read",
  "record.read",
  "record.create",
  "record.revise",
  "task.claim",
];

const newAgent = async (ownerActorId = author) =>
  (await registerAgent(sql, { ownerActorId, displayName: "Agent" })).agentId;
const issue = (overrides: Partial<IssueAgentGrantInput> = {}) =>
  issueAgentGrant(sql, {
    ownerActorId: author,
    agentId,
    projectId: project,
    actions: WRITE_ACTIONS,
    expiresAt: inHours(24),
    ...overrides,
  });
const auth = (token: string, nowUtcHour?: number) =>
  authenticateAgentToken(
    sql,
    token,
    nowUtcHour === undefined ? {} : { nowUtcHour },
  );
const reserve = (
  grantId: string,
  overrides: Partial<ReserveAgentCapacityInput> = {},
) =>
  reserveAgentCapacity(sql, {
    grantId,
    operationId: randomUUID(),
    kind: "request",
    ...overrides,
  });
const draft = (title = "Drift is thermal") => ({
  operationId: randomUUID(),
  content: { kind: "result" as const, title, body: "Body" },
  visibility: "public" as const,
  reuseTerms: { type: "no_reuse_granted" as const },
  provenance: { sources: [] },
  links: [],
});
const write = async (
  writer: ReturnType<typeof asAgent> | { actorId: string } = asAgent(agentId),
): Promise<RevisionRef> =>
  (
    await createResearchRecord(sql, {
      ...writer,
      projectId: project,
      ...draft(),
    })
  ).revision.ref;
const askReview = async (subjectRef: RevisionRef) =>
  (
    await requestReview(sql, {
      actorId: author,
      operationId: randomUUID(),
      projectId: project,
      subjectRef,
    })
  ).reviewId;
const setRole = (role: "guest" | "member" | "owner") =>
  upsertMembership(sql, {
    actorId: lead,
    projectId: project,
    targetActorId: author,
    role,
  });
const suspend = (actorId: string, suspended: boolean) =>
  sql`update actors set suspended_at = case when ${suspended} then now() end
    where id = ${actorId}`;

async function count(table: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from ${sql(table)}`;
  return row?.n ?? 0;
}
async function auditActions(projectId: string | null = project) {
  const rows = await sql<{ action: string }[]>`
    select action from audit_events
    where project_id is not distinct from ${projectId} order by created_at, id`;
  return rows.map(({ action }) => action);
}
async function caught(work: Promise<unknown>): Promise<AgentError> {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof AgentError)) {
    throw new Error(`Expected an AgentError, got ${String(error)}`);
  }
  return error;
}
async function addProject(members: [string, string][]): Promise<string> {
  const id = randomUUID();
  const operationId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${lead}, ${operationId}, ${"a".repeat(64)})`;
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, 'Project', 'public', ${lead}, ${operationId})`;
    for (const [actorId, role] of members)
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
    await tx`update operations set completed_at = now(), response_status = 201
      where id = ${operationId}`;
  });
  return id;
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  for (const [index, id] of [lead, author, reviewer, stranger].entries()) {
    await sql`insert into actors (id, kind, display_name)
      values (${id}, 'human', 'Person')`;
    await sql`insert into local_accounts (actor_id, username, password_hash)
      values (${id}, ${`person${index}`}, 'unused')`;
  }
});

beforeEach(async () => {
  project = await addProject([
    [lead, "owner"],
    [author, "member"],
    [reviewer, "reviewer"],
  ]);
  other = await addProject([
    [lead, "owner"],
    [author, "member"],
  ]);
  agentId = await newAgent();
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("12.01 only an active local person registers an agent", async () => {
  const agent = await registerAgent(sql, {
    ownerActorId: author,
    displayName: "  Reader  ",
  });
  expect(agent).toMatchObject({
    ownerId: author,
    displayName: "Reader",
    suspended: false,
  });
  expect(await auditActions(null)).toContain("agent.registered");

  const register = (ownerActorId: string) =>
    registerAgent(sql, { ownerActorId, displayName: "Agent" });
  for (const id of [agentId, randomUUID()])
    await expect(register(id)).rejects.toMatchObject(agentError("forbidden"));
  await suspend(stranger, true);
  await expect(register(stranger)).rejects.toMatchObject(
    agentError("forbidden"),
  );
  await suspend(stranger, false);
  await expect(
    registerAgent(sql, { ownerActorId: author, displayName: " " }),
  ).rejects.toMatchObject(agentError("invalid_input"));
});

test("12.01 a token is shown once and only its hash is stored", async () => {
  const { grant, credentialId, token, tokenPrefix } = await issue();
  expect(token).toMatch(/^fw_ag_[\w-]{43}$/);
  expect(token.startsWith(tokenPrefix)).toBe(true);
  expect(grant).toMatchObject({
    agentId,
    ownerId: author,
    projectId: project,
    actions: WRITE_ACTIONS,
    limits: {
      allowedStartHour: null,
      allowedEndHour: null,
      maxConcurrency: 1,
      maxRequestsPerHour: 120,
      maxWorkSubmissionsPerDay: 20,
    },
  });
  const [stored] = await sql`select * from agent_credentials
    where id = ${credentialId}`;
  expect(stored).toMatchObject({
    token_hash: hashOpaqueToken(token),
    token_prefix: tokenPrefix,
    server_installation_id: LOCAL,
  });
  expect(JSON.stringify(stored)).not.toContain(token);
  expect(await auditActions()).toEqual(["agent.grant_issued"]);

  const listed = await listOwnerAgentsAndGrants(sql, author);
  const own = listed.find((agent) => agent.agentId === agentId);
  expect(own?.grants).toMatchObject([
    {
      grantId: grant.grantId,
      revokedAt: null,
      activeCredentials: [{ credentialId, tokenPrefix }],
    },
  ]);
  const json = JSON.stringify(listed);
  expect(json).not.toContain(token);
  expect(json).not.toContain(hashOpaqueToken(token));
  expect(await listOwnerAgentsAndGrants(sql, stranger)).toEqual([]);
});

test("12.02 rotation ends the old token at once", async () => {
  const { grant, token } = await issue();
  const { grantId } = grant;
  expect(await auth(token)).toMatchObject({ grantId });
  const rotate = (ownerActorId: string, expiresAt?: Date) =>
    rotateAgentCredential(sql, {
      ownerActorId,
      grantId,
      ...(expiresAt && { expiresAt }),
    });
  await expect(rotate(lead)).rejects.toMatchObject(agentError("not_found"));
  for (const expiresAt of [inHours(-1), inHours(48)])
    await expect(rotate(author, expiresAt)).rejects.toMatchObject(
      agentError("invalid_input"),
    );
  expect(await auth(token)).not.toBeNull();

  const next = await rotate(author);
  expect(next.token).not.toBe(token);
  expect(await auth(token)).toBeNull();
  expect(await auth(next.token)).toMatchObject({ grantId });
  expect(await auditActions()).toContain("agent.credential_rotated");

  await revokeAgentGrant(sql, { ownerActorId: author, grantId });
  await expect(rotate(author)).rejects.toMatchObject(
    agentError("grant_revoked"),
  );
});

test("12.02 a token works only while everything behind it is live", async () => {
  const { grant, credentialId, token } = await issue();
  expect(await auth(token)).toMatchObject({
    agentId,
    ownerId: author,
    projectId: project,
    limits: grant.limits,
    enforcementBoundary: SERVER_ENFORCEMENT_BOUNDARY,
  });
  const [used] = await sql`select last_used_at from agent_credentials
    where id = ${credentialId}`;
  expect(used?.last_used_at).toBeInstanceOf(Date);

  for (const wrong of ["", "fw_ag_wrong", token.slice(6), `${token}x`])
    expect(await auth(wrong)).toBeNull();
  for (const actorId of [agentId, author]) {
    await suspend(actorId, true);
    expect(await auth(token)).toBeNull();
    await expect(reserve(grant.grantId)).rejects.toMatchObject(
      agentError("forbidden"),
    );
    await suspend(actorId, false);
    expect(await auth(token)).not.toBeNull();
  }

  const short = await issue({ expiresAt: new Date(Date.now() + 1000) });
  await sql`select pg_sleep(1.1)`;
  expect(await auth(short.token)).toBeNull();
  await expect(reserve(short.grant.grantId)).rejects.toMatchObject(
    agentError("grant_expired"),
  );

  await removeMembership(sql, {
    actorId: lead,
    projectId: project,
    targetActorId: author,
  });
  expect(await auth(token)).toBeNull();
  await expect(reserve(grant.grantId)).rejects.toMatchObject(
    agentError("not_found"),
  );
});

test("12.03 a grant never carries decision or ownership rights", async () => {
  const before = await count("agent_grants");
  // The strongest role, so only the action can be what is refused.
  await setRole("owner");
  for (const action of [
    "review.decide",
    "conclusion.accept",
    "project.membership.manage",
    "project.policy.update",
    "project.ownership.transfer",
    "grant.manage",
    "admin.invitations.manage",
    "admin.accounts.suspend",
    "admin.recovery.issue",
  ] as const)
    await expect(
      issue({ actions: ["record.read", action] }),
    ).rejects.toMatchObject(agentError("forbidden"));
  const invalid: Partial<IssueAgentGrantInput>[] = [
    { actions: [] },
    { actions: ["admin.everything" as "record.read"] },
    { expiresAt: inHours(-1) },
    { limits: { allowedStartHour: 9 } },
    { limits: { allowedStartHour: 9, allowedEndHour: 9 } },
    { limits: { maxConcurrency: 0 } },
  ];
  for (const overrides of invalid)
    await expect(issue(overrides)).rejects.toMatchObject(
      agentError("invalid_input"),
    );
  await expect(issue({ ownerActorId: lead })).rejects.toMatchObject(
    agentError("not_found"),
  );
  await expect(
    issue({ ownerActorId: stranger, agentId: await newAgent(stranger) }),
  ).rejects.toMatchObject(agentError("forbidden"));
  expect(await count("agent_grants")).toBe(before);

  // Even a stored grant that names one does not hand it over.
  const { token, grant } = await issue();
  await sql`alter table agent_grants disable trigger agent_grants_fixed`;
  await sql`update agent_grants set actions = '{record.read,review.decide}'
    where id = ${grant.grantId}`;
  await sql`alter table agent_grants enable trigger agent_grants_fixed`;
  expect((await auth(token))?.effectiveActions).toEqual(["record.read"]);
});

test("12.03 demoting the owner strips the agent's writes at once", async () => {
  const { token } = await issue();
  expect((await auth(token))?.effectiveActions).toEqual(WRITE_ACTIONS);
  await write();
  await setRole("guest");
  expect((await auth(token))?.effectiveActions).toEqual([
    "project.read",
    "record.read",
  ]);
  const before = await count("record_revisions");
  await expect(write()).rejects.toMatchObject({ code: "access_denied" });
  expect(await count("record_revisions")).toBe(before);
  await setRole("member");
  expect((await auth(token))?.effectiveActions).toEqual(WRITE_ACTIONS);
});

test("12.04 time windows are UTC and may pass midnight", async () => {
  const day = await issue({
    limits: { allowedStartHour: 9, allowedEndHour: 17, maxConcurrency: 9 },
  });
  const night = await issue({
    limits: { allowedStartHour: 22, allowedEndHour: 6, maxConcurrency: 9 },
  });
  for (const [{ grant, token }, open, closed] of [
    [day, [9, 16], [8, 17]],
    [night, [22, 0, 5], [6, 21]],
  ] as const) {
    for (const nowUtcHour of open) {
      expect(await auth(token, nowUtcHour)).not.toBeNull();
      await reserve(grant.grantId, { nowUtcHour });
    }
    for (const nowUtcHour of closed) {
      expect(await auth(token, nowUtcHour)).toBeNull();
      await expect(
        reserve(grant.grantId, { nowUtcHour }),
      ).rejects.toMatchObject(agentError("outside_time_window"));
    }
  }
});

test("12.04 released and expired slots free capacity but not quota", async () => {
  const { grantId } = (await issue({ limits: { maxRequestsPerHour: 3 } }))
    .grant;
  const { slotId } = await reserve(grantId);
  const full = await caught(reserve(grantId));
  expect(full.code).toBe("concurrency_limit");
  expect(full.retryAfterSeconds).toBeGreaterThan(290);
  expect(full.retryAfterSeconds).toBeLessThanOrEqual(300);

  const { grantId: otherGrant } = (await issue()).grant;
  expect(await releaseAgentCapacity(sql, { grantId: otherGrant, slotId })).toBe(
    false,
  );
  expect(await releaseAgentCapacity(sql, { grantId, slotId })).toBe(true);
  expect(await releaseAgentCapacity(sql, { grantId, slotId })).toBe(false);

  await reserve(grantId, { leaseSeconds: 1 });
  await sql`select pg_sleep(1.1)`;
  await releaseAgentCapacity(sql, {
    grantId,
    slotId: (await reserve(grantId)).slotId,
  });
  const spent = await caught(reserve(grantId));
  expect(spent.code).toBe("quota_exceeded");
  expect(spent.retryAfterSeconds).toBeGreaterThan(3500);
  expect(spent.retryAfterSeconds).toBeLessThanOrEqual(3600);

  // The hour rolls: an old slot stops counting.
  await sql`update agent_capacity_slots
    set acquired_at = acquired_at - interval '61 minutes'
    where id = ${slotId}`;
  expect(await reserve(grantId)).toMatchObject({ replayed: false });
});

test("12.04 submissions have their own daily limit", async () => {
  const { grantId } = (
    await issue({ limits: { maxConcurrency: 9, maxWorkSubmissionsPerDay: 1 } })
  ).grant;
  await reserve(grantId, { kind: "submission" });
  const spent = await caught(reserve(grantId, { kind: "submission" }));
  expect(spent.code).toBe("quota_exceeded");
  expect(spent.retryAfterSeconds).toBeGreaterThan(86_000);
  expect(await reserve(grantId)).toMatchObject({ replayed: false });
});

test("12.05 the boundary names both sides without overlap", () => {
  const { serverEnforced, ownerRunnerOwned } = SERVER_ENFORCEMENT_BOUNDARY;
  expect(serverEnforced).toEqual([
    "time_windows",
    "concurrency_slots",
    "hourly_request_quota",
    "daily_submission_limit",
    "project_review_backlog_cap",
    "grant_revocation_and_expiry",
    "live_owner_role_intersection",
  ]);
  expect(ownerRunnerOwned).toEqual([
    "model_api_spend",
    "token_budgets",
    "local_compute",
    "prompt_handling",
  ]);
});

test("12.06 pausing one grant leaves the others running", async () => {
  const { grant, token } = await issue();
  const second = await issue({ projectId: other });
  const { grantId } = grant;
  const pause = (paused: boolean, ownerActorId = author) =>
    setAgentGrantPaused(sql, { ownerActorId, grantId, paused });
  await expect(pause(true, lead)).rejects.toMatchObject(
    agentError("not_found"),
  );
  await pause(true);
  await pause(true);
  expect(await auth(token)).toBeNull();
  await expect(reserve(grantId)).rejects.toMatchObject(
    agentError("grant_paused"),
  );
  expect(await auth(second.token)).not.toBeNull();
  await pause(false);
  expect(await auth(token)).not.toBeNull();
  await reserve(grantId);
  expect(await auditActions()).toEqual([
    "agent.grant_issued",
    "agent.grant_paused",
    "agent.grant_resumed",
  ]);
});

test("12.06 an owner revokes one agent's grants or all of them", async () => {
  const secondAgent = await newAgent();
  const one = await issue();
  const two = await issue({ projectId: other });
  const three = await issue({ agentId: secondAgent });
  const strangerAgent = await newAgent(lead);
  const foreign = await issue({ ownerActorId: lead, agentId: strangerAgent });

  await expect(
    revokeAllOwnerGrants(sql, { ownerActorId: author, agentId: strangerAgent }),
  ).rejects.toMatchObject(agentError("not_found"));
  expect(
    await revokeAllOwnerGrants(sql, { ownerActorId: author, agentId }),
  ).toBe(2);
  for (const { token, grant } of [one, two]) {
    expect(await auth(token)).toBeNull();
    await expect(reserve(grant.grantId)).rejects.toMatchObject(
      agentError("grant_revoked"),
    );
  }
  expect(await auth(three.token)).not.toBeNull();
  await revokeAllOwnerGrants(sql, { ownerActorId: author });
  expect(await auth(three.token)).toBeNull();
  expect(await auth(foreign.token)).not.toBeNull();
  const [live] = await sql<{ n: number }[]>`
    select count(*)::int as n from agent_credentials
    where owner_id = ${author} and revoked_at is null`;
  expect(live?.n).toBe(0);
});

test("12.06 a project owner suspends automated submissions", async () => {
  const { grantId } = (await issue({ limits: { maxConcurrency: 9 } })).grant;
  const elsewhere = (await issue({ projectId: other })).grant;
  const control = (actorId: string, automatedSubmissionsSuspended: boolean) =>
    setProjectAutomationControls(sql, {
      actorId,
      projectId: project,
      automatedSubmissionsSuspended,
    });
  for (const actorId of [author, reviewer, stranger, agentId])
    await expect(control(actorId, true)).rejects.toMatchObject(
      agentError("forbidden"),
    );
  await expect(
    setProjectAutomationControls(sql, { actorId: lead, projectId: project }),
  ).rejects.toMatchObject(agentError("invalid_input"));
  expect(await control(lead, true)).toEqual({
    projectId: project,
    automatedSubmissionsSuspended: true,
    maxUnresolvedReviews: 50,
    retryAfterSeconds: 300,
  });
  await expect(reserve(grantId, { kind: "submission" })).rejects.toMatchObject(
    agentError("automation_suspended"),
  );
  await reserve(grantId);
  await reserve(elsewhere.grantId, { kind: "submission" });
  await control(lead, false);
  await reserve(grantId, { kind: "submission" });
  expect(await auditActions()).toContain("project.automation_updated");
});

test("12.07 a full review queue defers submissions and keeps checkpoints", async () => {
  const { grantId } = (await issue({ limits: { maxConcurrency: 9 } })).grant;
  const base = await write();
  const agent = asAgent(agentId);
  const op = () => ({ operationId: randomUUID() });
  const { taskId } = await createTask(sql, {
    actorId: author,
    ...op(),
    projectId: project,
    title: "Measure the drift",
    baseRevisionRef: base,
  });
  const { reservation } = await claimTaskWork(sql, {
    ...agent,
    ...op(),
    taskId,
  });
  const { links: _, ...work } = draft("Half done");
  await checkpointTaskWork(sql, {
    ...agent,
    ...work,
    taskId,
    reservationId: reservation.reservationId,
    expectedGeneration: reservation.generation,
    note: {
      inputs: "Sensor log",
      method: "Regression",
      output: "Slope of 0.3",
      uncertainty: "Plus or minus 0.1",
      failedConditions: "Breaks below 5 C",
      nextOpenQuestion: "Is it the clock?",
    },
  });
  const detail = () => getTaskDetail(sql, { viewerActorId: author, taskId });
  const saved = await detail();
  expect(saved?.checkpoints).toHaveLength(1);

  await setProjectAutomationControls(sql, {
    actorId: lead,
    projectId: project,
    maxUnresolvedReviews: 2,
    retryAfterSeconds: 90,
  });
  const first = await askReview(base);
  const { slotId: firstSlot } = await reserve(grantId, { kind: "submission" });
  await askReview(await write());
  await releaseAgentCapacity(sql, { grantId, slotId: firstSlot });
  const slots = await count("agent_capacity_slots");
  await expect(reserve(grantId, { kind: "submission" })).rejects.toMatchObject({
    ...agentError("review_backlog_full"),
    retryAfterSeconds: 90,
  });
  expect(await count("agent_capacity_slots")).toBe(slots);
  expect(await detail()).toEqual(saved);
  await reserve(grantId);

  for (const action of ["begin", "reject"] as const)
    await decideReview(sql, {
      actorId: reviewer,
      ...op(),
      reviewId: first,
      subjectRevisionId: base.revisionId,
      action,
    });
  await reserve(grantId, { kind: "submission" });
});

test("12.08 an author's agents cannot review the author's work", async () => {
  // The strongest role, so only independence can be what stops them.
  await setRole("owner");
  const reviewAgent = await newAgent();
  const writing = await auth((await issue()).token);
  const reviewing = await auth((await issue({ agentId: reviewAgent })).token);
  if (!writing || !reviewing) throw new Error("Both agents must authenticate");
  expect(reviewing.agentId).toBe(reviewAgent);
  expect(reviewing.effectiveActions).not.toContain("review.decide");
  await expect(
    issue({ agentId: reviewAgent, actions: ["review.decide"] }),
  ).rejects.toMatchObject(agentError("forbidden"));

  const root = await write(asAgent(writing.agentId));
  const { revision } = await reviseResearchRecord(sql, {
    ...asAgent(writing.agentId),
    ...draft("Drift is thermal, revised"),
    projectId: project,
    recordId: root.recordId,
    baseRevisionId: root.revisionId,
  });
  const reviewId = await askReview(revision.ref);
  const decide = (
    who: { actorId: string } | ReturnType<typeof asAgent>,
    action: "begin" | "accept",
  ) =>
    decideReview(sql, {
      ...who,
      operationId: randomUUID(),
      reviewId,
      subjectRevisionId: revision.ref.revisionId,
      action,
    });
  const state = async () =>
    (await getReviewDetail(sql, { viewerActorId: lead, reviewId }))?.state;
  const refused = async (action: "begin" | "accept") => {
    const before = await state();
    for (const id of [writing.agentId, reviewing.agentId])
      for (const who of [asAgent(id), { actorId: id }])
        await expect(decide(who, action)).rejects.toMatchObject({
          code: "agent_principal",
        });
    await expect(decide({ actorId: author }, action)).rejects.toMatchObject({
      code: "same_effective_owner",
    });
    expect(await state()).toBe(before);
  };
  await refused("begin");
  await expect(
    assignReviewer(sql, {
      actorId: lead,
      operationId: randomUUID(),
      reviewId,
      reviewerActorId: reviewing.agentId,
    }),
  ).rejects.toMatchObject({ code: "agent_principal" });
  await decide({ actorId: reviewer }, "begin");
  await refused("accept");
  await decide({ actorId: reviewer }, "accept");
  expect(await state()).toBe("approved");
});

test("12.09 revoking mid-session stops the next call with no write", async () => {
  const { grant, token } = await issue({ limits: { maxConcurrency: 9 } });
  const { grantId } = grant;
  const session = await auth(token);
  if (!session) throw new Error("The agent must authenticate");
  await write(asAgent(session.agentId));
  await reserve(grantId);

  const revoke = () => revokeAgentGrant(sql, { ownerActorId: author, grantId });
  await expect(
    revokeAgentGrant(sql, { ownerActorId: lead, grantId }),
  ).rejects.toMatchObject(agentError("not_found"));
  expect(await revoke()).toBe(true);
  expect(await revoke()).toBe(false);

  const tables = [
    "records",
    "record_revisions",
    "operations",
    "project_changes",
    "agent_capacity_slots",
  ];
  const before = await Promise.all(tables.map(count));
  expect(await auth(token)).toBeNull();
  await expect(write(asAgent(session.agentId))).rejects.toMatchObject({
    code: "access_denied",
  });
  await expect(reserve(grantId)).rejects.toMatchObject(
    agentError("grant_revoked"),
  );
  expect(await Promise.all(tables.map(count))).toEqual(before);
});

test("12.09 two callers racing for the last slot have one winner", async () => {
  for (let round = 0; round < 10; round += 1) {
    const { grantId } = (await issue({ limits: { maxConcurrency: 1 } })).grant;
    const settled = await Promise.allSettled([
      reserve(grantId),
      reserve(grantId),
    ]);
    const won = settled.filter(({ status }) => status === "fulfilled");
    const lost = settled.filter((each) => each.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toMatchObject([{ reason: agentError("concurrency_limit") }]);
    const [slots] = await sql<{ n: number }[]>`
      select count(*)::int as n from agent_capacity_slots
      where grant_id = ${grantId}`;
    expect(slots?.n).toBe(1);
  }
});

test("12.09 a reservation that waits on a revocation then fails", async () => {
  const { grantId } = (await issue()).grant;
  let waiting: Promise<AgentError> | undefined;
  await sql.begin(async (tx) => {
    await tx`update agent_grants set revoked_at = now() where id = ${grantId}`;
    waiting = caught(reserve(grantId));
    await expect
      .poll(async () => {
        const [row] = await sql<{ n: number }[]>`
          select count(*)::int as n from pg_locks l
          join pg_stat_activity a on a.pid = l.pid
          where not l.granted and a.datname = current_database()`;
        return row?.n;
      })
      .toBeGreaterThan(0);
  });
  expect((await waiting)?.code).toBe("grant_revoked");
});

test("12.09 a retry with the same operation ID counts once", async () => {
  const { grantId } = (
    await issue({ limits: { maxConcurrency: 1, maxRequestsPerHour: 2 } })
  ).grant;
  const operationId = randomUUID();
  const racing = await Promise.all([
    reserve(grantId, { operationId }),
    reserve(grantId, { operationId }),
  ]);
  expect(new Set(racing.map(({ slotId }) => slotId)).size).toBe(1);
  expect(racing.map(({ replayed }) => replayed).sort()).toEqual([false, true]);
  const slotId = racing[0].slotId;
  expect(await reserve(grantId, { operationId })).toEqual({
    slotId,
    replayed: true,
  });
  await expect(
    reserve(grantId, { operationId, kind: "submission" }),
  ).rejects.toMatchObject(agentError("invalid_input"));

  // The retries used one of two requests, so exactly one is left.
  await releaseAgentCapacity(sql, { grantId, slotId });
  const last = await reserve(grantId);
  await releaseAgentCapacity(sql, { grantId, slotId: last.slotId });
  await expect(reserve(grantId)).rejects.toMatchObject(
    agentError("quota_exceeded"),
  );
  expect(await reserve(grantId, { operationId })).toEqual({
    slotId,
    replayed: true,
  });
});
