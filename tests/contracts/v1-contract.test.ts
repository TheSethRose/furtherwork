import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { Id, RecordKind, RevisionRef } from "@furtherwork/contracts";
import {
  apiErrorSchema,
  listRecordRevisionsResponseSchema,
} from "@furtherwork/contracts/http";
import { describe, expect, test } from "vitest";
import { runHttpAgentWorkflow } from "../../examples/agents/http-cli";
import { FurtherworkClient } from "../../packages/client/src/index";

/**
 * The `/api/v1` contract, as one table.
 *
 * `template` names the server route file, so the table can prove it covers
 * every route on disk. `path` names the concrete URL a client calls, so one
 * fetch adapter can answer each one and record the hit.
 *
 * With `FURTHERWORK_URL` and `FURTHERWORK_PROJECT_ID` set, the same table is
 * replayed against a live or disposable server instead.
 */

const BASE = "https://furtherwork.example";
const TOKEN = "agent-token";

const IDS = {
  origin: "aaaaaaaa-1111-4111-8111-111111111111",
  installation: "aaaaaaaa-2222-4222-8222-222222222222",
  project: "aaaaaaaa-3333-4333-8333-333333333333",
  record: "aaaaaaaa-4444-4444-8444-444444444444",
  revision: "aaaaaaaa-5555-4555-8555-555555555555",
  otherRecord: "aaaaaaaa-6666-4666-8666-666666666666",
  otherRevision: "aaaaaaaa-7777-4777-8777-777777777777",
  task: "aaaaaaaa-8888-4888-8888-888888888888",
  review: "aaaaaaaa-9999-4999-8999-999999999999",
  agent: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  owner: "aaaaaaaa-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  operation: "aaaaaaaa-cccc-4ccc-8ccc-cccccccccccc",
  request: "aaaaaaaa-dddd-4ddd-8ddd-dddddddddddd",
  reservation: "aaaaaaaa-eeee-4eee-8eee-eeeeeeeeeeee",
} as const;

const PROJECT_ID = IDS.project as Id;
const RECORD_ID = IDS.record as Id;
const TASK_ID = IDS.task as Id;
const REVIEW_ID = IDS.review as Id;

const ref = (
  recordId: string = IDS.record,
  revisionId: string = IDS.revision,
): RevisionRef => ({
  originId: IDS.origin as Id,
  recordId: recordId as Id,
  revisionId: revisionId as Id,
});

const revisionOf = (kind: RecordKind, recordId: string = IDS.record) => ({
  schemaVersion: 1,
  ref: ref(recordId),
  projectId: IDS.project,
  operationId: IDS.operation,
  parents: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  contributors: [
    {
      type: "agent",
      actor: { originId: IDS.origin, actorId: IDS.agent },
      displayName: "Contract agent",
      model: "test-model",
      operator: { originId: IDS.origin, actorId: IDS.owner },
    },
  ],
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
  content: { kind, title: "Contract fixture", body: "Contract fixture body" },
});

const RECORD_SUMMARY = {
  ref: ref(),
  projectId: IDS.project,
  kind: "question" as RecordKind,
  title: "Contract fixture question",
  visibility: "public",
  updatedAt: "2026-01-01T00:00:00.000Z",
  attachmentCount: 0,
  outgoingLinkCount: 0,
  incomingLinkCount: 0,
};

const SEARCH_ITEM = {
  ref: ref(),
  projectId: IDS.project,
  kind: "question" as RecordKind,
  title: "Contract fixture question",
  snippet: "Contract fixture body",
  visibility: "public",
  isCurrent: true,
  withdrawn: false,
  score: 1,
  explanation: { matchedTerms: [] },
};

const WORK_ITEM = {
  taskId: IDS.task,
  projectId: IDS.project,
  title: "Contract fixture task",
  state: "open",
  exclusive: true,
  claimable: true,
  topic: null,
  estimatedMinutes: 30,
  skill: null,
  allocatedByActorId: IDS.agent,
  createdAt: "2026-01-01T00:00:00.000Z",
  baseRevisionRef: ref(),
  proposalRef: ref(IDS.otherRecord, IDS.otherRevision),
  evidenceRef: null,
  latestReservation: null,
  latestCheckpoint: null,
  lateDraftCount: 0,
};

