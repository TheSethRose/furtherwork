import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FetchLike, FurtherworkClient } from "@furtherwork/client";
import type { Id, RevisionRef } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import {
  checkProfileConnection,
  connectInMemoryClient,
  loadProfileConfig,
  resolveProfile,
} from "@furtherwork/mcp";
import postgres from "postgres";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import { POST as createInvitation } from "../../apps/web/app/api/admin/invitations/route";
import { POST as createProject } from "../../apps/web/app/api/projects/route";
import * as meta from "../../apps/web/app/api/v1/meta/route";
import * as changes from "../../apps/web/app/api/v1/projects/[id]/changes/route";
import * as corrections from "../../apps/web/app/api/v1/projects/[id]/corrections/route";
import * as methods from "../../apps/web/app/api/v1/projects/[id]/methods/route";
import * as proposals from "../../apps/web/app/api/v1/projects/[id]/proposals/route";
import * as records from "../../apps/web/app/api/v1/projects/[id]/records/route";
import * as reviews from "../../apps/web/app/api/v1/projects/[id]/reviews/route";
import * as project from "../../apps/web/app/api/v1/projects/[id]/route";
import * as tasks from "../../apps/web/app/api/v1/projects/[id]/tasks/route";
import * as projects from "../../apps/web/app/api/v1/projects/route";
import * as revisions from "../../apps/web/app/api/v1/records/[id]/revisions/route";
import * as record from "../../apps/web/app/api/v1/records/[id]/route";
import * as decide from "../../apps/web/app/api/v1/reviews/[id]/decide/route";
import * as search from "../../apps/web/app/api/v1/search/route";
import * as act from "../../apps/web/app/api/v1/tasks/[id]/[action]/route";
import * as task from "../../apps/web/app/api/v1/tasks/[id]/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  bootstrapFirstAdmin,
  upsertMembership,
} from "../../packages/core/src/access";
import {
  issueAgentGrant,
  registerAgent,
  rotateAgentCredential,
} from "../../packages/core/src/agents";
import { syncSearchIndexFromChanges } from "../../packages/core/src/search";

/**
 * 14.10: two MCP clients, two agents, and two owners finish one piece of work
 * through the saved record alone. Requests run the real `/api/v1` routes on a
 * disposable PostgreSQL schema.
 */

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });

// biome-ignore lint/suspicious/noExplicitAny: each route types its own params.
type Handler = (request: Request, context: any) => Promise<Response>;
const ROUTES: [string, { GET?: Handler; POST?: Handler }][] = [
  ["meta", meta],
  ["search", search],
  ["projects", projects],
  ["projects/:id", project],
  ["projects/:id/changes", changes],
  ["projects/:id/corrections", corrections],
  ["projects/:id/methods", methods],
  ["projects/:id/proposals", proposals],
  ["projects/:id/records", records],
  ["projects/:id/reviews", reviews],
  ["projects/:id/tasks", tasks],
  ["records/:id", record],
  ["records/:id/revisions", revisions],
  ["reviews/:id/decide", decide],
  ["tasks/:id", task],
  ["tasks/:id/:action", act],
];
const MATCHERS = ROUTES.map(([path, handlers]) => ({
  handlers,
  pattern: new RegExp(`^/api/v1/${path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`),
}));

/** Sends client requests straight to the route files. */
const routeFetch: FetchLike = async (input, init) => {
  const { pathname } = new URL(input);
  const request = new Request(input, init);
  for (const { handlers, pattern } of MATCHERS) {
    const match = pattern.exec(pathname);
    const handler = handlers[request.method as "GET" | "POST"];
    if (!match || !handler) continue;
    return handler(request, { params: Promise.resolve({ ...match.groups }) });
  }
  return new Response(null, { status: 404 });
};

interface Person {
  cookie: string;
  actorId: Id;
}

let schema: string;
let dir: string;
let projectId: Id;
let alice: Person;
let carol: Person;
let reviewer: Person;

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
  // biome-ignore lint/suspicious/noExplicitAny: setup replies are not under test.
  const reply: any = await response.json();
  return {
    cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
    body: reply,
  };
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

/** The public client, as a signed-in browser would use the API. */
const asPerson = ({ cookie }: Person) =>
  new FurtherworkClient({
    baseUrl: ORIGIN,
    fetchImpl: (input, init) =>
      routeFetch(input, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          origin: ORIGIN,
          cookie,
        },
      }),
  });

