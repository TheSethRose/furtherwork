import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FetchLike,
  FurtherworkClient,
  type RecordDetail,
} from "@furtherwork/client";
import type { Id, RevisionRef } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import {
  connectInMemoryClient,
  loadProfileConfig,
  resolveProfile,
} from "@furtherwork/mcp";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import { POST as createInvitation } from "../../apps/web/app/api/admin/invitations/route";
import * as conclusionMove from "../../apps/web/app/api/conclusions/[conclusionId]/transition/route";
import * as attachments from "../../apps/web/app/api/projects/[projectId]/attachments/route";
import * as projectConclusions from "../../apps/web/app/api/projects/[projectId]/conclusions/route";
import * as browserProject from "../../apps/web/app/api/projects/[projectId]/route";
import { POST as createProject } from "../../apps/web/app/api/projects/route";
import * as browserRecord from "../../apps/web/app/api/records/[recordId]/route";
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
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  bootstrapFirstAdmin,
  upsertMembership,
} from "../../packages/core/src/access";
import { issueAgentGrant, registerAgent } from "../../packages/core/src/agents";
import {
  exportProjectBundle,
  importProjectBundle,
} from "../../packages/core/src/bundles";
import {
  listConclusionImpacts,
  rebuildDerivedConclusionStatuses,
  resolveCorrectionImpact,
} from "../../packages/core/src/corrections";
import {
  getMethodDetail,
  type RecordMethodTransferInput,
  recordMethodTransfer,
} from "../../packages/core/src/methods";
import {
  searchResearch,
  syncSearchIndexFromChanges,
} from "../../packages/core/src/search";
import { LocalAttachmentStore } from "../../packages/core/src/storage/local";
import {
  CycleReporter,
  type FullCycleReport,
  type MatrixViewer,
  PERMISSIONS_MATRIX,
  REPORT_PATH,
  REQUIREMENTS,
  type RequirementId,
} from "../../scripts/verify/full-cycle";

/**
 * Package 16: the whole research cycle across two installations. The tests run
 * in order and each continues from the state the last one left.
 */

type Interval = [number, number];
interface Fixture {
  formatVersion: number;
  projects: { key: string; title: string; visibility: "public" | "private" }[];
  records: { key: string; kind: string; title: string; body: string }[];
  checks: {
    record: string;
    intervals: Interval[];
    expectedUnion: number;
    expectedSum: number;
  }[];
}

const fixture = JSON.parse(
  await readFile(
    new URL("../../fixtures/handoff/scenario.json", import.meta.url),
    "utf8",
  ),
) as Fixture;

function must<Value>(value: Value | null | undefined, what: string): Value {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
}
const checkFor = (key: string) =>
  must(
    fixture.checks.find((item) => item.record === key),
    key,
  );
/** Fixture text, with any details the test adds. */
function content(key: string, details?: object) {
  const { kind, title, body } = must(
    fixture.records.find((item) => item.key === key),
    key,
  );
  return { kind, title, body, ...(details && { details }) };
}
/** Computed here, so a reproduction never just repeats the stored number. */
function unionLength(intervals: Interval[]): number {
  let total = 0;
  let reached = Number.NEGATIVE_INFINITY;
  for (const [start, end] of intervals.toSorted((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, reached));
    reached = Math.max(reached, end);
  }
  return total;
}

// Two installations, reached only through the real route handlers

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const reporter = new CycleReporter("integration", [
  "16.01",
  "16.02",
  "16.03",
  "16.04",
  "16.05",
  "16.06",
  "16.08",
  "16.09",
]);

// biome-ignore lint/suspicious/noExplicitAny: each route types its own params.
type Handler = (request: Request, context: any) => Promise<Response>;
const ROUTES: [string, { GET?: Handler; POST?: Handler }][] = [
  ["v1/meta", meta],
  ["v1/search", search],
  ["v1/projects", projects],
  ["v1/projects/:id", project],
  ["v1/projects/:id/changes", changes],
  ["v1/projects/:id/corrections", corrections],
  ["v1/projects/:id/methods", methods],
  ["v1/projects/:id/proposals", proposals],
  ["v1/projects/:id/records", records],
  ["v1/projects/:id/reviews", reviews],
  ["v1/projects/:id/tasks", tasks],
  ["v1/records/:id", record],
  ["v1/records/:id/revisions", revisions],
  ["v1/reviews/:id/decide", decide],
  ["projects/:projectId", browserProject],
  ["records/:recordId", browserRecord],
  ["projects/:projectId/attachments", attachments],
  ["projects/:projectId/conclusions", projectConclusions],
  ["conclusions/:conclusionId/transition", conclusionMove],
];
const MATCHERS = ROUTES.map(([path, handlers]) => ({
  handlers,
  pattern: new RegExp(`^/api/${path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`),
}));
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

interface Installation {
  id: Id;
  schema: string;
  applicationName: string;
  url: string;
  files: string;
  secret: string;
}
interface Person {
  cookie: string;
  actorId: Id;
}

function describeInstallation(name: string, root: string): Installation {
  const schema = `cycle_${name}_${randomUUID().replaceAll("-", "")}`;
  const applicationName = `cycle-${name}-${randomUUID()}`;
  const url = new URL(databaseUrl);
  url.searchParams.set("search_path", schema);
  url.searchParams.set("application_name", applicationName);
  return {
    id: randomUUID(),
    schema,
    applicationName,
    url: url.toString(),
    files: join(root, `files-${name}`),
    secret: randomUUID() + randomUUID(),
  };
}