const META = {
  installationId: IDS.installation,
  protocolVersion: "1",
  supportedProtocolVersions: ["1"],
  capabilities: ["records", "search", "tasks"],
  authModes: ["bearer_agent"],
};

const WRITE_BODY = {
  content: { kind: "question", title: "Why", body: "Because" },
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
};

const HELD = { reservationId: IDS.reservation, expectedGeneration: 1 };

interface ClientRoute {
  method: "GET" | "POST";
  /** The route file's path inside apps/web/app/api/v1. */
  template: string;
  /** The concrete URL the client calls, with `:id` placeholders. */
  path: string;
  call(client: FurtherworkClient): Promise<unknown>;
}

const ROUTES: ClientRoute[] = [
  {
    method: "GET",
    template: "/api/v1/meta",
    path: "/api/v1/meta",
    call: (client) => client.getMeta(),
  },
  {
    method: "GET",
    template: "/api/v1/projects",
    path: "/api/v1/projects",
    call: (client) => client.listProjects(),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id",
    path: "/api/v1/projects/:id",
    call: (client) => client.getProject(PROJECT_ID),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id/changes",
    path: "/api/v1/projects/:id/changes",
    call: (client) => client.listChanges(PROJECT_ID, { limit: 10 }),
  },
  {
    method: "GET",
    template: "/api/v1/search",
    path: "/api/v1/search",
    call: (client) => client.search({ q: "why", projectId: PROJECT_ID }),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id/records",
    path: "/api/v1/projects/:id/records",
    call: (client) => client.listRecords(PROJECT_ID, { limit: 10 }),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/records",
    path: "/api/v1/projects/:id/records",
    call: (client) => client.createRecord(PROJECT_ID, WRITE_BODY),
  },
  {
    method: "GET",
    template: "/api/v1/records/:id",
    path: "/api/v1/records/:id",
    call: (client) => client.getRecord(RECORD_ID),
  },
  {
    method: "POST",
    template: "/api/v1/records/:id",
    path: "/api/v1/records/:id",
    call: (client) =>
      client.reviseRecord(RECORD_ID, {
        ...WRITE_BODY,
        baseRevisionId: IDS.revision,
      }),
  },
  {
    method: "GET",
    template: "/api/v1/records/:id/revisions",
    path: "/api/v1/records/:id/revisions",
    call: (client) => client.listRevisions(RECORD_ID, { limit: 10 }),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id/tasks",
    path: "/api/v1/projects/:id/tasks",
    call: (client) => client.listTasks(PROJECT_ID, { limit: 10 }),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/tasks",
    path: "/api/v1/projects/:id/tasks",
    call: (client) =>
      client.createTask(PROJECT_ID, {
        title: "Contract fixture task",
        baseRevisionRef: ref(),
      }),
  },
  {
    method: "GET",
    template: "/api/v1/tasks/:id",
    path: "/api/v1/tasks/:id",
    call: (client) => client.getTask(TASK_ID),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/claim",
    call: (client) => client.claimTask(TASK_ID, { leaseSeconds: 900 }),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/renew",
    call: (client) => client.renewTask(TASK_ID, { ...HELD, extendSeconds: 60 }),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/release",
    call: (client) => client.releaseTask(TASK_ID, HELD),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/expire",
    call: (client) =>
      client.expireTask(TASK_ID, { reservationId: IDS.reservation }),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/checkpoint",
    call: (client) =>
      client.checkpointTask(TASK_ID, {
        ...HELD,
        ...WRITE_BODY,
        content: { kind: "attempt", title: "Draft", body: "Drafted" },
        note: {
          inputs: "none",
          method: "none",
          output: "none",
          uncertainty: "none",
          failedConditions: "none",
          nextOpenQuestion: "none",
        },
      }),
  },
  {
    method: "POST",
    template: "/api/v1/tasks/:id/:action",
    path: "/api/v1/tasks/:id/submit",
    call: (client) =>
      client.submitTask(TASK_ID, {
        ...HELD,
        ...WRITE_BODY,
        basedOnRevisionId: IDS.revision,
      }),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id/methods",
    path: "/api/v1/projects/:id/methods",
    call: (client) => client.listMethods(PROJECT_ID),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/methods",
    path: "/api/v1/projects/:id/methods",
    call: (client) => client.publishMethod(PROJECT_ID, { title: "Method" }),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/proposals",
    path: "/api/v1/projects/:id/proposals",
    call: (client) =>
      client.createProposal(PROJECT_ID, {
        targetRef: ref(),
        proposalKind: "general",
        title: "Proposal",
        body: "Body",
        test: "Test",
        costEstimate: "One session",
        ...WRITE_BODY,
      }),
  },
  {
    method: "GET",
    template: "/api/v1/projects/:id/reviews",
    path: "/api/v1/projects/:id/reviews",
    call: (client) => client.listReviews(PROJECT_ID, { limit: 10 }),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/reviews",
    path: "/api/v1/projects/:id/reviews",
    call: (client) =>
      client.requestReview(PROJECT_ID, {
        subjectRef: ref(),
        expertise: "contract",
      }),
  },
  {
    method: "POST",
    template: "/api/v1/reviews/:id/decide",
    path: "/api/v1/reviews/:id/decide",
    call: (client) =>
      client.decideReview(REVIEW_ID, {
        subjectRevisionId: IDS.revision,
        action: "accept",
      }),
  },
  {
    method: "POST",
    template: "/api/v1/projects/:id/corrections",
    path: "/api/v1/projects/:id/corrections",
    call: (client) =>
      client.recordCorrection(PROJECT_ID, {
        targetRef: ref(),
        note: "Contract fixture correction",
        ...WRITE_BODY,
      }),
  },
];