async function newAgent(owner: Person, displayName: string) {
  const ownerActorId = owner.actorId;
  const { agentId } = await registerAgent(getWebSql(), {
    ownerActorId,
    displayName,
  });
  const { token, grant } = await issueAgentGrant(getWebSql(), {
    ownerActorId,
    agentId,
    projectId,
    actions: [
      "project.read",
      "record.read",
      "record.create",
      "record.revise",
      "revision.link",
      "task.claim",
    ],
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return { agentId, token, grantId: grant.grantId };
}

async function openClient(
  configPath: string,
  profileName: string,
  env: Record<string, string> = {},
) {
  const config = await loadProfileConfig({ path: configPath });
  const profile = await resolveProfile(config, { profile: profileName, env });
  const client = await connectInMemoryClient(
    { profile, fetchImpl: routeFetch },
    `${profileName}-client`,
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = JSON.stringify(result);
    if (profile.token) expect(text).not.toContain(profile.token);
    // biome-ignore lint/suspicious/noExplicitAny: tool bodies are asserted, not typed.
    return result.structuredContent as any;
  };
  return { call, profile, close: () => client.close() };
}

const terms = {
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
};
const attempt = (outcome: string, body: string) => ({
  kind: "attempt",
  title: "Union of overlapping intervals",
  body,
  details: { outcome },
});

beforeEach(async () => {
  schema = `mcp_${randomUUID().replaceAll("-", "")}`;
  dir = await mkdtemp(join(tmpdir(), "fw-handoff-"));
  await admin.unsafe(`create schema "${schema}"`);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("search_path", schema);
  vi.stubEnv("DATABASE_URL", scoped.toString());
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("FILE_ROOT", dir);
  vi.stubEnv("MAX_UPLOAD_BYTES", "1000");
  vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
  vi.spyOn(console, "log").mockImplementation(() => {});
  await migrate(getWebSql(), await loadMigrations());
  await getWebSql()`insert into installation (id) values (${randomUUID()})`;
  const account = { username: "root.admin", password: PASSWORD };
  await bootstrapFirstAdmin(getWebSql(), { ...account, displayName: "Root" });
  const root = await browserPost(signIn, { ...account, label: "Test" });
  alice = await addPerson("alice", root.cookie);
  carol = await addPerson("carol", root.cookie);
  reviewer = await addPerson("reviewer", root.cookie);
  const created = await browserPost(
    createProject,
    {
      title: "Intervals",
      visibility: "public",
      participationRules: "Cite sources.",
      permittedTools: ["search"],
      evidenceCriteria: "A worked example.",
    },
    alice.cookie,
  );
  projectId = created.body.project.id;
  for (const [person, role] of [
    [carol, "member"],
    [reviewer, "reviewer"],
  ] as const) {
    await upsertMembership(getWebSql(), {
      actorId: alice.actorId,
      projectId,
      targetActorId: person.actorId,
      role,
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWebSql();
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => admin.end({ timeout: 5 }));

test("a second client finishes from the saved record, and only a person approves it", async () => {
  const human = asPerson(alice);
  const question = await human.createRecord(projectId, {
    ...terms,
    content: {
      kind: "question",
      title: "How long is the union of overlapping intervals?",
      body: "Summing the lengths counts the overlap twice.",
    },
  });
  const questionRef = question.revision.ref;
  const failed = await human.createRecord(projectId, {
    ...terms,
    content: attempt("failed", "Adding the lengths gave 9, not 7."),
    links: [{ relation: "depends_on", to: questionRef }],
  });
  const { taskId } = await human.createTask(projectId, {
    title: "Measure the union",
    baseRevisionRef: failed.revision.ref,
  });

  const first = await newAgent(alice, "First agent");
  const second = await newAgent(carol, "Second agent");
  await writeFile(join(dir, "first.token"), `${first.token}\n`, {
    mode: 0o600,
  });
  const configPath = join(dir, "profiles.json");
  await writeFile(
    configPath,
    JSON.stringify({
      profiles: {
        first: {
          baseUrl: ORIGIN,
          tokenFile: "first.token",
          agentModel: "model-one",
          projectId,
        },
        second: {
          baseUrl: ORIGIN,
          tokenEnv: "SECOND_TOKEN",
          agentModel: "model-two",
          projectId,
        },
      },
    }),
  );
  await syncSearchIndexFromChanges(getWebSql());

  // Client 1 finds work that nobody holds, proposes an approach, and starts.
  const one = await openClient(configPath, "first");
  const found = await one.call("fw_search", {
    purpose: "union of overlapping intervals",
  });
  expect(found.sources).toContainEqual(questionRef);
  const queue = await one.call("fw_list_tasks", { availability: "claimable" });
  expect(queue.data.tasks).toMatchObject([
    { taskId, state: "open", latestReservation: null },
  ]);
  const proposal = await one.call("fw_propose_work", {
    expectedProfile: "first",
    targetRef: questionRef,
    proposalKind: "general",
    title: "Merge before measuring",
    body: "Sort the intervals, merge overlaps, then add the lengths.",
    test: "Compare with a set of whole numbers.",
    costEstimate: "One session.",
    ...terms,
  });
  expect(proposal.data.links).toMatchObject([{ to: questionRef }]);

  const refused = await one.call("fw_claim_task", {
    taskId,
    expectedProfile: "second",
  });
  expect(refused.error.code).toBe("profile_mismatch");
  const claim = await one.call("fw_claim_task", { taskId, leaseSeconds: 5 });
  const firstHold = {
    taskId,
    reservationId: claim.data.reservation.reservationId,
    expectedGeneration: 1,
  };
  const note = {
    inputs: "The question revision.",
    method: "Sort, merge, add.",
    output: "Merging works for two intervals.",
    uncertainty: "Not checked with nested intervals.",
    failedConditions: "Adding lengths without merging gives 9, not 7.",
    nextOpenQuestion: "Does it hold when one interval contains another?",
  };
  const checkpoint = await one.call("fw_checkpoint_task", {
    ...firstHold,
    content: attempt("inconclusive", "Two intervals merge correctly."),
    ...terms,
    note,
  });
  const checkpointRef: RevisionRef = checkpoint.data.revisionRef;
  const cursor = (await one.call("fw_list_changes")).data.pageInfo.nextCursor;
  await one.close();

  // Client 2 has its own credential and knows only the project. The first
  // client left without releasing, so the claim must lapse before it is free.
  const two = await openClient(configPath, "second", {
    SECOND_TOKEN: second.token,
  });
  const info = await two.call("fw_server_info");
  expect(info.data).toMatchObject({ profile: "second", authenticated: true });
  await vi.waitFor(
    async () => {
      const open = await two.call("fw_list_tasks", {
        availability: "claimable",
      });
      expect(open.data.tasks).toHaveLength(1);
    },
    { timeout: 15_000, interval: 250 },
  );
  const saved = await two.call("fw_get_task", { taskId });
  expect(saved.data.task).toMatchObject({
    state: "checkpointed",
    checkpoints: [{ revisionRef: checkpointRef, note }],
  });
  expect(saved.sources).toContainEqual(checkpointRef);
  expect(saved.uncertainty).toContain(note.uncertainty);
  const draft = await two.call("fw_get_revision_history", {
    recordId: checkpointRef.recordId,
    revisionId: checkpointRef.revisionId,
  });
  expect(draft.data.revision.content.body).toBe(
    "Two intervals merge correctly.",
  );

  const resumed = await two.call("fw_claim_task", { taskId });
  expect(resumed.data.reservation).toMatchObject({
    generation: 2,
    claimantId: second.agentId,
    checkpointRevisionId: checkpointRef.revisionId,
  });

  // The first client comes back late. Its draft is kept, not submitted.
  const back = await openClient(configPath, "first");
  const late = await back.call("fw_submit_task", {
    ...firstHold,
    content: attempt("succeeded", "A late draft."),
    ...terms,
    basedOnRevisionId: checkpointRef.revisionId,
  });
  expect(late.error).toMatchObject({
    code: "version_conflict",
    lateDraftRef: { recordId: expect.any(String) },
  });

  const submitted = await two.call("fw_submit_task", {
    taskId,
    reservationId: resumed.data.reservation.reservationId,
    expectedGeneration: 2,
    content: attempt("succeeded", "Nested intervals merge correctly too."),
    ...terms,
    basedOnRevisionId: checkpointRef.revisionId,
  });
  expect(submitted.data).toMatchObject({
    accepted: true,
    taskState: "submitted",
  });
  const subjectRef: RevisionRef = submitted.data.revisionRef;
  const requested = await two.call("fw_request_review", { subjectRef, taskId });
  expect(requested.data.state).toBe("requested");
  const { reviewId } = requested.data;

  const history = await two.call("fw_list_changes", { cursor });
  expect(history.sources).toContainEqual(subjectRef);
  const finished = await two.call("fw_get_record", {
    recordId: subjectRef.recordId,
  });
  expect(finished.data.record.revision).toMatchObject({
    ref: subjectRef,
    parents: [checkpointRef],
    contributors: [{ type: "agent", model: "model-two" }],
  });

  // Neither agent has a tool to decide the review, and the API refuses both.
  const approve = {
    subjectRevisionId: subjectRef.revisionId,
    action: "accept",
  };
  for (const [client, { token }] of [
    [back, first],
    [two, second],
  ] as const) {
    const decision = await client.call("fw_decide_review", {
      reviewId,
      ...approve,
    });
    expect(decision.error.code).toBe("unsupported_tool");
    await expect(
      new FurtherworkClient({
        baseUrl: ORIGIN,
        token,
        fetchImpl: routeFetch,
      }).decideReview(reviewId, approve),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  }
  // The person who owns the submitting agent is not independent.
  await expect(
    asPerson(carol).decideReview(reviewId, approve),
  ).rejects.toMatchObject({ status: 403 });
  const pending = await two.call("fw_list_reviews");
  expect(pending.data.reviews).toMatchObject([
    { reviewId, state: "requested" },
  ]);

  const independent = asPerson(reviewer);
  await independent.decideReview(reviewId, { ...approve, action: "begin" });
  expect(await independent.decideReview(reviewId, approve)).toMatchObject({
    state: "approved",
  });
  const decided = await two.call("fw_list_reviews", { state: "approved" });
  expect(decided.data.reviews).toMatchObject([{ reviewId }]);

  const logged = JSON.stringify(vi.mocked(console.log).mock.calls);
  expect(logged).not.toContain(first.token);
  expect(logged).not.toContain(second.token);
  await back.close();
  await two.close();
}, 60_000);

test("every other write tool works on the real routes, and a rotated credential replaces the old one", async () => {
  const agent = await newAgent(alice, "Agent");
  const configPath = join(dir, "profiles.json");
  await writeFile(
    configPath,
    JSON.stringify({
      profiles: { lab: { baseUrl: ORIGIN, tokenEnv: "TOKEN", projectId } },
    }),
  );
  const { call, profile, close } = await openClient(configPath, "lab", {
    TOKEN: agent.token,
  });
  const created = await call("fw_create_record", {
    content: { kind: "assumption", title: "Clocks agree", body: "Body" },
    ...terms,
  });
  const targetRef: RevisionRef = created.data.revision.ref;
  const dispute = { targetRef, ...terms };
  const challenged = await call("fw_challenge_or_correct", {
    ...dispute,
    mode: "challenge",
    content: {
      kind: "evidence",
      title: "Clocks drift",
      body: "Body",
      details: { basis: "observation", limitations: ["One clock"] },
    },
  });
  expect(challenged.uncertainty).toEqual(["One clock"]);
  const corrected = await call("fw_challenge_or_correct", {
    ...dispute,
    mode: "correct",
    content: { kind: "assumption", title: "Clocks nearly agree", body: "Body" },
    note: "Too strong.",
  });
  expect(corrected.data.correctionRef.recordId).toBe(targetRef.recordId);
  const read = await call("fw_get_record", { recordId: targetRef.recordId });
  expect(read.data.record).toMatchObject({ revisionCount: 2 });

  const published = await call("fw_publish_method", {
    title: "Blind repeat",
    body: "Body",
    purpose: "Check drift",
    inputShape: "A run",
    preservedProperties: ["Order"],
    assumptions: ["Same clock"],
    failureConditions: ["Clock moves"],
    fieldNames: ["physics"],
    ...terms,
  });
  expect(published.error).toBeUndefined();
  const listed = await call("fw_list_methods");
  expect(listed.data.methods).toMatchObject([{ title: "Blind repeat" }]);
  expect(listed.uncertainty).toContain("Clock moves");

  const made = await call("fw_create_task", {
    title: "Repeat it",
    baseRevisionRef: targetRef,
    estimatedMinutes: 30,
  });
  const { taskId } = made.data;
  const claim = await call("fw_claim_task", { taskId, leaseSeconds: 600 });
  const held = {
    taskId,
    reservationId: claim.data.reservation.reservationId,
    expectedGeneration: claim.data.reservation.generation,
  };
  const renewed = await call("fw_renew_task", { ...held, extendSeconds: 900 });
  expect(Date.parse(renewed.data.reservation.expiresAt)).toBeGreaterThan(
    Date.parse(claim.data.reservation.expiresAt),
  );
  const released = await call("fw_release_task", held);
  expect(released.data.taskState).toBe("open");

  const projectsSeen = await call("fw_list_projects");
  expect(projectsSeen.data.projects).toMatchObject([{ id: projectId }]);
  const seen = await call("fw_get_project");
  expect(seen.data.project.policy.participationRules).toBe("Cite sources.");
  const kinds = await call("fw_list_records", { kind: "evidence" });
  expect(kinds.data.records).toHaveLength(1);
  const resync = await call("fw_list_changes", { cursor: "999" });
  expect(resync.error.recovery).toMatchObject({ action: "resync" });

  const options = { fetchImpl: routeFetch };
  expect(await checkProfileConnection(profile, options)).toMatchObject({
    ok: true,
    authenticated: true,
  });
  const rotated = await rotateAgentCredential(getWebSql(), {
    ownerActorId: alice.actorId,
    grantId: agent.grantId,
  });
  expect(await checkProfileConnection(profile, options)).toMatchObject({
    ok: false,
    code: "unauthorized",
  });
  expect((await call("fw_list_projects")).error.code).toBe("unauthorized");
  await close();
  const renewedClient = await openClient(configPath, "lab", {
    TOKEN: rotated.token,
  });
  expect((await renewedClient.call("fw_list_projects")).error).toBeUndefined();
  await renewedClient.close();
}, 60_000);
