import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apiErrorSchema,
  createRecordResponseSchema,
  listRecordRevisionsResponseSchema,
  versionConflictErrorSchema,
} from "@furtherwork/contracts/http";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import { POST as createInvitation } from "../../apps/web/app/api/admin/invitations/route";
import { POST as createProject } from "../../apps/web/app/api/projects/route";
import { GET as getMeta } from "../../apps/web/app/api/v1/meta/route";
import { GET as listChanges } from "../../apps/web/app/api/v1/projects/[id]/changes/route";
import { POST as correct } from "../../apps/web/app/api/v1/projects/[id]/corrections/route";
import {
  GET as listMethods,
  POST as publishMethod,
} from "../../apps/web/app/api/v1/projects/[id]/methods/route";
import { POST as propose } from "../../apps/web/app/api/v1/projects/[id]/proposals/route";
import {
  POST as createRecord,
  GET as listRecords,
} from "../../apps/web/app/api/v1/projects/[id]/records/route";
import {
  GET as listReviews,
  POST as requestReview,
} from "../../apps/web/app/api/v1/projects/[id]/reviews/route";
import { GET as getProject } from "../../apps/web/app/api/v1/projects/[id]/route";
import {
  POST as createTask,
  GET as listTasks,
} from "../../apps/web/app/api/v1/projects/[id]/tasks/route";
import { GET as listProjects } from "../../apps/web/app/api/v1/projects/route";
import { GET as listRevisions } from "../../apps/web/app/api/v1/records/[id]/revisions/route";
import {
  GET as getRecord,
  POST as revise,
} from "../../apps/web/app/api/v1/records/[id]/route";
import { POST as decide } from "../../apps/web/app/api/v1/reviews/[id]/decide/route";
import { POST as act } from "../../apps/web/app/api/v1/tasks/[id]/[action]/route";
import { GET as getTask } from "../../apps/web/app/api/v1/tasks/[id]/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  type AccessAction,
  bootstrapFirstAdmin,
  upsertMembership,
} from "../../packages/core/src/access";
import {
  type IssueAgentGrantInput,
  issueAgentGrant,
  registerAgent,
  setAgentGrantPaused,
  setProjectAutomationControls,
} from "../../packages/core/src/agents";

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const MODEL = "test-model-1";
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });

interface Person {
  cookie: string;
  actorId: string;
}
interface Agent {
  token: string;
  agentId: string;
  grantId: string;
}
type Caller = Person | Agent | null;
// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted, not typed.
type Reply = { status: number; body: any; headers: Headers };
type Route<Params> = (
  request: Request,
  context: { params: Promise<Params> },
) => Promise<Response>;

let schema: string;
let fileRoot: string;
let alice: Person;
let bob: Person;
let projectId: string;

