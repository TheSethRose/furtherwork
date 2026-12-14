import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import {
  POST as createInvitation,
  GET as listInvitations,
} from "../../apps/web/app/api/admin/invitations/route";
import { POST as issueGrant } from "../../apps/web/app/api/agents/grants/route";
import { GET as bImpacts } from "../../apps/web/app/api/conclusions/[conclusionId]/impacts/route";
import { POST as bTransition } from "../../apps/web/app/api/conclusions/[conclusionId]/transition/route";
import { GET as bInbox } from "../../apps/web/app/api/inbox/route";
import { GET as bMethodDetail } from "../../apps/web/app/api/methods/[recordId]/route";
import { POST as bUpload } from "../../apps/web/app/api/projects/[projectId]/attachments/route";
import { POST as bAutomation } from "../../apps/web/app/api/projects/[projectId]/automation/route";
import {
  POST as bCreateConclusion,
  GET as bListConclusions,
} from "../../apps/web/app/api/projects/[projectId]/conclusions/route";
import { POST as bCorrect } from "../../apps/web/app/api/projects/[projectId]/corrections/route";
import { GET as bDuplicateSources } from "../../apps/web/app/api/projects/[projectId]/duplicate-sources/route";
import { POST as bExport } from "../../apps/web/app/api/projects/[projectId]/export/route";
import { POST as bGap } from "../../apps/web/app/api/projects/[projectId]/gaps/route";
import { DELETE as bRemoveMember } from "../../apps/web/app/api/projects/[projectId]/members/[actorId]/route";
import {
  POST as bAddMember,
  GET as bListMembers,
} from "../../apps/web/app/api/projects/[projectId]/members/route";
import { GET as bListMethods } from "../../apps/web/app/api/projects/[projectId]/methods/route";
import { POST as bPropose } from "../../apps/web/app/api/projects/[projectId]/proposals/route";
import {
  POST as bCreateRecord,
  GET as bListRecords,
} from "../../apps/web/app/api/projects/[projectId]/records/route";
import { POST as bRequestReview } from "../../apps/web/app/api/projects/[projectId]/reviews/route";
import { GET as bGetProject } from "../../apps/web/app/api/projects/[projectId]/route";
import { POST as bCreateTask } from "../../apps/web/app/api/projects/[projectId]/tasks/route";
import { POST as bPublishTool } from "../../apps/web/app/api/projects/[projectId]/tools/route";
import { POST as bTransferOwnership } from "../../apps/web/app/api/projects/[projectId]/transfer-ownership/route";
import { POST as bWithdraw } from "../../apps/web/app/api/projects/[projectId]/withdraw/route";
import {
  GET as bListProjects,
  POST as createProject,
} from "../../apps/web/app/api/projects/route";
import { GET as bQuestionSummary } from "../../apps/web/app/api/questions/[recordId]/summary/route";
import { GET as bGetRevision } from "../../apps/web/app/api/records/[recordId]/revisions/[revisionId]/route";
import { GET as bListRevisions } from "../../apps/web/app/api/records/[recordId]/revisions/route";
import {
  GET as bGetRecord,
  POST as bRevise,
} from "../../apps/web/app/api/records/[recordId]/route";
import { POST as bAssign } from "../../apps/web/app/api/reviews/[reviewId]/assign/route";
import { POST as bDecide } from "../../apps/web/app/api/reviews/[reviewId]/decide/route";
import { POST as bRecuse } from "../../apps/web/app/api/reviews/[reviewId]/recuse/route";
import { POST as bReport } from "../../apps/web/app/api/reviews/[reviewId]/reports/route";
import { GET as bReviewDetail } from "../../apps/web/app/api/reviews/[reviewId]/route";
import { GET as bReviewQueue } from "../../apps/web/app/api/reviews/queue/route";
import { GET as bDownload } from "../../apps/web/app/api/revisions/[originId]/[revisionId]/attachments/[name]/route";
import { GET as bSearch } from "../../apps/web/app/api/search/route";
import { GET as bSuggest } from "../../apps/web/app/api/search/suggestions/route";
import {
  GET as bListSubscriptions,
  POST as bSubscribe,
} from "../../apps/web/app/api/subscriptions/route";
import { POST as bClaim } from "../../apps/web/app/api/tasks/[taskId]/claim/route";
import { POST as bRelease } from "../../apps/web/app/api/tasks/[taskId]/release/route";
import { GET as bGetTask } from "../../apps/web/app/api/tasks/[taskId]/route";
import { GET as bToolDetail } from "../../apps/web/app/api/tools/[recordId]/route";
import { GET as bListBundles } from "../../apps/web/app/api/transfer/bundles/route";
import { POST as bImportDryRun } from "../../apps/web/app/api/transfer/import/dry-run/route";
import { POST as bImport } from "../../apps/web/app/api/transfer/import/route";
import { GET as vChanges } from "../../apps/web/app/api/v1/projects/[id]/changes/route";
import { POST as vCorrect } from "../../apps/web/app/api/v1/projects/[id]/corrections/route";
import {
  GET as vListMethods,
  POST as vPublishMethod,
} from "../../apps/web/app/api/v1/projects/[id]/methods/route";
import { POST as vPropose } from "../../apps/web/app/api/v1/projects/[id]/proposals/route";
import {
  POST as vCreateRecord,
  GET as vListRecords,
} from "../../apps/web/app/api/v1/projects/[id]/records/route";
import {
  GET as vListReviews,
  POST as vRequestReview,
} from "../../apps/web/app/api/v1/projects/[id]/reviews/route";
import { GET as vGetProject } from "../../apps/web/app/api/v1/projects/[id]/route";
import {
  POST as vCreateTask,
  GET as vListTasks,
} from "../../apps/web/app/api/v1/projects/[id]/tasks/route";
import { GET as vListProjects } from "../../apps/web/app/api/v1/projects/route";
import { GET as vListRevisions } from "../../apps/web/app/api/v1/records/[id]/revisions/route";
import {
  GET as vGetRecord,
  POST as vRevise,
} from "../../apps/web/app/api/v1/records/[id]/route";
import { POST as vDecide } from "../../apps/web/app/api/v1/reviews/[id]/decide/route";
import { GET as vSearch } from "../../apps/web/app/api/v1/search/route";
import { POST as vAct } from "../../apps/web/app/api/v1/tasks/[id]/[action]/route";
import { GET as vGetTask } from "../../apps/web/app/api/v1/tasks/[id]/route";
import { GET as bWorkQueue } from "../../apps/web/app/api/work/queue/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  type AccessAction,
  bootstrapFirstAdmin,
  suspendAccount,
  upsertMembership,
} from "../../packages/core/src/access";
import {
  issueAgentGrant,
  registerAgent,
  revokeAgentGrant,
  setAgentGrantPaused,
} from "../../packages/core/src/agents";
import { fanOutPendingNotifications } from "../../packages/core/src/corrections";
import {
  decideReview,
  transitionConclusionState,
} from "../../packages/core/src/review";
import { syncSearchIndexFromChanges } from "../../packages/core/src/search";