/** Points the routes at one installation, as its own server process would be. */
function use({ url, files, secret }: Installation) {
  vi.stubEnv("DATABASE_URL", url);
  vi.stubEnv("FILE_ROOT", files);
  vi.stubEnv("SESSION_SECRET", secret);
}

async function install(
  installation: Installation,
  usernames: readonly string[],
): Promise<Record<string, Person>> {
  await admin.unsafe(`create schema "${installation.schema}"`);
  use(installation);
  await migrate(getWebSql(), await loadMigrations());
  await getWebSql()`insert into installation (id) values (${installation.id})`;
  const account = { username: "root.admin", password: PASSWORD };
  await bootstrapFirstAdmin(getWebSql(), { ...account, displayName: "Root" });
  const root = await browserPost(signIn, { ...account, label: "Test" });
  const people: Record<string, Person> = {};
  for (const username of usernames) {
    const invite = await browserPost(createInvitation, {}, root.cookie);
    const { cookie, body } = await browserPost(register, {
      inviteToken: invite.body.token,
      username,
      displayName: username,
      password: PASSWORD,
    });
    people[username] = { cookie, actorId: body.account.actorId };
  }
  return people;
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
  // biome-ignore lint/suspicious/noExplicitAny: setup replies are not under test.
  const reply: any = await response.json();
  return {
    cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
    body: reply,
  };
}

const withCookie =
  (cookie: string): FetchLike =>
  (input, init) =>
    routeFetch(input, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        origin: ORIGIN,
        cookie,
      },
    });
const asPerson = ({ cookie }: Person) =>
  new FurtherworkClient({ baseUrl: ORIGIN, fetchImpl: withCookie(cookie) });

/** The browser-only routes that the typed client does not cover. */
async function browserCall(person: Person, path: string, init: RequestInit) {
  const response = await withCookie(person.cookie)(`${ORIGIN}${path}`, init);
  // biome-ignore lint/suspicious/noExplicitAny: bodies are asserted, not typed.
  return { status: response.status, body: (await response.json()) as any };
}

async function newProject(
  owner: Person,
  key: string,
  members: [Person, "member" | "reviewer"][],
): Promise<Id> {
  const { title, visibility } = must(
    fixture.projects.find((item) => item.key === key),
    key,
  );
  const created = await browserPost(
    createProject,
    {
      title,
      visibility,
      participationRules: "Cite the exact revision you used.",
      permittedTools: ["search"],
      evidenceCriteria: "A worked example anyone can recompute.",
    },
    owner.cookie,
  );
  const projectId: Id = created.body.project.id;
  for (const [{ actorId: targetActorId }, role] of members)
    await upsertMembership(getWebSql(), {
      actorId: owner.actorId,
      projectId,
      targetActorId,
      role,
    });
  return projectId;
}

const termsFor = (visibility: "public" | "private") => ({
  visibility,
  reuseTerms: { type: "license", spdxId: "CC-BY-4.0" } as const,
  provenance: { sources: [] },
});
const open = termsFor("public");
const on = (...refs: RevisionRef[]) =>
  refs.map((to) => ({ relation: "depends_on" as const, to }));

/** Writes one record as a person and returns its exact revision. */
async function add(
  person: Person,
  projectId: Id,
  body: object,
  links: object[] = [],
  extra: object = open,
): Promise<RevisionRef> {
  const { revision } = await asPerson(person).createRecord(projectId, {
    ...extra,
    content: body,
    links,
  });
  return revision.ref;
}

async function approve(
  requester: Person,
  reviewer: Person,
  projectId: Id,
  subjectRef: RevisionRef,
): Promise<Id> {
  const requested = await asPerson(requester).requestReview(projectId, {
    subjectRef,
  });
  const reviewId = requested.reviewId as Id;
  await decideAs(reviewer, reviewId, subjectRef, "begin");
  expect(
    await decideAs(reviewer, reviewId, subjectRef, "accept"),
  ).toMatchObject({ state: "approved" });
  return reviewId;
}
const decideAs = (
  person: Person,
  reviewId: Id,
  { revisionId: subjectRevisionId }: RevisionRef,
  action: string,
  note?: string,
) =>
  asPerson(person).decideReview(reviewId, {
    subjectRevisionId,
    action,
    ...(note && { note }),
  });

/** Imported records need their origin, which only the browser route accepts. */
async function readRef(person: Person, { originId, recordId }: RevisionRef) {
  const read = await browserCall(
    person,
    `/api/records/${recordId}?originId=${originId}`,
    { method: "GET" },
  );
  expect(read.status).toBe(200);
  return read.body.record as RecordDetail;
}

const moveConclusion = (person: Person, conclusionId: Id, body: object) =>
  browserCall(person, `/api/conclusions/${conclusionId}/transition`, {
    method: "POST",
    body: JSON.stringify({ operationId: randomUUID(), ...body }),
  });