function send<Params>(
  route: Route<Params>,
  params: Params,
  caller: Caller,
  options: {
    body?: unknown;
    query?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const { body, query = "", headers } = options;
  // Agents send no Origin, as a command-line client would not.
  const identity: Record<string, string> =
    caller && "token" in caller
      ? { authorization: `Bearer ${caller.token}`, "x-agent-model": MODEL }
      : { origin: ORIGIN, ...(caller && { cookie: caller.cookie }) };
  const request = new Request(`${ORIGIN}/api/v1${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...identity, ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return route(request, { params: Promise.resolve(params) });
}

async function get<Params>(
  route: Route<Params>,
  params: Params,
  caller: Caller,
  query = "",
): Promise<Reply> {
  const response = await send(route, params, caller, { query });
  const { status, headers } = response;
  return { status, headers, body: await response.json() };
}

async function post<Params>(
  route: Route<Params>,
  params: Params,
  caller: Caller,
  body: object,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await send(route, params, caller, {
    body,
    headers: { "idempotency-key": randomUUID(), ...headers },
  });
  const { status } = response;
  return { status, headers: response.headers, body: await response.json() };
}

/** Checks the whole envelope, then names what matters. */
function refusal({ status, body, headers }: Reply, extras: string[] = []) {
  const fields = Object.entries(body).filter(([key]) => !extras.includes(key));
  const error = apiErrorSchema.parse(Object.fromEntries(fields));
  expect(headers.get("x-request-id")).toBe(error.requestId);
  return [status, error.code];
}

async function browserPost(
  route: (request: Request) => Promise<Response>,
  body: unknown,
  cookie = "",
) {
  const response = await route(
    new Request(`${ORIGIN}/api`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBeLessThan(300);
  const set = response.headers.get("set-cookie") ?? "";
  const reply: Reply["body"] = await response.json();
  return { cookie: set.split(";")[0] ?? "", body: reply };
}

async function addPerson(username: string, root: string): Promise<Person> {
  const invite = await browserPost(createInvitation, {}, root);
  const { cookie, body } = await browserPost(register, {
    inviteToken: invite.body.token,
    username,
    displayName: username,
    password: PASSWORD,
  });
  return { cookie, actorId: body.account.actorId };
}

async function newProject(
  { cookie }: Person,
  visibility = "public",
): Promise<string> {
  const { body } = await browserPost(
    createProject,
    {
      title: `A ${visibility} project`,
      visibility,
      participationRules: "Cite sources.",
      permittedTools: ["search"],
      evidenceCriteria: "One primary source.",
    },
    cookie,
  );
  return body.project.id;
}

const WORKER: AccessAction[] = [
  "project.read",
  "record.read",
  "record.create",
  "record.revise",
  "revision.link",
  "task.claim",
];

async function newAgent(
  options: {
    actions?: AccessAction[];
    limits?: IssueAgentGrantInput["limits"];
    project?: string;
    agentId?: string;
  } = {},
): Promise<Agent> {
  const ownerActorId = alice.actorId;
  const agentId =
    options.agentId ??
    (await registerAgent(getWebSql(), { ownerActorId, displayName: "Scout" }))
      .agentId;
  const { token, grant } = await issueAgentGrant(getWebSql(), {
    ownerActorId,
    agentId,
    projectId: options.project ?? projectId,
    actions: options.actions ?? WORKER,
    expiresAt: new Date(Date.now() + 3_600_000),
    limits: options.limits,
  });
  return { token, agentId, grantId: grant.grantId };
}

const terms = (visibility = "public") => ({
  visibility,
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
});
const draft = (kind = "question", visibility = "public") => ({
  content: { kind, title: `A ${kind}`, body: "Body" },
  ...terms(visibility),
});

async function newQuestion(visibility = "public", project = projectId) {
  const body = draft("question", visibility);
  const reply = await post(createRecord, { id: project }, alice, body);
  expect(reply.status).toBe(201);
  return createRecordResponseSchema.parse(reply.body).revision;
}

const note = {
  inputs: "Inputs",
  method: "Method",
  output: "Output",
  uncertainty: "Some",
  failedConditions: "None",
  nextOpenQuestion: "Next?",
};

beforeEach(async () => {
  schema = `v1_api_${randomUUID().replaceAll("-", "")}`;
  fileRoot = await mkdtemp(join(tmpdir(), "fw-v1-"));
  await admin.unsafe(`create schema "${schema}"`);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("search_path", schema);
  vi.stubEnv("DATABASE_URL", scoped.toString());
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("FILE_ROOT", fileRoot);
  vi.stubEnv("MAX_UPLOAD_BYTES", "1000");
  vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
  vi.spyOn(console, "log").mockImplementation(() => {});
  await migrate(getWebSql(), await loadMigrations());
  await getWebSql()`insert into installation (id) values (${randomUUID()})`;
  const account = { username: "root.admin", password: PASSWORD };
  await bootstrapFirstAdmin(getWebSql(), { ...account, displayName: "Root" });
  const root = await browserPost(signIn, { ...account, label: "Test" });
  alice = await addPerson("alice", root.cookie);
  bob = await addPerson("bob", root.cookie);
  projectId = await newProject(alice);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWebSql();
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
  await rm(fileRoot, { recursive: true, force: true });
});

afterAll(() => admin.end({ timeout: 5 }));

describe("identity", () => {
  test("meta names the server to anyone", async () => {
    const [installation] = await getWebSql()`select id from installation`;
    expect(await get(getMeta, {}, null)).toMatchObject({
      status: 200,
      body: {
        installationId: installation?.id,
        protocolVersion: "1",
        supportedProtocolVersions: ["1"],
        capabilities: expect.arrayContaining(["changes", "reservations"]),
        authModes: ["session_cookie", "bearer_agent"],
      },
    });
  });

  test("a bad bearer token never falls back to the cookie", async () => {
    const agent = await newAgent();
    const id = projectId;
    expect((await get(getProject, { id }, agent)).status).toBe(200);
    await setAgentGrantPaused(getWebSql(), {
      ownerActorId: alice.actorId,
      grantId: agent.grantId,
      paused: true,
    });
    for (const authorization of [
      `Bearer ${agent.token}`,
      "Bearer fw_ag_nope",
      "bearer",
    ]) {
      const response = await send(getProject, { id }, alice, {
        headers: { authorization },
      });
      const { status, headers } = response;
      const body = await response.json();
      expect(refusal({ status, headers, body })).toEqual([401, "unauthorized"]);
    }
  });

  test("cookie writes must be same-origin, and writes need a caller", async () => {
    const params = { id: projectId };
    const write = (caller: Caller, headers = {}) =>
      post(createRecord, params, caller, draft(), headers);
    const origin = "https://evil.example";
    expect(refusal(await write(alice, { origin }))).toEqual([403, "forbidden"]);
    expect(refusal(await write(null))).toEqual([401, "unauthorized"]);
    expect((await write(await newAgent())).status).toBe(201);
  });
});

describe("records", () => {
  test("people and agents create, replay, list, and read", async () => {
    const agent = await newAgent();
    const params = { id: projectId };
    const key = { "idempotency-key": randomUUID() };
    const first = await post(createRecord, params, agent, draft(), key);
    expect(first.status).toBe(201);
    const { revision } = createRecordResponseSchema.parse(first.body);
    expect(revision.contributors).toMatchObject([
      { type: "agent", model: MODEL, actor: { actorId: agent.agentId } },
    ]);
    const again = await post(createRecord, params, agent, draft(), key);
    expect(again.status).toBe(200);
    expect(createRecordResponseSchema.parse(again.body)).toMatchObject({
      revision,
      replayed: true,
    });

    const gap = await post(createRecord, params, alice, {
      ...draft("gap"),
      links: [{ relation: "depends_on", to: revision.ref }],
    });
    expect(gap.status).toBe(201);
    const list = await get(listRecords, params, null, "?kind=gap&limit=5");
    expect(list.body.records).toMatchObject([
      { ref: gap.body.revision.ref, outgoingLinkCount: 1 },
    ]);
    const read = await get(getRecord, { id: revision.ref.recordId }, agent);
    expect(read.body.record).toMatchObject({ revision, revisionCount: 1 });
    expect(read.body.record.incomingLinks).toHaveLength(1);
    expect(read.headers.get("etag")).toBe(`"${revision.ref.revisionId}"`);
  });

  test("a stale edit conflicts, and a retried edit replays", async () => {
    const { ref } = await newQuestion();
    const params = { id: ref.recordId };
    const edit = { ...draft(), baseRevisionId: ref.revisionId };
    const key = { "idempotency-key": randomUUID() };
    const second = await post(revise, params, alice, edit, key);
    expect(second).toMatchObject({ status: 201, body: { replayed: false } });
    expect(await post(revise, params, alice, edit, key)).toMatchObject({
      status: 200,
      body: { revision: second.body.revision, replayed: true },
    });
    const currentRevision = second.body.revision.ref;
    const agent = await newAgent();
    const ifMatch = { "if-match": `"${ref.revisionId}"` };
    for (const [caller, body, headers] of [
      [alice, edit, {}],
      [agent, draft(), ifMatch],
    ] as const) {
      const stale = await post(revise, params, caller, body, headers);
      expect(stale.status).toBe(409);
      expect(versionConflictErrorSchema.parse(stale.body)).toMatchObject({
        currentRevision,
      });
    }
    const live = { "if-match": `"${currentRevision.revisionId}"` };
    expect((await post(revise, params, agent, draft(), live)).status).toBe(201);
    for (const [body, headers] of [
      [draft(), {}],
      [draft(), { "if-match": "*" }],
      [edit, live],
      [{ ...edit, projectId }, {}],
    ] as const) {
      const bad = await post(revise, params, alice, body, headers);
      expect(refusal(bad)).toEqual([422, "validation_failed"]);
    }
  });
});

test("an agent finds a project and carries a task to submission", async () => {
  const agent = await newAgent();
  const other = await newProject(alice);
  const params = { id: projectId };
  const { ref } = await newQuestion();

  const projects = await get(listProjects, {}, agent);
  expect(projects.body.projects).toMatchObject([{ id: projectId }]);
  expect((await get(listProjects, {}, alice)).body.projects).toHaveLength(2);
  expect((await get(getProject, { id: other }, agent)).status).toBe(404);
  expect((await get(getProject, params, agent)).body).toMatchObject({
    project: { policy: { participationRules: "Cite sources." } },
    questions: [{ ref }],
  });

  const proposal = await post(propose, params, agent, {
    targetRef: ref,
    proposalKind: "independent_repeat",
    title: "Repeat it",
    body: "Body",
    test: "Compare",
    costEstimate: "One hour",
    ...terms(),
  });
  expect(proposal).toMatchObject({
    status: 201,
    body: { links: [{ relation: "reproduces", to: ref }] },
  });

  const task = await post(createTask, params, agent, {
    title: "Repeat the run",
    baseRevisionRef: ref,
    proposalRef: proposal.body.revision.ref,
  });
  expect(task).toMatchObject({ status: 201, body: { taskState: "open" } });
  const { taskId } = task.body;
  const queue = await get(listTasks, params, agent, "?availability=claimable");
  expect(queue.body.tasks).toMatchObject([{ taskId }]);

  const run = (action: string, body: object, headers = {}) =>
    post(act, { id: taskId, action }, agent, body, headers);
  const claim = await run("claim", { leaseSeconds: 600 });
  expect(claim).toMatchObject({ status: 200, body: { taskState: "claimed" } });
  const { reservationId, generation } = claim.body.reservation;
  const held = { reservationId, expectedGeneration: generation };
  const rival = await post(act, { id: taskId, action: "claim" }, alice, {});
  expect(refusal(rival)).toEqual([409, "version_conflict"]);
  expect((await run("renew", { ...held, extendSeconds: 60 })).status).toBe(200);

  const saved = await run("checkpoint", { ...held, ...draft(), note });
  expect(saved).toMatchObject({
    status: 200,
    body: { accepted: true, taskState: "checkpointed" },
  });
  const work = {
    ...held,
    ...draft(),
    basedOnRevisionId: saved.body.revisionRef.revisionId,
  };
  const key = { "idempotency-key": randomUUID() };
  const submitted = await run("submit", work, key);
  expect(submitted).toMatchObject({
    status: 200,
    body: { taskState: "submitted", replayed: false },
  });
  expect((await run("submit", work, key)).body).toEqual({
    ...submitted.body,
    replayed: true,
  });
  const slots = await getWebSql()`
    select kind, state from agent_capacity_slots
    where grant_id = ${agent.grantId} and operation_id = ${key["idempotency-key"]}`;
  expect([...slots]).toEqual([{ kind: "submission", state: "released" }]);

  const late = await run("submit", work);
  expect(refusal(late, ["lateDraftRef"])).toEqual([409, "version_conflict"]);
  expect(late.body.lateDraftRef.recordId).not.toBe(ref.recordId);
  const detail = await get(getTask, { id: taskId }, agent);
  expect(detail.body.task).toMatchObject({
    state: "submitted",
    checkpoints: [{ note }],
    lateDrafts: [{ draftRef: late.body.lateDraftRef }],
  });
  expect(refusal(await run("explode", {}))).toEqual([404, "not_found"]);

  for (const caller of [agent, alice]) {
    const history = await get(listRevisions, { id: ref.recordId }, caller);
    const page = listRecordRevisionsResponseSchema.parse(history.body);
    expect(page.revisions).toHaveLength(3);
  }
});

test("a claim can be released or, once it lapses, expired", async () => {
  const { ref } = await newQuestion();
  const task = await post(createTask, { id: projectId }, alice, {
    title: "Short",
    baseRevisionRef: ref,
  });
  const run = (action: string, body: object) =>
    post(act, { id: task.body.taskId, action }, alice, body);
  const first = (await run("claim", {})).body.reservation;
  const { reservationId, generation: expectedGeneration } = first;
  expect(refusal(await run("expire", { reservationId }))).toEqual([
    409,
    "version_conflict",
  ]);
  const released = await run("release", { reservationId, expectedGeneration });
  expect(released.body).toMatchObject({ taskState: "open" });
  const second = (await run("claim", { leaseSeconds: 1 })).body.reservation;
  await new Promise((done) => setTimeout(done, 1100));
  const expired = await run("expire", { reservationId: second.reservationId });
  expect(expired).toMatchObject({ status: 200, body: { taskState: "open" } });
});

describe("changes", () => {
  test("pages in order and shows only what the viewer may read", async () => {
    const shown = [await newQuestion(), await newQuestion()];
    const hidden = await newQuestion("private");
    const params = { id: projectId };
    const agent = await newAgent();
    const readAll = async (caller: Caller) => {
      const changes: Reply["body"][] = [];
      let cursor = "";
      for (;;) {
        const query = `?limit=1${cursor && `&cursor=${cursor}`}`;
        const { status, body } = await get(listChanges, params, caller, query);
        expect(status).toBe(200);
        changes.push(...body.changes);
        cursor = body.pageInfo.nextCursor;
        if (!body.pageInfo.hasMore) return { changes, cursor };
      }
    };
    const all = [...shown, hidden].map(({ ref }) => ref);
    const refs = ({ changes }: Awaited<ReturnType<typeof readAll>>) =>
      changes.map(({ revisionRef }) => revisionRef);
    const full = await readAll(agent);
    expect(refs(full)).toEqual(all);
    expect(full.changes.map(({ seq }) => seq)).toEqual([1, 2, 3]);
    for (const caller of [null, bob]) {
      const partial = await readAll(caller);
      expect(refs(partial)).toEqual(all.slice(0, 2));
      expect(partial.cursor).toBe("3");
    }
    const blind = await newAgent({ actions: ["project.read"] });
    expect(refs(await readAll(blind))).toEqual([]);

    const { ref } = await newQuestion();
    const query = `?cursor=${full.cursor}`;
    const later = await get(listChanges, params, agent, query);
    expect(later.body.changes).toMatchObject([{ seq: 4, revisionRef: ref }]);
    const secret = { id: await newProject(alice, "private") };
    expect(refusal(await get(listChanges, secret, bob))).toEqual([
      404,
      "not_found",
    ]);
  });

  test("says how to recover from a cursor it cannot use", async () => {
    for (let i = 0; i < 4; i++) await newQuestion();
    const read = (query: string) =>
      get(listChanges, { id: projectId }, alice, query);
    const expectRecovery = async (cursor: string, status: number) => {
      const reply = await read(`?cursor=${cursor}`);
      expect(refusal(reply, ["recovery"])).toEqual([
        status,
        "validation_failed",
      ]);
      expect(reply.body.recovery).toEqual({ action: "resync", latestSeq: 4 });
    };
    await expectRecovery("nope", 400);
    await expectRecovery("99", 410);
    // As a retention job would, past the append-only triggers.
    await getWebSql().begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from project_changes
        where project_id = ${projectId} and seq <= 2`;
    });
    await expectRecovery("1", 410);
    expect((await read("?cursor=2")).body.changes).toHaveLength(2);
    expect((await read("?cursor=4")).body.changes).toEqual([]);
    expect(refusal(await read("?limit=0"))).toEqual([422, "validation_failed"]);
  });
});