/**
 * Package 19.01 and 19.02: the permissions matrix.
 *
 * Every endpoint is probed by every class of caller that must be refused. A
 * probe passes only when the private project stays unreadable, nothing is
 * written, and no response repeats private text.
 */

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const MODEL = "matrix-model-1";
/** Appears in every private title and body, so any leak is one string search. */
const MARKER = "VAULTMARK-7Q4Z";
const DENIED = [401, 403, 404];
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const schema = `permissions_${randomUUID().replaceAll("-", "")}`;

type Caller =
  | { kind: "anonymous" }
  | { kind: "person"; cookie: string; actorId: string }
  | { kind: "agent"; token: string; agentId: string; grantId: string };
type Person = Extract<Caller, { kind: "person" }>;
type Agent = Extract<Caller, { kind: "agent" }>;
type Ref = { originId: string; recordId: string; revisionId: string };
// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted, not typed.
type Json = any;
interface Reply {
  status: number;
  text: string;
  body: Json;
  headers: Headers;
}
type Route<Params> = (
  request: Request,
  context: { params: Promise<Params> },
) => Promise<Response>;
interface Options {
  method?: "GET" | "POST" | "DELETE";
  body?: object | (() => FormData);
  query?: string;
  headers?: Record<string, string>;
}
type Call = (caller: Caller) => Promise<Reply>;
interface Probe {
  name: string;
  access: "read" | "write";
  /** A list with no single target: it may answer 200, but never with the marker. */
  scoped?: boolean;
  surface: "browser" | "v1";
  call: Call;
}

const ANONYMOUS: Caller = { kind: "anonymous" };
let fileRoot: string;
let rootCookie: string;
let rootActorId: string;

function identityHeaders(
  surface: Probe["surface"],
  caller: Caller,
): Record<string, string> {
  if (caller.kind === "agent") {
    const bearer = { authorization: `Bearer ${caller.token}` };
    // Agents send no Origin on /api/v1, as a command-line client would not.
    return surface === "v1"
      ? { ...bearer, "x-agent-model": MODEL }
      : { ...bearer, origin: ORIGIN };
  }
  return {
    origin: ORIGIN,
    ...(caller.kind === "person" && { cookie: caller.cookie }),
  };
}

async function send<Params>(
  surface: Probe["surface"],
  route: Route<Params>,
  params: Params,
  caller: Caller,
  options: Options = {},
): Promise<Reply> {
  const { query = "", headers } = options;
  const body =
    typeof options.body === "function" ? options.body() : options.body;
  const method = options.method ?? (body === undefined ? "GET" : "POST");
  const request = new Request(`${ORIGIN}/api${query}`, {
    method,
    headers: {
      ...identityHeaders(surface, caller),
      ...(method !== "GET" && { "idempotency-key": randomUUID() }),
      ...headers,
    },
    ...(body !== undefined && {
      body: body instanceof FormData ? body : JSON.stringify(body),
    }),
  });
  const response = await route(request, { params: Promise.resolve(params) });
  const text = await response.text();
  let parsed: Json = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return {
    status: response.status,
    text,
    body: parsed,
    headers: response.headers,
  };
}

const browser =
  <Params>(route: Route<Params>, params: Params, options?: Options): Call =>
  (caller) =>
    send("browser", route, params, caller, options);
const v1 =
  <Params>(route: Route<Params>, params: Params, options?: Options): Call =>
  (caller) =>
    send("v1", route, params, caller, options);

async function ok(call: Call, caller: Caller): Promise<Json> {
  const reply = await call(caller);
  expect(reply.status, reply.text).toBeLessThan(300);
  return reply.body;
}

async function addPerson(username: string): Promise<Person> {
  const root: Caller = { kind: "person", cookie: rootCookie, actorId: "" };
  const invite = await ok(
    browser(asRoute(createInvitation), {}, { body: {} }),
    root,
  );
  const request = new Request(`${ORIGIN}/api`, {
    method: "POST",
    headers: { origin: ORIGIN },
    body: JSON.stringify({
      inviteToken: invite.token,
      username,
      displayName: username,
      password: PASSWORD,
    }),
  });
  const response = await register(request);
  expect(response.status).toBeLessThan(300);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const body: Json = await response.json();
  return { kind: "person", cookie, actorId: body.account.actorId };
}

/** Routes that take only a request still fit the probe shape. */
function asRoute(
  // biome-ignore lint/suspicious/noExplicitAny: routes differ in their context type.
  route: (...args: any[]) => Promise<Response>,
): Route<Record<string, never>> {
  return (request, context) => route(request, context);
}

async function newProject(owner: Person, visibility: string, title: string) {
  const body = await ok(
    browser(
      asRoute(createProject),
      {},
      {
        body: {
          title,
          visibility,
          participationRules: "Cite sources.",
          permittedTools: ["search"],
          evidenceCriteria: "One primary source.",
        },
      },
    ),
    owner,
  );
  return body.project.id as string;
}

const terms = (visibility: string) => ({
  visibility,
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
});
const draft = (visibility: string, title: string, kind = "question") => ({
  content: { kind, title, body: `${title} body` },
  ...terms(visibility),
});

async function newRecord(
  owner: Person,
  projectId: string,
  body: object,
): Promise<{ ref: Ref; body: Json }> {
  const created = await ok(
    browser(bCreateRecord, { projectId }, { body }),
    owner,
  );
  return { ref: created.revision.ref, body: created };
}

const ALL_AGENT_ACTIONS: AccessAction[] = [
  "project.read",
  "record.read",
  "record.create",
  "record.revise",
  "revision.link",
  "task.claim",
];

async function newAgent(
  owner: Person,
  projectId: string,
  actions: AccessAction[] = ALL_AGENT_ACTIONS,
  expiresInMs = 3_600_000,
): Promise<Agent> {
  const sql = getWebSql();
  const { agentId } = await registerAgent(sql, {
    ownerActorId: owner.actorId,
    displayName: "Matrix agent",
  });
  const { token, grant } = await issueAgentGrant(sql, {
    ownerActorId: owner.actorId,
    agentId,
    projectId,
    actions,
    expiresAt: new Date(Date.now() + expiresInMs),
    // The sweep sends many requests; the quota is not what is under test.
    limits: { maxRequestsPerHour: 100_000, maxWorkSubmissionsPerDay: 100_000 },
  });
  return { kind: "agent", token, agentId, grantId: grant.grantId };
}