/** Records a conclusion and sends it for review. */
async function propose(
  person: Person,
  projectId: Id,
  subjectRef: RevisionRef,
  questionRef?: RevisionRef,
): Promise<Id> {
  const created = await browserCall(
    person,
    `/api/projects/${projectId}/conclusions`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: randomUUID(),
        subjectRef,
        questionRef,
      }),
    },
  );
  expect(created).toMatchObject({ status: 201, body: { state: "draft" } });
  const { conclusionId } = created.body;
  expect(
    await moveConclusion(person, conclusionId, { action: "submit-for-review" }),
  ).toMatchObject({ status: 200, body: { state: "under-review" } });
  return conclusionId;
}
const acceptConclusion = (person: Person, conclusionId: Id, reviewId: Id) =>
  moveConclusion(person, conclusionId, { action: "accept", reviewId });

async function statesOf(...ids: Id[]): Promise<(string | undefined)[]> {
  const rows = await getWebSql()<{ id: Id; state: string }[]>`
    select id, state from conclusions where id = any(${ids}::uuid[])`;
  return ids.map((id) => rows.find((row) => row.id === id)?.state);
}

async function newAgent(owner: Person, displayName: string, scope: Id[]) {
  const ownerActorId = owner.actorId;
  const { agentId } = await registerAgent(getWebSql(), {
    ownerActorId,
    displayName,
  });
  const tokens: string[] = [];
  for (const projectId of scope) {
    const { token } = await issueAgentGrant(getWebSql(), {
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
    tokens.push(token);
  }
  return { agentId, tokens };
}

/** A separate MCP client with its own config file and credential. */
async function openClient(
  name: string,
  token: string,
  projectId: Id,
  agentModel: string,
) {
  const path = join(await mkdtemp(join(root, `${name}-`)), "profiles.json");
  await writeFile(
    path,
    JSON.stringify({
      profiles: {
        [name]: { baseUrl: ORIGIN, tokenEnv: "TOKEN", agentModel, projectId },
      },
    }),
  );
  const profile = await resolveProfile(await loadProfileConfig({ path }), {
    profile: name,
    env: { TOKEN: token },
  });
  const client = await connectInMemoryClient(
    { profile, fetchImpl: routeFetch },
    `${name}-client`,
  );
  return {
    close: () => client.close(),
    async call(tool: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name: tool, arguments: args });
      expect(JSON.stringify(result)).not.toContain(token);
      // biome-ignore lint/suspicious/noExplicitAny: tool bodies are asserted, not typed.
      return result.structuredContent as any;
    },
  };
}

// Network guard: PostgreSQL on loopback is the only connection allowed

const externalHosts: string[] = [];
function guardNetwork() {
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = Object(first) as { host?: string; path?: string };
    const host = typeof args[1] === "string" ? args[1] : options.host;
    if (
      host &&
      !options.path &&
      !["127.0.0.1", "localhost", "::1"].includes(host)
    ) {
      externalHosts.push(host);
      throw new Error(`External network call to ${host}`);
    }
    return connect.apply(this, args);
  } as typeof Socket.prototype.connect);
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    externalHosts.push(String(input instanceof Request ? input.url : input));
    throw new Error("Unexpected network fetch");
  });
}

// State carried through the cycle

let root: string;
let a: Installation;
let b: Installation;
let alice: Person;
let dana: Person;
let erin: Person;
let rowan: Person;
let outsider: Person;
let kim: Person;
let lee: Person;
let mo: Person;
let time: Id;
let distance: Id;
let roster: Id;
let agentOne: Awaited<ReturnType<typeof newAgent>>;
let agentTwo: Awaited<ReturnType<typeof newAgent>>;
let bundleDir: string;
const refs: Record<string, RevisionRef> = {};
const ref = (key: string) => must(refs[key], `revision of ${key}`);

const INPUT_FILE = "intervals.json";
const inputBytes = JSON.stringify(checkFor("result-time").intervals);

const check = <Result>(
  id: RequirementId,
  name: string,
  work: () => Promise<Result> | Result,
) => reporter.check(id, name, work);

const connectionsOf = async ({ applicationName }: Installation) => {
  const [row] = await admin<{ count: number }[]>`
    select count(*)::int as count from pg_stat_activity
    where application_name = ${applicationName}`;
  return row?.count;
};
async function expectSourceOffline() {
  expect(await connectionsOf(a)).toBe(0);
  const schemas = await admin`
    select from information_schema.schemata where schema_name = ${a.schema}`;
  expect(schemas).toHaveLength(0);
}

beforeAll(async () => {
  // Clears this suite's older evidence, so a crash cannot leave a stale pass.
  await reporter.write();
  root = await mkdtemp(join(tmpdir(), "fw-cycle-"));
  a = describeInstallation("a", root);
  b = describeInstallation("b", root);
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("MAX_UPLOAD_BYTES", "10000");
  vi.spyOn(console, "log").mockImplementation(() => {});
  guardNetwork();
});

afterAll(async () => {
  await closeWebSql();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const name of [a.schema, `${a.schema}_off`, b.schema])
    await admin.unsafe(`drop schema if exists "${name}" cascade`);
  await admin.end({ timeout: 5 });
  await rm(root, { recursive: true, force: true });
  await reporter.write();
});