test("methods, reviews, and corrections keep their rules", async () => {
  const agent = await newAgent();
  const params = { id: projectId };
  const method = {
    title: "Blind repeat",
    body: "Body",
    purpose: "Check drift",
    inputShape: "A run",
    preservedProperties: ["Order"],
    assumptions: ["Same clock"],
    failureConditions: ["Clock moves"],
    fieldNames: ["physics"],
    ...terms(),
  };
  const key = { "idempotency-key": randomUUID() };
  const publish = (caller: Caller, headers: Record<string, string> = key) =>
    post(publishMethod, params, caller, method, headers);
  const reader = await newAgent({ actions: ["project.read", "record.read"] });
  expect(refusal(await publish(reader))).toEqual([403, "forbidden"]);
  expect((await publish(agent)).status).toBe(201);
  expect(await publish(agent)).toMatchObject({
    status: 200,
    body: { replayed: true },
  });
  const aliceKey = { "idempotency-key": randomUUID() };
  expect((await publish(alice, aliceKey)).status).toBe(201);
  expect(await publish(alice, aliceKey)).toMatchObject({
    status: 200,
    body: { replayed: true },
  });
  const methods = await get(listMethods, params, agent);
  expect(methods.body.methods).toMatchObject([
    { title: "Blind repeat" },
    { title: "Blind repeat" },
  ]);

  const { ref } = await newQuestion();
  const review = await post(requestReview, params, agent, { subjectRef: ref });
  expect(review).toMatchObject({ status: 201, body: { state: "requested" } });
  const { reviewId } = review.body;
  const reviews = await get(listReviews, params, agent);
  expect(reviews.body.reviews).toMatchObject([{ reviewId }]);

  const decision = { subjectRevisionId: ref.revisionId, action: "accept" };
  const settle = (caller: Caller, body: object = decision) =>
    post(decide, { id: reviewId }, caller, body);
  expect(refusal(await settle(null))).toEqual([401, "unauthorized"]);
  for (const caller of [agent, alice, bob]) {
    expect(refusal(await settle(caller))).toEqual([403, "forbidden"]);
  }
  await upsertMembership(getWebSql(), {
    actorId: alice.actorId,
    projectId,
    targetActorId: bob.actorId,
    role: "reviewer",
  });
  const bad = await settle(bob, { ...decision, action: "nope" });
  expect(refusal(bad)).toEqual([422, "validation_failed"]);
  expect(bad.body.fieldIssues).toMatchObject([{ path: "action" }]);
  const started = await settle(bob, { ...decision, action: "begin" });
  expect(started.body).toMatchObject({ state: "in-progress" });
  expect((await settle(bob)).body).toMatchObject({ state: "approved" });

  const fix = { targetRef: ref, ...draft(), note: "Wrong unit" };
  const corrected = await post(correct, params, agent, fix);
  expect(corrected).toMatchObject({
    status: 201,
    body: { correctionRef: { recordId: ref.recordId }, replayed: false },
  });
});