/** Tables whose row counts move for reasons other than a research write. */
const VOLATILE_TABLES = new Set(["agent_capacity_slots"]);

/** Row counts of every table, so one unauthorized write anywhere is seen. */
async function fingerprint(): Promise<Record<string, number>> {
  const sql = getWebSql();
  const tables = await sql<{ name: string }[]>`
    select table_name as name from information_schema.tables
    where table_schema = ${schema} and table_type = 'BASE TABLE'
    order by table_name`;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    if (VOLATILE_TABLES.has(name)) continue;
    const [row] = await sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from "${name}"`,
    );
    counts[name] = row?.n ?? 0;
  }
  return counts;
}

interface World {
  alice: Person;
  bob: Person;
  carol: Person;
  dave: Person;
  erin: Person;
  fay: Person;
  open: string;
  vault: string;
  publicQ: Ref;
  bridge: Ref;
  secretQ: Ref;
  secretEvidence: Ref;
  secretPointsOut: Ref;
  secretMethod: Ref;
  secretTool: Ref;
  attachment: { name: string; sha256: string; sizeBytes: number };
  uploadToken: string;
  vaultTask: string;
  vaultReview: string;
  vaultConclusion: string;
  openBundle: string;
  vaultBundle: string;
  bobAgentId: string;
  narrow: Agent;
  worker: Agent;
  expired: Agent;
  revoked: Agent;
  paused: Agent;
  ownerSuspended: Agent;
}
let w: World;

const methodBody = (visibility: string, title: string) => ({
  title,
  body: `${title} body`,
  purpose: "Check drift",
  inputShape: "A run",
  preservedProperties: ["Order"],
  assumptions: ["Same clock"],
  failureConditions: ["Clock moves"],
  fieldNames: ["physics"],
  ...terms(visibility),
});
const toolBody = (visibility: string, title: string) => ({
  title,
  body: `${title} body`,
  version: "1.0.0",
  sourceRef: "git+https://example.org/tool.git#abc",
  dependencyVersions: { python: "3.12" },
  expectedOutputs: "A table",
  requestedPermissions: ["read:input"],
  knownLimitations: ["Small inputs only"],
  workedExample: "Run it on the sample",
  runnableCheck: "python check.py",
  links: [],
  ...terms(visibility),
});
const reportBody = (subjectRevisionId: string) => ({
  subjectRevisionId,
  claimText: "Claim",
  testMethod: "Method",
  inputsText: "Inputs",
  resultText: "Result",
  scopeText: "Scope",
  uncertaintyText: "Some",
  checkOutcome: "passed",
  addressesQuestion: "yes",
});

function uploadForm(text: string, name = "data.csv"): () => FormData {
  return () => {
    const form = new FormData();
    form.append("file", new File([text], name, { type: "text/csv" }));
    return form;
  };
}

/** Every request an outsider could aim at the private project. */
function probes(): Probe[] {
  const { vault, secretQ, secretEvidence, vaultTask } = w;
  const { vaultReview, vaultConclusion, attachment } = w;
  const projectId = vault;
  const id = vault;
  const recordId = secretQ.recordId;
  const secretDraft = draft("private", "Intruder");
  const edit = { ...secretDraft, baseRevisionId: secretQ.revisionId };
  const read = (
    surface: Probe["surface"],
    name: string,
    call: Call,
    scoped = false,
  ): Probe => ({ name, access: "read", surface, call, scoped });
  const write = (
    surface: Probe["surface"],
    name: string,
    call: Call,
  ): Probe => ({ name, access: "write", surface, call });
  const b = "browser" as const;
  const v = "v1" as const;
  const q = `?q=${MARKER}`;
  return [
    read(b, "project", browser(bGetProject, { projectId })),
    read(b, "records", browser(bListRecords, { projectId })),
    read(b, "record", browser(bGetRecord, { recordId })),
    read(b, "revisions", browser(bListRevisions, { recordId })),
    read(
      b,
      "revision",
      browser(bGetRevision, { recordId, revisionId: secretQ.revisionId }),
    ),
    read(
      b,
      "attachment",
      browser(bDownload, {
        originId: secretEvidence.originId,
        revisionId: secretEvidence.revisionId,
        name: attachment.name,
      }),
    ),
    read(b, "task", browser(bGetTask, { taskId: vaultTask })),
    read(b, "review", browser(bReviewDetail, { reviewId: vaultReview })),
    read(b, "conclusions", browser(bListConclusions, { projectId }), true),
    read(
      b,
      "impacts",
      browser(bImpacts, { conclusionId: vaultConclusion }),
      true,
    ),
    read(b, "methods", browser(bListMethods, { projectId })),
    read(
      b,
      "method",
      browser(bMethodDetail, { recordId: w.secretMethod.recordId }),
    ),
    read(b, "tool", browser(bToolDetail, { recordId: w.secretTool.recordId })),
    read(b, "members", browser(bListMembers, { projectId })),
    read(b, "summary", browser(bQuestionSummary, { recordId })),
    read(b, "duplicates", browser(bDuplicateSources, { projectId }), true),
    read(
      b,
      "review queue",
      browser(bReviewQueue, {}, { query: `?projectId=${vault}` }),
      true,
    ),
    read(b, "all reviews", browser(bReviewQueue, {}), true),
    read(
      b,
      "work queue",
      browser(bWorkQueue, {}, { query: `?projectId=${vault}` }),
      true,
    ),
    read(b, "all work", browser(bWorkQueue, {}), true),
    read(b, "search", browser(bSearch, {}, { query: q }), true),
    read(
      b,
      "search in project",
      browser(bSearch, {}, { query: `${q}&projectId=${vault}` }),
      true,
    ),
    read(
      b,
      "suggestions",
      browser(bSuggest, {}, { query: `?title=${MARKER}&purpose=${MARKER}` }),
      true,
    ),
    read(b, "inbox", browser(bInbox, {}), true),
    read(b, "subscriptions", browser(bListSubscriptions, {}), true),
    read(b, "bundles", browser(bListBundles, {}), true),
    read(b, "projects", browser(asRoute(bListProjects), {}), true),
    read(b, "invitations", browser(asRoute(listInvitations), {})),

    read(v, "v1 project", v1(vGetProject, { id })),
    read(v, "v1 records", v1(vListRecords, { id })),
    read(v, "v1 record", v1(vGetRecord, { id: recordId })),
    read(v, "v1 revisions", v1(vListRevisions, { id: recordId })),
    read(v, "v1 changes", v1(vChanges, { id })),
    read(v, "v1 tasks", v1(vListTasks, { id }), true),
    read(v, "v1 task", v1(vGetTask, { id: vaultTask })),
    read(v, "v1 methods", v1(vListMethods, { id })),
    read(v, "v1 reviews", v1(vListReviews, { id }), true),
    read(v, "v1 projects", v1(vListProjects, {}), true),
    read(v, "v1 search", v1(vSearch, {}, { query: q }), true),
    read(
      v,
      "v1 search in project",
      v1(vSearch, {}, { query: `${q}&projectId=${vault}` }),
      true,
    ),

    write(
      b,
      "create",
      browser(bCreateRecord, { projectId }, { body: secretDraft }),
    ),
    write(
      b,
      "revise",
      browser(bRevise, { recordId }, { body: { ...edit, projectId } }),
    ),
    write(
      b,
      "upload",
      browser(bUpload, { projectId }, { body: uploadForm("x") }),
    ),
    write(
      b,
      "task",
      browser(
        bCreateTask,
        { projectId },
        {
          body: { title: "Intruder task", baseRevisionRef: secretQ },
        },
      ),
    ),
    write(b, "claim", browser(bClaim, { taskId: vaultTask }, { body: {} })),
    write(
      b,
      "release",
      browser(
        bRelease,
        { taskId: vaultTask },
        {
          body: { reservationId: randomUUID(), expectedGeneration: 1 },
        },
      ),
    ),
    write(
      b,
      "request review",
      browser(bRequestReview, { projectId }, { body: { subjectRef: secretQ } }),
    ),
    ...["begin", "accept", "reject"].map((action) =>
      write(
        b,
        `decide ${action}`,
        browser(
          bDecide,
          { reviewId: vaultReview },
          {
            body: { subjectRevisionId: secretQ.revisionId, action },
          },
        ),
      ),
    ),
    write(
      b,
      "assign",
      browser(
        bAssign,
        { reviewId: vaultReview },
        {
          body: { reviewerActorId: w.bob.actorId },
        },
      ),
    ),
    write(
      b,
      "recuse",
      browser(bRecuse, { reviewId: vaultReview }, { body: {} }),
    ),
    write(
      b,
      "report",
      browser(
        bReport,
        { reviewId: vaultReview },
        {
          body: reportBody(secretQ.revisionId),
        },
      ),
    ),
    write(
      b,
      "conclude",
      browser(
        bCreateConclusion,
        { projectId },
        {
          body: { subjectRef: secretQ },
        },
      ),
    ),
    ...["submit-for-review", "accept", "reject", "withdraw"].map((action) =>
      write(
        b,
        `conclusion ${action}`,
        browser(
          bTransition,
          { conclusionId: vaultConclusion },
          {
            body: { action, reviewId: vaultReview },
          },
        ),
      ),
    ),
    write(
      b,
      "correct",
      browser(
        bCorrect,
        { projectId },
        {
          body: { targetRef: secretQ, ...secretDraft, note: "Intruder" },
        },
      ),
    ),
    write(
      b,
      "tool",
      browser(
        bPublishTool,
        { projectId },
        {
          body: toolBody("private", "Intruder tool"),
        },
      ),
    ),
    write(
      b,
      "gap",
      browser(
        bGap,
        { projectId },
        {
          body: {
            targetRef: secretQ,
            title: "Intruder gap",
            body: "Body",
            ...terms("private"),
          },
        },
      ),
    ),
    write(
      b,
      "proposal",
      browser(
        bPropose,
        { projectId },
        {
          body: {
            targetRef: secretQ,
            proposalKind: "general",
            title: "Intruder proposal",
            body: "Body",
            test: "Compare",
            costEstimate: "One hour",
            ...terms("private"),
          },
        },
      ),
    ),
    write(
      b,
      "withdraw",
      browser(
        bWithdraw,
        { projectId },
        {
          body: {
            originId: w.secretMethod.originId,
            revisionId: w.secretMethod.revisionId,
            reason: "Intruder",
          },
        },
      ),
    ),
    write(
      b,
      "add member",
      browser(
        bAddMember,
        { projectId },
        {
          body: { username: "bob", role: "owner" },
        },
      ),
    ),
    write(
      b,
      "remove member",
      browser(
        bRemoveMember,
        { projectId, actorId: w.alice.actorId },
        { method: "DELETE" },
      ),
    ),
    write(
      b,
      "automation",
      browser(
        bAutomation,
        { projectId },
        {
          body: { automatedSubmissionsSuspended: true },
        },
      ),
    ),
    write(
      b,
      "transfer ownership",
      browser(
        bTransferOwnership,
        { projectId },
        {
          body: { username: "bob", previousOwnerRole: "member" },
        },
      ),
    ),
    write(b, "export", browser(bExport, { projectId }, { body: {} })),
    write(
      b,
      "subscribe",
      browser(bSubscribe, {}, { body: { projectId, muted: false } }),
    ),
    write(
      b,
      "grant",
      browser(
        asRoute(issueGrant),
        {},
        {
          body: {
            agentId: w.bobAgentId,
            projectId,
            actions: ["project.read", "record.read"],
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        },
      ),
    ),
    write(b, "invite", browser(asRoute(createInvitation), {}, { body: {} })),
    write(
      b,
      "import",
      browser(
        bImport,
        {},
        {
          body: { bundleId: w.vaultBundle, targetProjectId: projectId },
        },
      ),
    ),
    write(
      b,
      "import dry run",
      browser(bImportDryRun, {}, { body: { bundleId: w.vaultBundle } }),
    ),
    write(
      b,
      "import private bundle",
      browser(bImport, {}, { body: { bundleId: w.vaultBundle } }),
    ),
    write(
      b,
      "import dry run into vault",
      browser(
        bImportDryRun,
        {},
        { body: { bundleId: w.vaultBundle, targetProjectId: projectId } },
      ),
    ),

    write(v, "v1 create", v1(vCreateRecord, { id }, { body: secretDraft })),
    write(v, "v1 revise", v1(vRevise, { id: recordId }, { body: edit })),
    write(
      v,
      "v1 propose",
      v1(
        vPropose,
        { id },
        {
          body: {
            targetRef: secretQ,
            proposalKind: "general",
            title: "Intruder proposal",
            body: "Body",
            test: "Compare",
            costEstimate: "One hour",
            ...terms("private"),
          },
        },
      ),
    ),
    write(
      v,
      "v1 task",
      v1(
        vCreateTask,
        { id },
        {
          body: { title: "Intruder task", baseRevisionRef: secretQ },
        },
      ),
    ),
    write(
      v,
      "v1 claim",
      v1(vAct, { id: vaultTask, action: "claim" }, { body: {} }),
    ),
    write(
      v,
      "v1 request review",
      v1(vRequestReview, { id }, { body: { subjectRef: secretQ } }),
    ),
    ...["begin", "accept"].map((action) =>
      write(
        v,
        `v1 decide ${action}`,
        v1(
          vDecide,
          { id: vaultReview },
          {
            body: { subjectRevisionId: secretQ.revisionId, action },
          },
        ),
      ),
    ),
    write(
      v,
      "v1 correct",
      v1(
        vCorrect,
        { id },
        {
          body: { targetRef: secretQ, ...secretDraft, note: "Intruder" },
        },
      ),
    ),
    write(
      v,
      "v1 method",
      v1(
        vPublishMethod,
        { id },
        {
          body: methodBody("private", "Intruder method"),
        },
      ),
    ),
  ];
}

interface Finding {
  probe: string;
  status: number;
  problem: string;
}

/** Runs every probe and returns each one that was not cleanly refused. */
async function sweep(
  caller: Caller,
  accept: (probe: Probe, reply: Reply) => string | null = () => null,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const probe of probes()) {
    const reply = await probe.call(caller);
    const { status } = reply;
    const report = (problem: string) =>
      findings.push({ probe: probe.name, status, problem });
    if (reply.text.includes(MARKER)) report("repeats private text");
    const allowed =
      DENIED.includes(status) ||
      (probe.scoped === true && probe.access === "read" && status === 200);
    if (!allowed) report("was not refused");
    const extra = accept(probe, reply);
    if (extra) report(extra);
  }
  return findings;
}

beforeAll(async () => {
  fileRoot = await mkdtemp(join(tmpdir(), "fw-matrix-"));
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
  const sql = getWebSql();
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${randomUUID()})`;
  const account = { username: "root.admin", password: PASSWORD };
  await bootstrapFirstAdmin(sql, { ...account, displayName: "Root" });
  const signedIn = await signIn(
    new Request(`${ORIGIN}/api`, {
      method: "POST",
      headers: { origin: ORIGIN },
      body: JSON.stringify({ ...account, label: "Test" }),
    }),
  );
  rootCookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  rootActorId = ((await signedIn.json()) as Json).account.actorId;

  const alice = await addPerson("alice");
  const bob = await addPerson("bob");
  const carol = await addPerson("carol");
  const dave = await addPerson("dave");
  const erin = await addPerson("erin");
  const fay = await addPerson("fay");
  const open = await newProject(alice, "public", "An open project");
  const vault = await newProject(alice, "private", `${MARKER} project`);
  const annex = await newProject(dave, "private", "Dave's annex");
  const member = (projectId: string, target: Person, role: string) =>
    upsertMembership(sql, {
      actorId: alice.actorId,
      projectId,
      targetActorId: target.actorId,
      role: role as "member",
    });
  await member(vault, carol, "reviewer");
  await member(vault, dave, "member");
  await member(vault, erin, "reviewer");
  await member(open, fay, "reviewer");

  const publicQ = await newRecord(
    alice,
    open,
    draft("public", "Open question"),
  );
  const secretQ = await newRecord(
    alice,
    vault,
    draft("private", `${MARKER} question`),
  );
  const upload = await ok(
    browser(
      bUpload,
      { projectId: vault },
      {
        body: uploadForm(`${MARKER},1`, "secret.csv"),
      },
    ),
    alice,
  );
  const secretEvidence = await newRecord(alice, vault, {
    ...draft("private", `${MARKER} evidence`),
    attachments: [{ ...upload.attachment, uploadToken: upload.uploadToken }],
  });
  const secretPointsOut = await newRecord(alice, vault, {
    ...draft("private", `${MARKER} dependent`),
    links: [{ relation: "depends_on", to: publicQ.ref }],
  });
  const bridge = await newRecord(alice, open, {
    ...draft("public", "Open bridge", "gap"),
    links: [{ relation: "depends_on", to: secretQ.ref }],
  });
  const method = await ok(
    v1(
      vPublishMethod,
      { id: vault },
      {
        body: methodBody("private", `${MARKER} method`),
      },
    ),
    alice,
  );
  const tool = await ok(
    browser(
      bPublishTool,
      { projectId: vault },
      {
        body: toolBody("private", `${MARKER} tool`),
      },
    ),
    alice,
  );
  const task = await ok(
    browser(
      bCreateTask,
      { projectId: vault },
      {
        body: { title: `${MARKER} task`, baseRevisionRef: secretQ.ref },
      },
    ),
    alice,
  );
  const review = await ok(
    browser(
      bRequestReview,
      { projectId: vault },
      {
        body: { subjectRef: secretQ.ref },
      },
    ),
    alice,
  );
  const conclusion = await ok(
    browser(
      bCreateConclusion,
      { projectId: vault },
      {
        body: { subjectRef: secretQ.ref },
      },
    ),
    alice,
  );
  const openBundle = await ok(
    browser(bExport, { projectId: open }, { body: {} }),
    alice,
  );
  const vaultBundle = await ok(
    browser(bExport, { projectId: vault }, { body: {} }),
    alice,
  );
  await syncSearchIndexFromChanges(sql);
  await fanOutPendingNotifications(sql, { limit: 1000 });

  const { agentId: bobAgentId } = await registerAgent(sql, {
    ownerActorId: bob.actorId,
    displayName: "Bob's agent",
  });
  const narrow = await newAgent(alice, open, ["project.read", "record.read"]);
  const worker = await newAgent(alice, open);
  const expired = await newAgent(alice, vault, ALL_AGENT_ACTIONS, 1_500);
  const revoked = await newAgent(alice, vault);
  const paused = await newAgent(alice, vault);
  const ownerSuspended = await newAgent(dave, annex);
  w = {
    alice,
    bob,
    carol,
    dave,
    erin,
    fay,
    open,
    vault,
    publicQ: publicQ.ref,
    bridge: bridge.ref,
    secretQ: secretQ.ref,
    secretEvidence: secretEvidence.ref,
    secretPointsOut: secretPointsOut.ref,
    secretMethod: method.revision.ref,
    secretTool: tool.revision.ref,
    attachment: upload.attachment,
    uploadToken: upload.uploadToken,
    vaultTask: task.taskId,
    vaultReview: review.reviewId,
    vaultConclusion: conclusion.conclusionId,
    openBundle: openBundle.bundleId,
    vaultBundle: vaultBundle.bundleId,
    bobAgentId,
    narrow,
    worker,
    expired,
    revoked,
    paused,
    ownerSuspended,
  };
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await closeWebSql();
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
  await admin.end({ timeout: 5 });
  await rm(fileRoot, { recursive: true, force: true });
});