test("16.01 two isolated installations with separate owners, reviewers, and agents", async () => {
  await check(
    "16.01",
    "installations share no identity, data, or files",
    async () => {
      const onA = await install(a, [
        "alice",
        "dana",
        "erin",
        "rowan",
        "outsider",
      ]);
      alice = must(onA.alice, "alice");
      dana = must(onA.dana, "dana");
      erin = must(onA.erin, "erin");
      rowan = must(onA.rowan, "rowan");
      outsider = must(onA.outsider, "outsider");
      const onB = await install(b, ["kim", "lee", "mona"]);
      kim = must(onB.kim, "kim");
      lee = must(onB.lee, "lee");
      mo = must(onB.mona, "mona");
      const idOn = async (installation: Installation) => {
        use(installation);
        const client = new FurtherworkClient({
          baseUrl: ORIGIN,
          fetchImpl: routeFetch,
        });
        return (await client.getMeta()).installationId;
      };
      expect(await idOn(a)).toBe(a.id);
      expect(await idOn(b)).toBe(b.id);
      expect(a.id).not.toBe(b.id);
      expect(a.files).not.toBe(b.files);
      expect(await connectionsOf(a)).toBeGreaterThan(0);
      // B knows nothing about a person who signed in on A.
      use(b);
      const strayed = await browserCall(
        alice,
        `/api/projects/${randomUUID()}/conclusions`,
        { method: "POST", body: "{}" },
      );
      expect(strayed.status).toBe(401);
    },
  );
  await check(
    "16.01",
    "public and private projects have separate owners",
    async () => {
      use(a);
      time = await newProject(alice, "time", [
        [dana, "member"],
        [rowan, "reviewer"],
      ]);
      distance = await newProject(dana, "distance", [[rowan, "reviewer"]]);
      roster = await newProject(erin, "roster", [[dana, "member"]]);
      const owners = await getWebSql()<{ id: Id; actorId: Id }[]>`
      select project_id as id, actor_id as "actorId" from memberships
      where role = 'owner'`;
      expect(new Map(owners.map(({ id, actorId }) => [id, actorId]))).toEqual(
        new Map([
          [time, alice.actorId],
          [distance, dana.actorId],
          [roster, erin.actorId],
        ]),
      );
    },
  );
  await check(
    "16.01",
    "two MCP clients use different agents and credentials",
    async () => {
      agentOne = await newAgent(alice, "First agent", [time]);
      agentTwo = await newAgent(dana, "Second agent", [time, distance]);
      const ids: Id[] = [];
      for (const [name, agent] of [
        ["one", agentOne],
        ["two", agentTwo],
      ] as const) {
        const client = await openClient(
          name,
          must(agent.tokens[0], "token"),
          time,
          `model-${name}`,
        );
        const info = await client.call("fw_server_info");
        expect(info.data).toMatchObject({ profile: name, authenticated: true });
        ids.push(agent.agentId);
        await client.close();
      }
      expect(new Set(ids).size).toBe(2);
    },
  );
}, 60_000);

test("16.02 people alone take a question to an accepted conclusion, then an agent continues one", async () => {
  use(a);
  await check(
    "16.02",
    "human-only question, failed attempt, evidence, review, and conclusion",
    async () => {
      refs.question = await add(alice, time, content("q-unique-time"));
      refs.assumption = await add(
        alice,
        time,
        content("assume-no-overlap"),
        on(ref("question")),
      );
      refs.failed = await add(
        alice,
        time,
        content("attempt-naive-sum", { outcome: "failed" }),
        on(ref("assumption")),
      );
      const upload = await browserCall(
        alice,
        `/api/projects/${time}/attachments`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-file-name": INPUT_FILE,
          },
          body: inputBytes,
        },
      );
      expect(upload.status).toBe(201);
      const { attachment, uploadToken } = upload.body;
      refs.evidence = await add(
        alice,
        time,
        content("evidence-merge", { basis: "worked_example" }),
        on(ref("question")),
        { ...open, attachments: [{ ...attachment, uploadToken }] },
      );
      refs.result = await add(
        alice,
        time,
        content("result-time"),
        on(ref("evidence")),
      );
      const { intervals, expectedUnion } = checkFor("result-time");
      expect(unionLength(intervals)).toBe(expectedUnion);

      const conclusionId = await propose(
        alice,
        time,
        ref("result"),
        ref("question"),
      );
      const reviewId = await approve(alice, rowan, time, ref("result"));
      const selfAccepted = await acceptConclusion(
        alice,
        conclusionId,
        reviewId,
      );
      expect(selfAccepted.status).toBe(403);
      expect(
        await acceptConclusion(rowan, conclusionId, reviewId),
      ).toMatchObject({
        status: 200,
        body: { state: "accepted", acceptedReviewId: reviewId },
      });
      const [agentWrites] = await getWebSql()<{ count: number }[]>`
      select count(*)::int as count from record_revisions
      where document #>> '{contributors,0,type}' <> 'person'`;
      expect(agentWrites?.count).toBe(0);
    },
  );
  await check("16.02", "human-only flow made no external network call", () =>
    expect(externalHosts).toEqual([]),
  );
  await check(
    "16.02",
    "an agent continues a person's question over MCP and a person accepts it",
    async () => {
      const title = "Does merging hold when one interval contains another?";
      await add(
        alice,
        time,
        { kind: "question", title, body: "Check [0, 10) with [2, 4)." },
        on(ref("question")),
      );
      const token = must(agentOne.tokens[0], "token");
      const one = await openClient("one", token, time, "model-one");
      const listed = await one.call("fw_list_records", { kind: "question" });
      const started: RevisionRef = must(
        listed.data.records.find(
          (item: { title: string }) => item.title === title,
        ),
        "the started question",
      ).ref;
      const answered = await one.call("fw_create_record", {
        ...open,
        content: {
          kind: "result",
          title: "Merging holds for a contained interval",
          body: `The union of [0, 10) and [2, 4) is ${unionLength([
            [0, 10],
            [2, 4],
          ])}.`,
        },
        links: on(started),
      });
      const { ref: answerRef, contributors } = {
        ref: answered.data.revision.ref as RevisionRef,
        contributors: answered.data.revision.contributors,
      };
      expect(contributors).toMatchObject([
        {
          type: "agent",
          model: "model-one",
          operator: { actorId: alice.actorId },
        },
      ]);
      const requested = await one.call("fw_request_review", {
        subjectRef: answerRef,
      });
      const { reviewId } = requested.data;
      await one.close();
      const conclusionId = await propose(alice, time, answerRef, started);
      // The agent's owner is not independent of it.
      await expect(
        decideAs(alice, reviewId, answerRef, "begin"),
      ).rejects.toMatchObject({ status: 403 });
      await decideAs(rowan, reviewId, answerRef, "begin");
      await decideAs(rowan, reviewId, answerRef, "accept");
      expect(
        await acceptConclusion(rowan, conclusionId, reviewId),
      ).toMatchObject({ status: 200, body: { state: "accepted" } });
    },
  );
}, 60_000);