describe("grants", () => {
  test("a token reaches only its own project and actions", async () => {
    const agent = await newAgent();
    const other = await newProject(alice, "private");
    // The same agent may use the other project, but not with this token.
    await newAgent({ project: other, agentId: agent.agentId });
    const { ref: foreign } = await newQuestion("private", other);
    const { ref } = await newQuestion();
    const write = (id: string, caller: Caller, body: object = draft()) =>
      post(createRecord, { id }, caller, body);
    expect(refusal(await write(other, agent))).toEqual([403, "forbidden"]);
    const edit = { ...draft(), baseRevisionId: foreign.revisionId };
    const edited = await post(revise, { id: foreign.recordId }, agent, edit);
    expect(refusal(edited)).toEqual([403, "forbidden"]);
    const links = [{ relation: "depends_on", to: foreign }];
    const linked = { ...draft(), links };
    expect(refusal(await write(projectId, agent, linked))).toEqual([
      403,
      "forbidden",
    ]);
    for (const route of [getRecord, listRevisions]) {
      const hidden = await get(route, { id: foreign.recordId }, agent);
      expect(refusal(hidden)).toEqual([404, "not_found"]);
    }
    const bridge = await write(projectId, alice, linked);
    const id = bridge.body.revision.ref.recordId;
    expect(
      (await get(getRecord, { id }, agent)).body.record.outgoingLinks,
    ).toEqual([]);

    // Another grant in the same project does not widen this one either.
    const reader = await newAgent({
      actions: ["project.read", "record.read"],
      agentId: agent.agentId,
    });
    expect(refusal(await write(projectId, reader))).toEqual([403, "forbidden"]);
    const task = { title: "T", baseRevisionRef: ref };
    const asked = await post(createTask, { id: projectId }, reader, task);
    expect(refusal(asked)).toEqual([403, "forbidden"]);
  });

  test("a grant's limits and a full review queue say when to retry", async () => {
    const tight = await newAgent({ limits: { maxRequestsPerHour: 1 } });
    const params = { id: projectId };
    expect((await get(listRecords, params, tight)).status).toBe(200);
    const spent = await get(listRecords, params, tight);
    expect(refusal(spent)).toEqual([429, "rate_limited"]);
    expect(spent.body.retryable).toBe(true);
    expect(Number(spent.headers.get("retry-after"))).toBeGreaterThan(0);

    await setProjectAutomationControls(getWebSql(), {
      actorId: alice.actorId,
      projectId,
      maxUnresolvedReviews: 1,
      retryAfterSeconds: 77,
    });
    const agent = await newAgent();
    const { ref: subjectRef } = await newQuestion();
    const ask = () => post(requestReview, params, agent, { subjectRef });
    expect((await ask()).status).toBe(201);
    const full = await ask();
    expect(refusal(full)).toEqual([503, "service_unavailable"]);
    expect(full.headers.get("retry-after")).toBe("77");
  });
});