describe("the matrix is aimed at real, readable targets", () => {
  test("the owner reads every probed target, and they carry the marker", async () => {
    const seen: string[] = [];
    for (const probe of probes()) {
      if (probe.access !== "read" || probe.name === "invitations") continue;
      const reply = await probe.call(w.alice);
      expect([probe.name, reply.status]).toEqual([probe.name, 200]);
      if (reply.text.includes(MARKER)) seen.push(probe.name);
    }
    // Without these the "no private text" checks below would prove nothing.
    expect(seen).toEqual(
      expect.arrayContaining([
        "project",
        "records",
        "record",
        "revision",
        "attachment",
        "task",
        "review",
        "methods",
        "method",
        "tool",
        "search",
        "projects",
        "v1 project",
        "v1 record",
        "v1 tasks",
        "v1 search",
      ]),
    );
  });

  test("members who are about to lose access can read the vault now", async () => {
    for (const person of [w.carol, w.dave, w.erin]) {
      const project = await browser(bGetProject, { projectId: w.vault })(
        person,
      );
      expect(project.status).toBe(200);
      const inbox = await browser(bInbox, {})(person);
      expect(inbox.text).toContain(MARKER);
    }
    for (const agent of [w.expired, w.revoked, w.paused]) {
      const project = await v1(vGetProject, { id: w.vault })(agent);
      expect(project.status).toBe(200);
    }
    const annex = await v1(vListProjects, {})(w.ownerSuspended);
    expect(annex.status).toBe(200);
  });
});