const ROOT = join(import.meta.dirname, "..", "..");
const V1_DIR = join(ROOT, "apps", "web", "app", "api", "v1");

function routeFiles(dir: string = V1_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

/** `projects/[id]/records/route.ts` becomes `/api/v1/projects/:id/records`. */
const templateOf = (file: string): string => {
  const segments = relative(V1_DIR, dirname(file))
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => segment.replace(/^\[(.+)\]$/, ":$1"));
  return `/api/v1/${segments.join("/")}`;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const pattern = (path: string) =>
  new RegExp(`^${path.replace(/:[a-z]+/g, "[^/]+")}$`);

interface Hit {
  key: string;
  headers: Record<string, string>;
}

/**
 * One fetch implementation standing in for the server: it answers the exact
 * path a route serves, and records what each call carried.
 */
function createAdapter() {
  const hits: Hit[] = [];
  const unmatched: string[] = [];
  const task = {
    generation: 0,
    checkpointRef: null as RevisionRef | null,
  };
  const reservation = (state = "active") => ({
    reservationId: IDS.reservation,
    generation: task.generation,
    claimantId: IDS.agent,
    claimantKind: "agent",
    effectiveOwnerId: IDS.owner,
    state,
    isLive: state === "active",
    claimedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T01:00:00.000Z",
    checkpointRef: task.checkpointRef,
    submittedRef: null,
  });
  const saved = (taskState: string, revisionRef: RevisionRef) => ({
    accepted: true,
    taskState,
    reservation: reservation(),
    revisionRef,
    operationId: IDS.operation,
    replayed: false,
  });
  const answer = (key: string): [unknown, number] => {
    switch (key) {
      case "GET /api/v1/meta":
        return [META, 200];
      case "GET /api/v1/projects":
        return [
          {
            projects: [
              {
                id: IDS.project,
                name: "Contract fixture project",
                visibility: "public",
                role: null,
              },
            ],
          },
          200,
        ];
      case "GET /api/v1/projects/:id":
        return [
          {
            project: {
              id: IDS.project,
              name: "Contract fixture project",
              visibility: "public",
            },
            currentRole: "owner",
            questions: [RECORD_SUMMARY],
          },
          200,
        ];
      case "GET /api/v1/projects/:id/changes":
        return [
          {
            changes: [],
            pageInfo: { nextCursor: "0", hasMore: false, limit: 10 },
          },
          200,
        ];
      case "GET /api/v1/search":
        return [
          {
            items: [SEARCH_ITEM],
            totalCount: 1,
            nextCursor: null,
            relatedRecords: [],
          },
          200,
        ];
      case "GET /api/v1/projects/:id/records":
        return [{ records: [RECORD_SUMMARY] }, 200];
      case "POST /api/v1/projects/:id/records":
        return [
          {
            revision: revisionOf("question"),
            operationId: IDS.operation,
            requestId: IDS.request,
            replayed: false,
          },
          201,
        ];
      case "GET /api/v1/records/:id":
        return [
          {
            record: {
              revision: revisionOf("question"),
              revisionCount: 1,
              attachments: [],
              outgoingLinks: [],
              incomingLinks: [],
            },
          },
          200,
        ];
      case "POST /api/v1/records/:id":
        return [
          {
            revision: revisionOf("question"),
            operationId: IDS.operation,
            requestId: IDS.request,
            replayed: false,
          },
          201,
        ];
      case "GET /api/v1/records/:id/revisions":
        return [
          {
            recordId: IDS.record,
            revisions: [revisionOf("question")],
            pageInfo: { nextCursor: null, limit: 10 },
          },
          200,
        ];
      case "GET /api/v1/projects/:id/tasks":
        return [{ tasks: [WORK_ITEM] }, 200];
      case "POST /api/v1/projects/:id/tasks":
        return [
          {
            taskId: IDS.task,
            taskState: "open",
            operationId: IDS.operation,
            replayed: false,
          },
          201,
        ];
      case "GET /api/v1/tasks/:id":
        return [
          {
            task: {
              ...WORK_ITEM,
              reservations: [],
              checkpoints: [],
              lateDrafts: [],
            },
          },
          200,
        ];
      case "POST /api/v1/tasks/:id/claim":
        task.generation += 1;
        return [
          {
            taskState: "claimed",
            reservation: reservation(),
            operationId: IDS.operation,
            replayed: false,
          },
          200,
        ];
      case "POST /api/v1/tasks/:id/renew":
        return [
          {
            taskState: "claimed",
            reservation: reservation(),
            operationId: IDS.operation,
            replayed: false,
          },
          200,
        ];
      case "POST /api/v1/tasks/:id/release":
        return [
          {
            taskState: "open",
            reservation: reservation("released"),
            operationId: IDS.operation,
            replayed: false,
          },
          200,
        ];
      case "POST /api/v1/tasks/:id/expire":
        return [
          {
            taskState: "open",
            reservation: reservation("expired"),
            operationId: IDS.operation,
            replayed: false,
          },
          200,
        ];
      case "POST /api/v1/tasks/:id/checkpoint":
        task.checkpointRef = ref();
        return [saved("checkpointed", ref()), 200];
      case "POST /api/v1/tasks/:id/submit":
        return [
          saved("submitted", ref(IDS.otherRecord, IDS.otherRevision)),
          200,
        ];
      case "GET /api/v1/projects/:id/methods":
        return [{ methods: [] }, 200];
      case "POST /api/v1/projects/:id/methods":
        return [
          {
            revision: revisionOf("method"),
            operationId: IDS.operation,
            replayed: false,
          },
          201,
        ];
      case "POST /api/v1/projects/:id/proposals":
        return [
          {
            revision: revisionOf("proposal"),
            operationId: IDS.operation,
            replayed: false,
          },
          201,
        ];
      case "GET /api/v1/projects/:id/reviews":
        return [{ reviews: [] }, 200];
      case "POST /api/v1/projects/:id/reviews":
        return [
          {
            reviewId: IDS.review,
            state: "requested",
            operationId: IDS.operation,
            replayed: false,
          },
          201,
        ];
      case "POST /api/v1/reviews/:id/decide":
        return [
          {
            reviewId: IDS.review,
            state: "accepted",
            operationId: IDS.operation,
          },
          200,
        ];
      case "POST /api/v1/projects/:id/corrections":
        return [
          {
            revision: revisionOf("result"),
            operationId: IDS.operation,
            replayed: false,
          },
          201,
        ];
      default:
        unmatched.push(key);
        return [
          {
            code: "not_found",
            message: `No route for ${key}`,
            requestId: IDS.request,
            retryable: false,
          },
          404,
        ];
    }
  };
  const fetchImpl = async (input: string, init: RequestInit) => {
    const { pathname } = new URL(input);
    const method = init.method === "POST" ? "POST" : "GET";
    const route = ROUTES.find(
      (each) => each.method === method && pattern(each.path).test(pathname),
    );
    if (!route) {
      unmatched.push(`${method} ${pathname}`);
      return json(answer(`${method} ${pathname}`)[0], 404);
    }
    const key = `${method} ${route.path}`;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      (init.headers ?? {}) as Record<string, string>,
    )) {
      headers[name.toLowerCase()] = String(value);
    }
    hits.push({ key, headers });
    const [body, status] = answer(key);
    return json(body, status);
  };
  return { fetchImpl, hits, unmatched, task };
}