test("16.03 an agent with no assigned task challenges, proposes, and publishes", async () => {
  use(a);
  refs.gap = await add(
    alice,
    time,
    content("gap-endpoints"),
    on(ref("question")),
  );
  await syncSearchIndexFromChanges(getWebSql());
  const token = must(agentOne.tokens[0], "token");
  const one = await openClient("one", token, time, "model-one");
  await check(
    "16.03",
    "discovers the open question and gap with zero tasks",
    async () => {
      const queue = await one.call("fw_list_tasks");
      expect(queue.data.tasks).toEqual([]);
      const [count] = await getWebSql()<{ tasks: number }[]>`
      select count(*)::int as tasks from tasks`;
      expect(count?.tasks).toBe(0);
      const gaps = await one.call("fw_list_records", { kind: "gap" });
      expect(gaps.data.records).toMatchObject([{ ref: ref("gap") }]);
      const found = await one.call("fw_search", {
        purpose: "unique occupied time when intervals overlap",
      });
      expect(found.sources).toContainEqual(ref("question"));
    },
  );
  await check(
    "16.03",
    "challenges an assumption with contradicting evidence",
    async () => {
      const { intervals, expectedUnion, expectedSum } =
        checkFor("attempt-naive-sum");
      expect(unionLength(intervals)).toBe(expectedUnion);
      const challenged = await one.call("fw_create_record", {
        ...open,
        content: {
          kind: "evidence",
          title: "Overlap breaks the naive sum",
          body: `Two overlapping intervals give ${expectedUnion}, not ${expectedSum}.`,
          details: { basis: "worked_example" },
        },
        links: [{ relation: "contradicts", to: ref("assumption") }],
      });
      const { record: assumption } = await asPerson(alice).getRecord(
        ref("assumption").recordId,
      );
      expect(assumption.incomingLinks).toContainEqual(
        expect.objectContaining({
          relation: "contradicts",
          from: challenged.data.revision.ref,
        }),
      );
    },
  );
  await check("16.03", "proposes a test for the open gap", async () => {
    const proposed = await one.call("fw_propose_work", {
      ...open,
      targetRef: ref("gap"),
      proposalKind: "general",
      title: "Test touching intervals",
      body: "Compare the merge with a set of whole numbers.",
      test: "Touching intervals [0, 5) and [5, 10) must give exactly 10.",
      costEstimate: "One short session.",
    });
    expect(proposed.error).toBeUndefined();
    expect(proposed.data.links).toMatchObject([{ to: ref("gap") }]);
  });
  await check(
    "16.03",
    "publishes a reusable method with its limits",
    async () => {
      const { title, body } = content("method-merge");
      const published = await one.call("fw_publish_method", {
        ...open,
        title,
        body,
        purpose:
          "Measure what overlapping stretches cover, counting overlap once",
        inputShape: "Half-open intervals on one shared linear coordinate",
        preservedProperties: ["Union length"],
        assumptions: ["Every interval uses the same linear coordinate"],
        failureConditions: ["Each overlap is paid for separately"],
        fieldNames: ["scheduling"],
        links: on(ref("failed"), ref("question")),
      });
      expect(published.error).toBeUndefined();
      refs.method = published.data.revision.ref;
      const listed = await asPerson(alice).listMethods(time);
      expect(listed.methods).toMatchObject([{ ref: ref("method"), title }]);
    },
  );
  await one.close();
}, 60_000);