describe("callers who must be refused", () => {
  beforeAll(async () => {
    const sql = getWebSql();
    const removed = await browser(
      bRemoveMember,
      { projectId: w.vault, actorId: w.carol.actorId },
      { method: "DELETE" },
    )(w.alice);
    expect(removed.status).toBe(200);
    // Dave keeps a live session row, so only the suspension can stop him.
    await sql`update actors set suspended_at = now()
      where id = ${w.dave.actorId}`;
    const [session] = await sql<{ live: number }[]>`
      select count(*)::int as live from sessions
      where actor_id = ${w.dave.actorId} and revoked_at is null
        and expires_at > now()`;
    expect(session?.live).toBeGreaterThan(0);
    const { alice } = w;
    await revokeAgentGrant(sql, {
      ownerActorId: alice.actorId,
      grantId: w.revoked.grantId,
    });
    await setAgentGrantPaused(sql, {
      ownerActorId: alice.actorId,
      grantId: w.paused.grantId,
      paused: true,
    });
    // Let the short-lived grant lapse.
    await new Promise((done) => setTimeout(done, 1_600));
  });

  const untouched = async (run: () => Promise<Finding[]>) => {
    const before = await fingerprint();
    const findings = await run();
    expect(findings).toEqual([]);
    expect(await fingerprint()).toEqual(before);
  };

  test("an anonymous visitor reads nothing private and writes nothing", async () => {
    await untouched(() =>
      sweep(ANONYMOUS, (probe, { status }) =>
        probe.access === "write" && status !== 401
          ? "anonymous write was not 401"
          : null,
      ),
    );
  }, 120_000);

  test("an unrelated signed-in person reads nothing private and writes nothing", async () => {
    await untouched(() => sweep(w.bob));
  }, 120_000);

  test("a removed member loses every read and write at once", async () => {
    await untouched(() => sweep(w.carol));
  }, 120_000);

  test("a suspended account is refused even with a live session", async () => {
    await untouched(() =>
      sweep(w.dave, (probe, { status }) =>
        probe.access === "write" && status !== 401
          ? "suspended write was not 401"
          : null,
      ),
    );
  }, 120_000);

  test.each([
    ["expired"],
    ["revoked"],
    ["paused"],
    ["ownerSuspended"],
  ] as const)(
    "an agent with a %s grant is refused everywhere",
    async (which) => {
      await untouched(() =>
        sweep(w[which], (probe, { status }) =>
          probe.surface === "v1" && status !== 401
            ? "dead token was not 401"
            : null,
        ),
      );
    },
    120_000,
  );

  test.each([["narrow"], ["worker"]] as const)(
    "a live %s grant on another project never reaches the vault",
    async (which) => {
      await untouched(() =>
        sweep(w[which], (probe, { status }) =>
          probe.surface === "v1" && probe.access === "write" && status === 401
            ? "a live token should be refused by scope, not as unknown"
            : null,
        ),
      );
    },
    120_000,
  );

  test("a private project answers exactly like one that does not exist", async () => {
    const ghost = randomUUID();
    const pairs: [string, (id: string) => Call][] = [
      ["conclusions", (projectId) => browser(bListConclusions, { projectId })],
      ["duplicates", (projectId) => browser(bDuplicateSources, { projectId })],
      ["project", (projectId) => browser(bGetProject, { projectId })],
      ["records", (projectId) => browser(bListRecords, { projectId })],
      ["methods", (projectId) => browser(bListMethods, { projectId })],
      [
        "review queue",
        (id) => browser(bReviewQueue, {}, { query: `?projectId=${id}` }),
      ],
      [
        "work queue",
        (id) => browser(bWorkQueue, {}, { query: `?projectId=${id}` }),
      ],
      [
        "search",
        (id) => browser(bSearch, {}, { query: `?q=${MARKER}&projectId=${id}` }),
      ],
      ["v1 project", (id) => v1(vGetProject, { id })],
      ["v1 records", (id) => v1(vListRecords, { id })],
      ["v1 changes", (id) => v1(vChanges, { id })],
      ["v1 tasks", (id) => v1(vListTasks, { id })],
      ["v1 methods", (id) => v1(vListMethods, { id })],
      ["v1 reviews", (id) => v1(vListReviews, { id })],
    ];
    const shape = ({ status, body }: Reply) => {
      const { requestId: _a, ...rest } = body ?? {};
      const error = rest.error
        ? (({ requestId: _b, ...inner }) => inner)(rest.error)
        : undefined;
      return JSON.stringify({ status, ...rest, ...(error && { error }) });
    };
    const oracles: string[] = [];
    for (const caller of [ANONYMOUS, w.bob, w.carol]) {
      for (const [name, at] of pairs) {
        const real = shape(await at(w.vault)(caller));
        const absent = shape(await at(ghost)(caller));
        if (real !== absent) oracles.push(`${caller.kind}: ${name}`);
      }
    }
    expect(oracles).toEqual([]);
  }, 60_000);

  test("a bearer token is never accepted in place of a session cookie", async () => {
    for (const probe of probes()) {
      if (probe.surface !== "browser" || probe.access !== "write") continue;
      const reply = await probe.call(w.worker);
      expect([probe.name, reply.status]).toEqual([probe.name, 401]);
    }
  }, 60_000);

  test("a read-only grant cannot write to its own project either", async () => {
    const { open, publicQ, narrow } = w;
    const id = open;
    const body = draft("public", "Narrow write");
    const attempts: Call[] = [
      v1(vCreateRecord, { id }, { body }),
      v1(
        vRevise,
        { id: publicQ.recordId },
        {
          body: { ...body, baseRevisionId: publicQ.revisionId },
        },
      ),
      v1(
        vCreateTask,
        { id },
        {
          body: { title: "Narrow task", baseRevisionRef: publicQ },
        },
      ),
      v1(vRequestReview, { id }, { body: { subjectRef: publicQ } }),
      v1(vPublishMethod, { id }, { body: methodBody("public", "Narrow") }),
      v1(
        vCorrect,
        { id },
        {
          body: { targetRef: publicQ, ...body, note: "Narrow" },
        },
      ),
      v1(
        vPropose,
        { id },
        {
          body: {
            targetRef: publicQ,
            proposalKind: "general",
            title: "Narrow proposal",
            body: "Body",
            test: "Compare",
            costEstimate: "One hour",
            ...terms("public"),
          },
        },
      ),
    ];
    const before = await fingerprint();
    for (const attempt of attempts) {
      const reply = await attempt(narrow);
      expect(reply.status, reply.text).toBe(403);
    }
    expect(await fingerprint()).toEqual(before);
    expect((await v1(vGetProject, { id })(narrow)).status).toBe(200);
  });

  test("suspending through the admin command ends sessions and owned tokens", async () => {
    const sql = getWebSql();
    const gus = await addPerson("gus");
    const project = await newProject(gus, "private", "Gus's project");
    const agent = await newAgent(gus, project);
    expect((await v1(vGetProject, { id: project })(agent)).status).toBe(200);
    expect((await v1(vGetProject, { id: project })(gus)).status).toBe(200);
    await suspendAccount(sql, {
      adminActorId: rootActorId,
      targetActorId: gus.actorId,
    });
    expect((await v1(vGetProject, { id: project })(agent)).status).toBe(401);
    expect((await v1(vGetProject, { id: project })(gus)).status).toBe(404);
    const write = await browser(
      bCreateRecord,
      { projectId: project },
      {
        body: draft("private", "After suspension"),
      },
    )(gus);
    expect(write.status).toBe(401);
    const again = await signIn(
      new Request(`${ORIGIN}/api`, {
        method: "POST",
        headers: { origin: ORIGIN },
        body: JSON.stringify({
          username: "gus",
          password: PASSWORD,
          label: "Again",
        }),
      }),
    );
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.headers.get("set-cookie")).toBeNull();
  });
});