const clientFor = (adapter: ReturnType<typeof createAdapter>) =>
  new FurtherworkClient({
    baseUrl: BASE,
    token: TOKEN,
    agentModel: "contract-agent",
    fetchImpl: adapter.fetchImpl,
  });

describe("v1 contract", () => {
  test("every route file on disk is declared and exports its verbs", async () => {
    const files = routeFiles();
    expect(files.length).toBeGreaterThanOrEqual(16);
    const declared = new Set(
      ROUTES.map(({ method, template }) => `${method} ${template}`),
    );
    const found = new Set<string>();
    for (const file of files) {
      const template = templateOf(file);
      const module = (await import(pathToFileURL(file).href)) as Record<
        string,
        unknown
      >;
      const verbs = ["GET", "POST"].filter(
        (verb) => typeof module[verb] === "function",
      );
      expect(verbs.length, `${template} exports no handler`).toBeGreaterThan(0);
      for (const verb of verbs) {
        const key = `${verb} ${template}`;
        expect(declared.has(key), `${key} is not in the contract table`).toBe(
          true,
        );
        found.add(key);
      }
    }
    expect(found).toEqual(declared);
  });

  test("one adapter answers every declared route, and nothing else is called", async () => {
    const adapter = createAdapter();
    const client = clientFor(adapter);
    for (const route of ROUTES) {
      const before = adapter.hits.length;
      await route.call(client);
      const keys = adapter.hits.slice(before).map(({ key }) => key);
      expect(keys, `${route.method} ${route.path}`).toContain(
        `${route.method} ${route.path}`,
      );
    }
    expect(adapter.unmatched).toEqual([]);
    expect(adapter.hits).toHaveLength(ROUTES.length);
    for (const { headers } of adapter.hits) {
      expect(headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(headers["x-agent-model"]).toBe("contract-agent");
    }
    const writes = adapter.hits.filter(({ key }) => key.startsWith("POST"));
    expect(writes.length).toBeGreaterThan(0);
    for (const { key, headers } of writes) {
      expect(headers["idempotency-key"], key).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  test("a documented response parses as the published contract says", async () => {
    const adapter = createAdapter();
    const client = clientFor(adapter);
    const page = await client.listRevisions(RECORD_ID, { limit: 10 });
    // Throws if a documented field drifts from `packages/contracts`.
    expect(listRecordRevisionsResponseSchema.parse(page)).toEqual(page);
    const meta = await client.checkCompatibility();
    expect(meta.supportedProtocolVersions).toContain("1");
    expect(meta.authModes).toContain("bearer_agent");
  });

  test("an ApiError envelope becomes the client's error fields", async () => {
    const body = {
      code: "not_found",
      message: "Unknown route",
      requestId: IDS.request,
      retryable: false,
    };
    const client = new FurtherworkClient({
      baseUrl: BASE,
      fetchImpl: async () => json(body, 404),
    });
    // The envelope itself is documented, not guessed.
    expect(apiErrorSchema.parse(body)).toEqual(body);
    const caught = await client.getMeta().catch((error: unknown) => error);
    expect(caught).toMatchObject({
      status: 404,
      code: "not_found",
      retryable: false,
      requestId: IDS.request,
    });
  });

  test("the HTTP-only CLI runs the whole agent loop", async () => {
    const adapter = createAdapter();
    const result = await runHttpAgentWorkflow(clientFor(adapter), {
      projectId: PROJECT_ID,
      query: "what question is open",
    });
    expect(adapter.unmatched).toEqual([]);
    expect(result.firstGeneration).toBe(1);
    expect(result.resumedGeneration).toBe(2);
    expect(result.taskId).toBe(IDS.task as Id);
    expect(result.checkpointRef.revisionId).toBe(IDS.revision);
    expect(result.submissionRef.recordId).toBe(IDS.otherRecord);

    const keys = adapter.hits.map(({ key }) => key);
    // Discovery, proposal, claim, checkpoint, release, resume, submit.
    expect(keys[0]).toBe("GET /api/v1/meta");
    expect(keys[1]).toBe("GET /api/v1/search");
    expect(keys).toContain("POST /api/v1/projects/:id/proposals");
    expect(keys).toContain("POST /api/v1/tasks/:id/checkpoint");
    expect(keys).toContain("POST /api/v1/tasks/:id/release");
    expect(keys).toContain("POST /api/v1/tasks/:id/submit");
    expect(
      keys.filter((key) => key === "POST /api/v1/tasks/:id/claim"),
    ).toHaveLength(2);
    // The resumed claim comes after the release, never before.
    expect(keys.lastIndexOf("POST /api/v1/tasks/:id/claim")).toBeGreaterThan(
      keys.indexOf("POST /api/v1/tasks/:id/release"),
    );
    expect(keys.lastIndexOf("POST /api/v1/tasks/:id/submit")).toBeGreaterThan(
      keys.lastIndexOf("POST /api/v1/tasks/:id/claim"),
    );
    // Each write is its own operation, so each carries its own key.
    const writeKeys = adapter.hits
      .filter(({ key }) => key.startsWith("POST"))
      .map(({ headers }) => headers["idempotency-key"]);
    expect(new Set(writeKeys).size).toBe(writeKeys.length);
  });
});

const liveUrl = process.env.FURTHERWORK_URL?.trim();
const liveProjectId = process.env.FURTHERWORK_PROJECT_ID?.trim();

describe.skipIf(!liveUrl || !liveProjectId)("live server contract", () => {
  const liveClient = () => {
    if (!liveUrl) throw new Error("FURTHERWORK_URL is not set");
    const token = process.env.FURTHERWORK_TOKEN?.trim();
    return new FurtherworkClient({
      baseUrl: liveUrl,
      ...(token ? { token } : {}),
    });
  };

  test("a live server answers every declared route", async () => {
    const client = liveClient();
    await client.checkCompatibility();
    for (const route of ROUTES) {
      // Discovery must work before anything else is trusted.
      if (route.path === "/api/v1/meta") continue;
      await expect(route.call(client)).resolves.not.toThrow();
    }
  });

  test("the HTTP-only CLI runs end to end against a live server", async () => {
    if (!liveProjectId) throw new Error("FURTHERWORK_PROJECT_ID is not set");
    const result = await runHttpAgentWorkflow(liveClient(), {
      projectId: liveProjectId as Id,
    });
    expect(result.resumedGeneration).toBeGreaterThan(result.firstGeneration);
    expect(result.submissionRef.revisionId).toBeTruthy();
  });
});