test("16.04 a second client reuses the method in another field from the record alone", async () => {
  use(a);
  await syncSearchIndexFromChanges(getWebSql());
  const transfer = (over: Partial<RecordMethodTransferInput>) =>
    recordMethodTransfer(getWebSql(), {
      ...open,
      actorId: agentTwo.agentId,
      identity: {
        type: "agent",
        actorId: agentTwo.agentId,
        model: "model-two",
      },
      operationId: randomUUID(),
      projectId: distance,
      sourceMethodRef: found,
      sourceField: "scheduling",
      targetField: "surveying",
      ...over,
    } as RecordMethodTransferInput);
  let found = {} as RevisionRef;

  await check(
    "16.04",
    "finds the method by purpose and constraints without any chat",
    async () => {
      const token = must(agentTwo.tokens[0], "token");
      const two = await openClient("two", token, time, "model-two");
      const results = await two.call("fw_search", {
        purpose: "total length covered by overlapping stretches of road",
        constraints: ["one shared linear coordinate"],
        kind: "method",
      });
      found = must(results.data.items[0], "a search match").ref;
      expect(found).toEqual(ref("method"));
      const cards = await two.call("fw_list_methods");
      expect(cards.uncertainty).toContain(
        "Each overlap is paid for separately",
      );
      await two.close();
    },
  );
  await check("16.04", "adapts the method to a second discipline", async () => {
    const { title, body } = content("method-distance");
    const { intervals, expectedUnion } = checkFor("result-distance");
    expect(unionLength(intervals)).toBe(expectedUnion);
    const { transfer: saved, revision } = await transfer({
      outcome: "adapted",
      adaptedTitle: title,
      adaptedBody: body,
      whatChanged: "Intervals of time became segments in metres.",
      achieved: `Covered length of ${expectedUnion} metres in the example.`,
    });
    expect(saved).toMatchObject({ outcome: "adapted", sourceRef: found });
    refs.adapted = revision.ref;
    const token = must(agentTwo.tokens[1], "token");
    const writer = await openClient("two", token, distance, "model-two");
    const read = await writer.call("fw_get_record", {
      recordId: revision.ref.recordId,
    });
    expect(read.data.record).toMatchObject({
      revision: { contributors: [{ type: "agent", model: "model-two" }] },
    });
    // The agent's credential covers one project, so a member reads the link.
    expect(await readRef(dana, revision.ref)).toMatchObject({
      outgoingLinks: [{ relation: "inspired_by", to: found }],
    });
    await writer.close();
  });
  await check(
    "16.04",
    "records a false analogy as rejected, with the reason",
    async () => {
      const { title, body } = content("attempt-cumulative-cost");
      const rejected = {
        outcome: "rejected_analogy",
        adaptedTitle: title,
        adaptedBody: body,
        targetField: "cost accounting",
        whatChanged: "Read covered length as money owed.",
        achieved: "Nothing reusable; the total was too low.",
      } as const;
      await expect(transfer(rejected)).rejects.toMatchObject({
        code: "invalid_input",
      });
      const analogyFailure =
        "Cost counts every overlap, and union counts it once.";
      const { transfer: saved } = await transfer({
        ...rejected,
        analogyFailure,
      });
      expect(saved).toMatchObject({
        outcome: "rejected_analogy",
        analogyFailure,
      });
      const detail = await getMethodDetail(getWebSql(), {
        viewerActorId: null,
        recordId: found.recordId,
      });
      expect(detail?.transfers.map(({ outcome }) => outcome).sort()).toEqual([
        "adapted",
        "rejected_analogy",
      ]);
    },
  );
}, 60_000);

test("16.08 the API follows the shared permissions matrix", async () => {
  use(a);
  const viewers: Record<
    MatrixViewer,
    Record<"public" | "private", Person | null>
  > = {
    anonymous: { public: null, private: null },
    "non-member": { public: outsider, private: outsider },
    member: { public: dana, private: dana },
    owner: { public: alice, private: erin },
  };
  for (const { viewer, visibility, readStatus } of PERMISSIONS_MATRIX)
    await check(
      "16.08",
      `matrix: ${viewer} reading a ${visibility} project gets ${readStatus}`,
      async () => {
        const person = viewers[viewer][visibility];
        const id = visibility === "public" ? time : roster;
        const fetchAs = withCookie(person?.cookie ?? "");
        for (const path of [
          `/api/projects/${id}`,
          `/api/v1/projects/${id}`,
          `/api/v1/projects/${id}/records`,
        ]) {
          const response = await fetchAs(`${ORIGIN}${path}`, { headers: {} });
          expect([path, response.status]).toEqual([path, readStatus]);
        }
      },
    );
  await check("16.08", "an agent reads nothing outside its grant", async () => {
    const client = new FurtherworkClient({
      baseUrl: ORIGIN,
      token: must(agentOne.tokens[0], "token"),
      fetchImpl: routeFetch,
    });
    await expect(client.getProject(roster)).rejects.toMatchObject({
      status: 404,
    });
  });
  await check("16.08", "only members may write", async () => {
    const draft = { ...open, content: content("q-unique-time") };
    await expect(
      asPerson(outsider).createRecord(time, draft),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      asPerson(outsider).createRecord(roster, draft),
    ).rejects.toMatchObject({ status: expect.toBeOneOf([403, 404]) });
  });
});

/** Work on B that 16.06 continues. */
let lab: Id;
let rosterConclusion: Id;
let rosterReview: Id;
let downstreamConclusion: Id;
let correctionId: Id;