describe("mixed-visibility links", () => {
  const outsiders = (): [string, Caller][] => [
    ["anonymous", ANONYMOUS],
    ["unrelated", w.bob],
    ["removed", w.carol],
    ["suspended", w.dave],
    ["narrow agent", w.narrow],
    ["worker agent", w.worker],
  ];

  test("the owner sees the link in both directions", async () => {
    const out = await v1(vGetRecord, { id: w.bridge.recordId })(w.alice);
    expect(out.body.record.outgoingLinks).toHaveLength(1);
    const into = await v1(vGetRecord, { id: w.publicQ.recordId })(w.alice);
    expect(into.text).toContain(w.secretPointsOut.recordId);
  });

  test("a public record never shows a link to or from private work", async () => {
    const hidden = [
      MARKER,
      w.secretQ.recordId,
      w.secretQ.revisionId,
      w.secretPointsOut.recordId,
      w.secretPointsOut.revisionId,
    ];
    const leaks: string[] = [];
    for (const [who, caller] of outsiders()) {
      const reads: [string, Call][] = [
        ["v1 bridge", v1(vGetRecord, { id: w.bridge.recordId })],
        ["v1 target", v1(vGetRecord, { id: w.publicQ.recordId })],
        ["v1 list", v1(vListRecords, { id: w.open })],
        ["v1 history", v1(vListRevisions, { id: w.bridge.recordId })],
        ["v1 changes", v1(vChanges, { id: w.open })],
        ["v1 project", v1(vGetProject, { id: w.open })],
      ];
      if (caller.kind !== "agent") {
        reads.push(
          ["bridge", browser(bGetRecord, { recordId: w.bridge.recordId })],
          ["target", browser(bGetRecord, { recordId: w.publicQ.recordId })],
          ["list", browser(bListRecords, { projectId: w.open })],
          [
            "revision",
            browser(bGetRevision, {
              recordId: w.bridge.recordId,
              revisionId: w.bridge.revisionId,
            }),
          ],
          [
            "summary",
            browser(bQuestionSummary, { recordId: w.publicQ.recordId }),
          ],
          ["search", browser(bSearch, {}, { query: "?q=bridge" })],
        );
      }
      for (const [name, call] of reads) {
        const reply = await call(caller);
        // History needs a caller; someone with no valid session is turned away.
        const turnedAway =
          reply.status === 401 && (who === "anonymous" || who === "suspended");
        if (turnedAway) continue;
        expect([who, name, reply.status]).toEqual([who, name, 200]);
        for (const secret of hidden) {
          if (reply.text.includes(secret)) leaks.push(`${who}: ${name}`);
        }
        if (name.endsWith("bridge")) {
          expect(reply.body.record.outgoingLinks).toEqual([]);
        }
        if (name.endsWith("target")) {
          expect(reply.body.record.incomingLinks).toEqual([]);
        }
      }
    }
    expect(leaks).toEqual([]);
  }, 60_000);

  test("link counts do not reveal a hidden link", async () => {
    const counts: [string, number][] = [];
    for (const [who, caller] of outsiders()) {
      const list = await v1(vListRecords, { id: w.open })(caller);
      const row = list.body.records.find(
        (each: Json) => each.ref.recordId === w.bridge.recordId,
      );
      counts.push([who, row?.outgoingLinkCount]);
    }
    expect(counts).toEqual(outsiders().map(([who]) => [who, 0]));
  });

  test("nobody without access can link to private work, or learn it exists", async () => {
    const before = await fingerprint();
    const linkTo = (to: Ref) => ({
      ...draft("public", "Probe link"),
      links: [{ relation: "depends_on", to }],
    });
    const ghost = {
      ...w.secretQ,
      recordId: randomUUID(),
      revisionId: randomUUID(),
    };
    const shape = ({ status, body }: Reply) => [
      status,
      body?.error?.code ?? body?.code,
    ];
    // Fay may write to the open project, but cannot read the vault.
    const real = await browser(
      bCreateRecord,
      { projectId: w.open },
      {
        body: linkTo(w.secretQ),
      },
    )(w.fay);
    const absent = await browser(
      bCreateRecord,
      { projectId: w.open },
      {
        body: linkTo(ghost),
      },
    )(w.fay);
    expect(shape(real)).toEqual([403, "forbidden"]);
    expect(shape(absent)).toEqual(shape(real));
    const agentReal = await v1(
      vCreateRecord,
      { id: w.open },
      {
        body: linkTo(w.secretQ),
      },
    )(w.worker);
    const agentAbsent = await v1(
      vCreateRecord,
      { id: w.open },
      {
        body: linkTo(ghost),
      },
    )(w.worker);
    expect(shape(agentReal)).toEqual([403, "forbidden"]);
    expect(shape(agentAbsent)).toEqual(shape(agentReal));
    for (const reply of [real, absent, agentReal, agentAbsent]) {
      expect(reply.text).not.toContain(MARKER);
    }
    expect(await fingerprint()).toEqual(before);
  });
});

describe("attachment digests", () => {
  test("knowing a private digest never lets another project attach or read it", async () => {
    const { attachment, uploadToken, fay, bob, open } = w;
    const bobs = await newProject(bob, "private", "Bob's project");
    const own = await ok(
      browser(bUpload, { projectId: open }, { body: uploadForm("mine") }),
      fay,
    );
    const before = await fingerprint();
    const tokens = [undefined, uploadToken, own.uploadToken, "1.00", 7];
    for (const [person, projectId] of [
      [fay, open],
      [bob, bobs],
    ] as const) {
      for (const token of tokens) {
        const stolen = {
          ...draft("public", "Hijack"),
          attachments: [
            {
              ...attachment,
              ...(token !== undefined && { uploadToken: token }),
            },
          ],
        };
        const reply = await browser(
          bCreateRecord,
          { projectId },
          {
            body: stolen,
          },
        )(person);
        expect([reply.status, reply.body?.error?.code]).toEqual([
          403,
          "forbidden",
        ]);
      }
    }
    const viaAgent = await v1(
      vCreateRecord,
      { id: open },
      {
        body: { ...draft("public", "Hijack"), attachments: [attachment] },
      },
    )(w.worker);
    expect(viaAgent.status).toBeGreaterThanOrEqual(400);
    expect(await fingerprint()).toEqual(before);
    const [holders] = await getWebSql()<{ n: number }[]>`
      select count(distinct r.project_id)::int as n
      from revision_assets f join record_revisions r
        on r.origin_id = f.origin_id and r.id = f.revision_id
      where f.sha256 = ${attachment.sha256}`;
    expect(holders?.n).toBe(1);
  });
});