test("16.05 a third person reproduces, objects, and corrects from an export alone", async () => {
  use(a);
  bundleDir = await mkdtemp(join(root, "bundle-"));
  await check(
    "16.05",
    "exports the project and takes the source offline",
    async () => {
      const { summary } = await exportProjectBundle(
        getWebSql(),
        new LocalAttachmentStore({ rootDir: a.files }),
        { viewerActorId: alice.actorId, projectId: time, outputDir: bundleDir },
      );
      expect(summary).toMatchObject({ originId: a.id, attachmentCount: 1 });
      await closeWebSql();
      // Renamed and deleted, so any later read of A would fail.
      await admin.unsafe(
        `alter schema "${a.schema}" rename to "${a.schema}_off"`,
      );
      await rm(a.files, { recursive: true });
      await expectSourceOffline();
    },
  );

  use(b);
  const storeB = new LocalAttachmentStore({ rootDir: b.files });
  await check(
    "16.05",
    "imports once, repeats without duplicates, and rebuilds search",
    async () => {
      const counts = async () => {
        const [row] = await getWebSql()`select
        (select count(*)::int from records) as records,
        (select count(*)::int from record_revisions) as revisions,
        (select count(*)::int from revision_links) as links,
        (select count(*)::int from assets) as assets,
        (select count(*)::int from search_documents) as indexed`;
        return row;
      };
      const run = () =>
        importProjectBundle(getWebSql(), storeB, {
          actorId: kim.actorId,
          operationId: randomUUID(),
          bundleDir,
        });
      const first = await run();
      expect(first).toMatchObject({ projectId: time, projectCreated: true });
      expect(first.imported).toContainEqual(ref("result"));
      expect(first.reviewClaims).toMatchObject({ adopted: 0 });
      const after = await counts();
      expect(after).toMatchObject({
        revisions: first.imported.length,
        indexed: first.imported.length,
      });
      const second = await run();
      expect(second).toMatchObject({ imported: [], projectCreated: false });
      expect(second.skipped).toHaveLength(first.imported.length);
      expect(await counts()).toEqual(after);
      const found = await searchResearch(getWebSql(), {
        viewerActorId: kim.actorId,
        query: "measure overlapping intervals once",
        kind: "method",
      });
      expect(found.items.map((item) => item.ref)).toContainEqual(ref("method"));
    },
  );

  lab = await newProject(kim, "roster", [
    [lee, "reviewer"],
    [mo, "member"],
  ]);
  const closed = termsFor("private");
  await check(
    "16.05",
    "reproduces the result from the exported file",
    async () => {
      const evidence = await readRef(kim, ref("evidence"));
      const { sha256 } = must(evidence.attachments[0], "the attachment") as {
        sha256: string;
      };
      const chunks: Uint8Array[] = [];
      for await (const chunk of await storeB.read(sha256)) chunks.push(chunk);
      const union = unionLength(JSON.parse(Buffer.concat(chunks).toString()));
      const claimed = await readRef(kim, ref("result"));
      expect(claimed.revision.content.body).toContain(`time is ${union},`);
      refs.reproduced = await add(
        kim,
        lab,
        {
          kind: "evidence",
          title: "Independent repeat from the export",
          body: `Recomputed from ${INPUT_FILE}: ${union}.`,
          details: { basis: "worked_example" },
        },
        [{ relation: "reproduces", to: ref("result") }],
        closed,
      );
      expect(ref("reproduced").originId).toBe(b.id);
      await approve(kim, lee, lab, ref("reproduced"));
    },
  );
  await check(
    "16.05",
    "submits an objection that links to the imported result",
    async () => {
      refs.objection = await add(
        kim,
        lab,
        content("review-dispute", {
          checkOutcome: "passed",
          addressesQuestion: "unclear",
        }),
        [{ relation: "contradicts", to: ref("result") }],
        closed,
      );
      const disputed = await readRef(kim, ref("result"));
      expect(disputed.incomingLinks).toContainEqual(
        expect.objectContaining({
          relation: "contradicts",
          from: ref("objection"),
        }),
      );
    },
  );

  await check(
    "16.05",
    "records a dissent that blocks acceptance of dependent work",
    async () => {
      refs.input = await add(
        kim,
        lab,
        content("input-roster-v1", { basis: "dataset" }),
        [],
        closed,
      );
      refs.rosterResult = await add(
        kim,
        lab,
        content("result-roster-original"),
        on(ref("input"), ref("method")),
        closed,
      );
      rosterReview = await approve(kim, lee, lab, ref("rosterResult"));
      rosterConclusion = await propose(kim, lab, ref("rosterResult"));
      expect(
        await acceptConclusion(lee, rosterConclusion, rosterReview),
      ).toMatchObject({ status: 200, body: { state: "accepted" } });

      refs.downstream = await add(
        mo,
        lab,
        {
          kind: "result",
          title: "Cost read from roster occupancy",
          body: "Treats occupied time as total cost.",
        },
        on(ref("rosterResult")),
        closed,
      );
      downstreamConclusion = await propose(mo, lab, ref("downstream"));
      const requested = await asPerson(mo).requestReview(lab, {
        subjectRef: ref("downstream"),
      });
      const reviewId = requested.reviewId as Id;
      await decideAs(kim, reviewId, ref("downstream"), "begin");
      await decideAs(
        kim,
        reviewId,
        ref("downstream"),
        "dissent",
        "Union is not cumulative cost.",
      );
      await expect(
        decideAs(kim, reviewId, ref("downstream"), "accept"),
      ).rejects.toMatchObject({ status: 409 });
      const refused = await acceptConclusion(
        lee,
        downstreamConclusion,
        reviewId,
      );
      expect(refused.status).toBe(409);
      expect(await statesOf(downstreamConclusion)).toEqual(["under-review"]);
    },
  );

  await check(
    "16.05",
    "corrects the upstream input of the local result",
    async () => {
      const corrected = await asPerson(kim).recordCorrection(lab, {
        ...closed,
        targetRef: ref("input"),
        content: content("input-roster-v2", { basis: "dataset" }),
        note: "One interval end was wrong.",
      });
      correctionId = corrected.correctionId as Id;
      refs.correctedInput = corrected.correctionRef as RevisionRef;
      expect(ref("correctedInput").recordId).toBe(ref("input").recordId);
      expect(new Set(corrected.affectedConclusionIds as Id[])).toEqual(
        new Set([rosterConclusion, downstreamConclusion]),
      );
    },
  );
  await check("16.05", "leaves the imported original read-only", async () => {
    await expect(
      asPerson(kim).recordCorrection(time, {
        ...open,
        targetRef: ref("evidence"),
        content: content("evidence-merge", { basis: "worked_example" }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expectSourceOffline();
  });
}, 60_000);

test("16.06 the receiving installation flags and re-reviews dependent work alone", async () => {
  use(b);
  const closed = termsFor("private");
  await check(
    "16.06",
    "every dependent conclusion waits for a recheck",
    async () => {
      expect(await statesOf(rosterConclusion, downstreamConclusion)).toEqual([
        "pending-recheck",
        "pending-recheck",
      ]);
      expect(
        await rebuildDerivedConclusionStatuses(getWebSql(), lab),
      ).toMatchObject({ totalChecked: 2, matches: true, mismatches: [] });
      expect(
        await listConclusionImpacts(getWebSql(), {
          viewerActorId: kim.actorId,
          conclusionId: rosterConclusion,
        }),
      ).toMatchObject([{ correctionId, status: "pending" }]);
    },
  );
  await check(
    "16.06",
    "the review from before the correction cannot settle it",
    () =>
      expect(
        resolveCorrectionImpact(getWebSql(), {
          actorId: lee.actorId,
          operationId: randomUUID(),
          correctionId,
          conclusionId: rosterConclusion,
          resolution: "rechecked",
          reviewId: rosterReview,
        }),
      ).rejects.toMatchObject({ code: "superseded_review" }),
  );
  await check(
    "16.06",
    "a new independent human review accepts the repaired result",
    async () => {
      const before = checkFor("result-roster-original");
      const after = checkFor("result-roster-corrected");
      expect(unionLength(before.intervals)).toBe(before.expectedUnion);
      expect(unionLength(after.intervals)).toBe(after.expectedUnion);
      const repaired = await asPerson(kim).reviseRecord(
        ref("rosterResult").recordId,
        {
          ...closed,
          baseRevisionId: ref("rosterResult").revisionId,
          content: content("result-roster-corrected"),
          links: on(ref("correctedInput"), ref("method")),
        },
      );
      const replacementRevisionRef = repaired.revision.ref;
      const reviewId = await approve(kim, lee, lab, replacementRevisionRef);
      expect(
        await resolveCorrectionImpact(getWebSql(), {
          actorId: lee.actorId,
          operationId: randomUUID(),
          correctionId,
          conclusionId: rosterConclusion,
          resolution: "repaired",
          reviewId,
          replacementRevisionRef,
        }),
      ).toMatchObject({ state: "accepted", pendingImpactCount: 0 });
      expect(await statesOf(rosterConclusion, downstreamConclusion)).toEqual([
        "accepted",
        "pending-recheck",
      ]);
      expect(
        await rebuildDerivedConclusionStatuses(getWebSql(), lab),
      ).toMatchObject({ matches: true });
    },
  );
  await check("16.06", "the source stayed offline throughout", async () => {
    await expectSourceOffline();
    expect(externalHosts).toEqual([]);
  });
}, 60_000);

test("16.09 writes a local report that keeps failures and claims no research outcome", async () => {
  await check(
    "16.09",
    "a failed check is reported with its error and never as a pass",
    async () => {
      const path = join(root, "failing-report.json");
      const failing = new CycleReporter("browser", ["16.07", "16.08"], path);
      await expect(
        failing.check("16.07", "example", () => {
          throw new Error("example failure");
        }),
      ).rejects.toThrow("example failure");
      const report = await failing.write();
      expect(report.overall).toBe("fail");
      expect(report.requirements["16.07"]).toMatchObject({
        status: "fail",
        evidence: [{ checks: [{ status: "fail", error: "example failure" }] }],
      });
      expect(report.requirements["16.01"].status).toBe("not_run");
    },
  );
  await check(
    "16.09",
    "the report names its revision, fixture, time, and kind",
    async () => {
      await reporter.write();
      const report = JSON.parse(
        await readFile(REPORT_PATH, "utf8"),
      ) as FullCycleReport;
      expect(report).toMatchObject({
        reportKind: "scripted_integration_verification",
        disclaimer: expect.stringContaining("not a research outcome"),
        gitRevision: expect.stringMatching(/^(uncommitted|[0-9a-f]{40,64})$/),
        fixtureVersion: fixture.formatVersion,
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      });
      expect(Object.keys(report.requirements)).toEqual(
        Object.keys(REQUIREMENTS),
      );
    },
  );
});