describe("agents never approve work or accept conclusions", () => {
  test("an agent cannot decide its own review, and neither can its owner", async () => {
    const { open, worker, alice, fay } = w;
    const sql = getWebSql();
    const created = await ok(
      v1(
        vCreateRecord,
        { id: open },
        {
          body: draft("public", "Agent result", "result"),
        },
      ),
      worker,
    );
    const subject: Ref = created.revision.ref;
    const review = await ok(
      v1(vRequestReview, { id: open }, { body: { subjectRef: subject } }),
      worker,
    );
    const { reviewId } = review;
    const decision = (action: string) => ({
      subjectRevisionId: subject.revisionId,
      action,
    });
    for (const action of ["begin", "accept", "reject"]) {
      for (const caller of [worker, w.narrow, alice]) {
        const reply = await v1(
          vDecide,
          { id: reviewId },
          {
            body: decision(action),
          },
        )(caller);
        expect([action, caller.kind, reply.status]).toEqual([
          action,
          caller.kind,
          403,
        ]);
      }
      const viaBrowser = await browser(
        bDecide,
        { reviewId },
        {
          body: decision(action),
        },
      )(worker);
      expect(viaBrowser.status).toBe(401);
    }
    // Below the routes: the service refuses an agent identity outright.
    const identity = {
      type: "agent" as const,
      actorId: worker.agentId,
      model: MODEL,
    };
    await expect(
      decideReview(sql, {
        identity,
        operationId: randomUUID(),
        reviewId,
        subjectRevisionId: subject.revisionId,
        action: "accept",
      }),
    ).rejects.toMatchObject({ status: 403 });
    const [state] = await sql<{ state: string }[]>`
      select state from reviews where id = ${reviewId}`;
    expect(state?.state).toBe("requested");

    // An independent reviewer still can, so the refusals above are real.
    const begin = await v1(
      vDecide,
      { id: reviewId },
      {
        body: decision("begin"),
      },
    )(fay);
    expect(begin.status, begin.text).toBe(200);
    const accept = await v1(
      vDecide,
      { id: reviewId },
      {
        body: decision("accept"),
      },
    )(fay);
    expect(accept.body).toMatchObject({ state: "approved" });

    const conclusion = await ok(
      browser(
        bCreateConclusion,
        { projectId: open },
        {
          body: { subjectRef: subject },
        },
      ),
      alice,
    );
    const { conclusionId } = conclusion;
    const move = (action: string) =>
      browser(bTransition, { conclusionId }, { body: { action, reviewId } });
    expect((await move("submit-for-review")(alice)).status).toBeLessThan(500);
    for (const caller of [worker, w.narrow]) {
      expect((await move("accept")(caller)).status).toBe(401);
    }
    // The owner of the agent that wrote the work is not independent of it.
    expect((await move("accept")(alice)).status).toBe(403);
    await expect(
      transitionConclusionState(sql, {
        identity,
        operationId: randomUUID(),
        conclusionId,
        action: "accept",
        reviewId,
      }),
    ).rejects.toMatchObject({ status: 403 });
    const listed = await browser(bListConclusions, { projectId: open })(alice);
    const [row] = listed.body.conclusions.filter(
      (each: Json) => each.conclusionId === conclusionId,
    );
    expect(row).toBeDefined();
    expect(row.state).not.toBe("accepted");
  }, 60_000);
});
