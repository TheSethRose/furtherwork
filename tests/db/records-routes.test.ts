import { createHash, randomUUID } from "node:crypto";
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
import { POST as upload } from "../../apps/web/app/api/projects/[projectId]/attachments/route";
import {
  POST as createRecord,
  GET as listRecords,
} from "../../apps/web/app/api/projects/[projectId]/records/route";
import { GET as getProject } from "../../apps/web/app/api/projects/[projectId]/route";
import { POST as createProject } from "../../apps/web/app/api/projects/route";
import { GET as getRevision } from "../../apps/web/app/api/records/[recordId]/revisions/[revisionId]/route";
import { GET as listRevisions } from "../../apps/web/app/api/records/[recordId]/revisions/route";
import {
  GET as getRecord,
  POST as reviseRecord,
} from "../../apps/web/app/api/records/[recordId]/route";
import { GET as download } from "../../apps/web/app/api/revisions/[originId]/[revisionId]/attachments/[name]/route";
import { POST as createV1 } from "../../apps/web/app/api/v1/projects/[id]/records/route";
import { GET as listV1 } from "../../apps/web/app/api/v1/records/[id]/revisions/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  apiHandler,
  signUploadToken,
  verifyUploadToken,
} from "../../apps/web/server/http";
import { bootstrapFirstAdmin } from "../../packages/core/src/access";
import { CommandError } from "../../packages/db/src/operations";

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const MAX_BYTES = 1000;
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });

interface Options {
  cookie?: string | undefined;
  body?: unknown;
  query?: string;
  headers?: Record<string, string>;
}
interface Person {
  cookie: string;
  actorId: string;
}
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

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function send<Params>(
  route: Route<Params>,
  params: Params,
  { cookie, body, query = "", headers }: Options = {},
): Promise<Response> {
  const raw = body instanceof FormData || body instanceof Uint8Array;
  const request = new Request(`${ORIGIN}/api${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: ORIGIN, ...(cookie && { cookie }), ...headers },
    ...(body !== undefined && {
      body: raw ? (body as FormData) : JSON.stringify(body),
    }),
  });
  return route(request, { params: Promise.resolve(params) });
}

async function call<Params>(
  route: Route<Params>,
  params: Params,
  options?: Options,
): Promise<Reply> {
  const response = await send(route, params, options);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { status, headers } = response;
  return { status, headers, body: await response.json() };
}

const cookieOf = (response: Response) =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

async function post(
  route: (request: Request) => Promise<Response>,
  body: unknown,
  cookie?: string,
): Promise<{ cookie: string; body: Reply["body"] }> {
  const response = await send(route, {}, { body, cookie });
  expect(response.status).toBeLessThan(300);
  return { cookie: cookieOf(response), body: await response.json() };
}

async function addPerson(username: string, root: string): Promise<Person> {
  const invite = await post(createInvitation, {}, root);
  const { cookie, body } = await post(register, {
    inviteToken: invite.body.token,
    username,
    displayName: username,
    password: PASSWORD,
  });
  return { cookie, actorId: body.account.actorId };
}

async function newProject(
  { cookie }: Person,
  visibility = "private",
): Promise<string> {
  const { body } = await post(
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

const question = (title = "Why does it drift?") => ({
  content: { kind: "question", title, body: "Body" },
  visibility: "private",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
});
const draft = (extra: object = {}) => ({
  operationId: randomUUID(),
  ...question(),
  ...extra,
});

async function newRecord(
  projectId: string,
  extra: object = {},
  { cookie }: Person = alice,
) {
  const reply = await call(
    createRecord,
    { projectId },
    { cookie, body: draft(extra) },
  );
  expect(reply.status).toBe(201);
  return reply.body;
}

const revise = (
  recordId: string,
  body: object,
  { cookie }: Person = alice,
): Promise<Reply> => call(reviseRecord, { recordId }, { cookie, body });

function uploadFile(
  projectId: string,
  text: string,
  { name = "data.csv", type = "text/csv", person = alice } = {},
): Promise<Reply> {
  const body = new FormData();
  body.append("file", new File([text], name, { type }));
  return call(upload, { projectId }, { cookie: person.cookie, body });
}

/** The file entry a client sends back with a draft. */
const attach = ({ body }: Reply) => ({
  ...body.attachment,
  uploadToken: body.uploadToken,
});

const apiError = (code: string, retryable = false) => ({
  error: {
    code,
    message: expect.any(String),
    requestId: expect.any(String),
    retryable,
  },
});

beforeEach(async () => {
  schema = `records_routes_${randomUUID().replaceAll("-", "")}`;
  fileRoot = await mkdtemp(join(tmpdir(), "fw-routes-"));
  await admin.unsafe(`create schema "${schema}"`);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("search_path", schema);
  vi.stubEnv("DATABASE_URL", scoped.toString());
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("FILE_ROOT", fileRoot);
  vi.stubEnv("MAX_UPLOAD_BYTES", String(MAX_BYTES));
  vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
  vi.spyOn(console, "log").mockImplementation(() => {});
  await migrate(getWebSql(), await loadMigrations());
  await getWebSql()`insert into installation (id) values (${randomUUID()})`;
  await bootstrapFirstAdmin(getWebSql(), {
    username: "root.admin",
    displayName: "Root",
    password: PASSWORD,
  });
  const root = await post(signIn, {
    username: "root.admin",
    password: PASSWORD,
    label: "Test",
  });
  alice = await addPerson("alice", root.cookie);
  bob = await addPerson("bob", root.cookie);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWebSql();
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
  await rm(fileRoot, { recursive: true, force: true });
});

afterAll(() => admin.end({ timeout: 5 }));

describe("projects and records", () => {
  test("a project shows its live role and hides when private", async () => {
    const open = await newProject(alice, "public");
    const hidden = await newProject(alice);
    const read = (projectId: string, cookie?: string) =>
      call(getProject, { projectId }, { cookie });
    expect(await read(hidden, alice.cookie)).toMatchObject({
      status: 200,
      body: { project: { id: hidden }, currentRole: "owner" },
    });
    for (const cookie of [undefined, bob.cookie]) {
      expect(await read(open, cookie)).toMatchObject({
        status: 200,
        body: { project: { id: open }, currentRole: null },
      });
      expect(await read(hidden, cookie)).toMatchObject({
        status: 404,
        body: apiError("not_found"),
      });
    }
    expect((await read("nope")).status).toBe(422);
  });

  test("create, list, and read a question", async () => {
    const projectId = await newProject(alice, "public");
    const shared = await newRecord(projectId, { visibility: "public" });
    const secret = await newRecord(projectId);
    expect(shared).toMatchObject({
      revision: { projectId, content: question().content },
      links: [],
      attachments: [],
      replayed: false,
    });
    expect(shared.operationId).toBe(shared.revision.operationId);

    const list = async (query: string, cookie?: string) =>
      call(listRecords, { projectId }, { query, cookie });
    expect((await list("", alice.cookie)).body.records).toHaveLength(2);
    expect((await list("?kind=&limit=1", alice.cookie)).body.records).toEqual([
      expect.objectContaining({ ref: secret.revision.ref }),
    ]);
    expect((await list("?kind=question")).body.records).toEqual([
      expect.objectContaining({ ref: shared.revision.ref }),
    ]);
    expect((await list("?kind=gap")).body.records).toEqual([]);
    for (const bad of ["?kind=nope", "?limit=0", "?limit=x"]) {
      expect(await list(bad)).toMatchObject({
        status: 422,
        body: apiError("validation_failed"),
      });
    }

    const { recordId, originId } = shared.revision.ref;
    for (const query of ["", `?originId=${originId}`]) {
      const found = await call(getRecord, { recordId }, { query });
      expect(found.body.record).toMatchObject({
        revision: shared.revision,
        revisionCount: 1,
      });
    }
    const missing = [
      [recordId, `?originId=${randomUUID()}`],
      [secret.revision.ref.recordId, ""],
    ] as const;
    for (const [id, query] of missing) {
      const reply = await call(getRecord, { recordId: id }, { query });
      expect(reply.status).toBe(404);
    }
  });

  test("a write needs a session, a same-origin request, and rights", async () => {
    const projectId = await newProject(alice);
    const write = (options: Options) =>
      call(createRecord, { projectId }, { body: draft(), ...options });
    expect(await write({})).toMatchObject({
      status: 401,
      body: apiError("unauthorized"),
    });
    const headers = { origin: "https://evil.example" };
    for (const options of [
      { cookie: alice.cookie, headers },
      { cookie: bob.cookie },
    ]) {
      expect(await write(options)).toMatchObject({
        status: 403,
        body: apiError("forbidden"),
      });
    }
  });

  test("the body cannot choose the author and needs an operation ID", async () => {
    const projectId = await newProject(alice);
    const { cookie } = alice;
    const write = (body: object, headers = {}) =>
      call(createRecord, { projectId }, { cookie, body, headers });
    const identity = { type: "person", actorId: bob.actorId };
    expect((await write(draft({ identity }))).status).toBe(422);
    const missing = await write(question());
    expect(missing).toMatchObject({
      status: 422,
      body: apiError("validation_failed"),
    });
    expect(missing.body.error.fieldIssues).toEqual([
      { path: "idempotency-key", message: expect.any(String) },
    ]);
    const key = { "idempotency-key": "nope" };
    expect((await write(draft(), key)).status).toBe(422);
  });

  test("a retry replays, and a reused ID for other work conflicts", async () => {
    const projectId = await newProject(alice);
    const headers = { "idempotency-key": randomUUID() };
    const write = (title: string) =>
      call(
        createRecord,
        { projectId },
        { cookie: alice.cookie, body: question(title), headers },
      );
    const first = await write("One");
    expect(first).toMatchObject({ status: 201, body: { replayed: false } });
    expect(await write("One")).toMatchObject({
      status: 200,
      body: { ...first.body, replayed: true },
    });
    expect(await write("Two")).toMatchObject({
      status: 409,
      body: apiError("idempotency_conflict"),
    });
  });

  test("a stale edit gets the current revision back", async () => {
    const projectId = await newProject(alice);
    const { revision } = await newRecord(projectId);
    const { recordId, revisionId: baseRevisionId } = revision.ref;
    const edit = draft({ projectId, baseRevisionId });
    const second = await revise(recordId, edit);
    expect(second).toMatchObject({
      status: 201,
      body: { replayed: false, revision: { parents: [revision.ref] } },
    });
    expect(await revise(recordId, edit)).toMatchObject({
      status: 200,
      body: { ...second.body, replayed: true },
    });
    const stale = await revise(recordId, draft({ projectId, baseRevisionId }));
    expect(stale.status).toBe(409);
    expect(stale.body.current).toEqual(second.body.revision);
    expect(versionConflictErrorSchema.parse(stale.body.error)).toMatchObject({
      currentRevision: second.body.revision.ref,
    });
    const gap = { kind: "gap", title: "Gap", body: "Body" };
    const changed = await revise(
      recordId,
      draft({
        projectId,
        baseRevisionId: second.body.revision.ref.revisionId,
        content: gap,
      }),
    );
    expect(changed).toMatchObject({
      status: 422,
      body: { error: { fieldIssues: [{ path: "content.kind" }] } },
    });
  });

  test("history pages oldest first and pins exact revisions", async () => {
    const projectId = await newProject(alice);
    const { cookie } = alice;
    const refs = [(await newRecord(projectId)).revision.ref];
    const { recordId, originId } = refs[0];
    for (let i = 0; i < 2; i++) {
      const baseRevisionId = refs.at(-1).revisionId;
      const reply = await revise(
        recordId,
        draft({ projectId, baseRevisionId }),
      );
      refs.push(reply.body.revision.ref);
    }
    const page = (query: string) =>
      call(listRevisions, { recordId }, { cookie, query });
    const first = await page(`?limit=2&originId=${originId}`);
    expect(first.body).toMatchObject({
      recordId,
      revisions: refs.slice(0, 2).map((ref) => ({ ref })),
      attachmentsByRevision: { [refs[0].revisionId]: [] },
      pageInfo: { limit: 2, nextCursor: expect.any(String) },
    });
    const { nextCursor } = first.body.pageInfo;
    expect((await page(`?limit=2&cursor=${nextCursor}`)).body).toMatchObject({
      revisions: [{ ref: refs[2] }],
      pageInfo: { nextCursor: null },
    });
    expect((await page("?cursor=bad")).status).toBe(422);
    expect((await call(listRevisions, { recordId })).status).toBe(404);

    const pinned = (revisionId: string, who?: string) =>
      call(getRevision, { recordId, revisionId }, { cookie: who });
    expect(
      (await pinned(refs[0].revisionId, cookie)).body.detail,
    ).toMatchObject({ revision: { ref: refs[0] }, isCurrent: false });
    expect(
      (await pinned(refs[2].revisionId, cookie)).body.detail,
    ).toMatchObject({ revision: { ref: refs[2] }, isCurrent: true });
    expect((await pinned(randomUUID(), cookie)).status).toBe(404);
    expect((await pinned(refs[0].revisionId)).status).toBe(404);
  });

  test("a busy write says when to retry, and a crash says nothing", async () => {
    const fail = (error: Error) =>
      call(
        apiHandler("test", () => Promise.reject(error)),
        {},
      );
    const busy = await fail(new CommandError("busy"));
    expect(busy).toMatchObject({
      status: 503,
      body: apiError("service_unavailable", true),
    });
    expect(busy.headers.get("retry-after")).toBe("1");
    const crash = await fail(new Error("secret detail"));
    expect(crash).toMatchObject({
      status: 500,
      body: apiError("internal_error", true),
    });
    expect(JSON.stringify(crash.body)).not.toContain("secret");
  });
});

describe("attachments", () => {
  const fetchFile = (
    { originId, revisionId }: { originId: string; revisionId: string },
    name: string,
    cookie?: string,
  ) => send(download, { originId, revisionId, name }, { cookie });

  test("upload, attach, and download with safe headers", async () => {
    const projectId = await newProject(alice);
    const html = "<script>alert(1)</script>";
    const page = await uploadFile(projectId, html, {
      name: 'a "page" é.html',
      type: "text/html",
    });
    expect(page).toMatchObject({
      status: 201,
      body: {
        attachment: { sha256: sha256(html), sizeBytes: html.length },
        uploadToken: expect.any(String),
      },
    });
    const raw = await call(
      upload,
      { projectId },
      {
        cookie: alice.cookie,
        body: new TextEncoder().encode("a,b"),
        headers: { "x-file-name": "my%20data.csv", "content-type": "text/csv" },
      },
    );
    expect(raw.body.attachment).toEqual({
      name: "my data.csv",
      sha256: sha256("a,b"),
      sizeBytes: 3,
      mediaType: "text/csv",
    });
    const { revision, attachments } = await newRecord(projectId, {
      attachments: [attach(page), attach(raw)],
    });
    expect(attachments).toEqual([page.body.attachment, raw.body.attachment]);

    const file = await fetchFile(
      revision.ref,
      page.body.attachment.name,
      alice.cookie,
    );
    expect(file.status).toBe(200);
    expect(await file.text()).toBe(html);
    expect(Object.fromEntries(file.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="a _page_ _.html"',
      "content-length": String(html.length),
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      etag: `"${sha256(html)}"`,
    });
    const csv = await fetchFile(revision.ref, "my data.csv", alice.cookie);
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(await csv.text()).toBe("a,b");

    for (const cookie of [undefined, bob.cookie]) {
      const refused = await fetchFile(revision.ref, "my data.csv", cookie);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toMatchObject(apiError("not_found"));
    }
    const absent = await fetchFile(revision.ref, "nope.csv", alice.cookie);
    expect(absent.status).toBe(404);
  });

  test("an oversize or malformed upload is refused", async () => {
    const projectId = await newProject(alice);
    const tooLarge = { status: 413, body: apiError("payload_too_large") };
    expect((await uploadFile(projectId, "x".repeat(MAX_BYTES))).status).toBe(
      201,
    );
    for (const size of [MAX_BYTES + 1, 200_000]) {
      const text = "x".repeat(size);
      expect(await uploadFile(projectId, text)).toMatchObject(tooLarge);
      const raw = await call(
        upload,
        { projectId },
        {
          cookie: alice.cookie,
          body: new TextEncoder().encode(text),
          headers: { "x-file-name": "big.bin" },
        },
      );
      expect(raw).toMatchObject(tooLarge);
    }
    const { cookie } = alice;
    const declared = await call(
      upload,
      { projectId },
      {
        cookie,
        body: new Uint8Array(1),
        headers: {
          "x-file-name": "big.bin",
          "content-length": String(MAX_BYTES + 1),
        },
      },
    );
    expect(declared).toMatchObject(tooLarge);
    for (const options of [
      { cookie, body: new FormData() },
      { cookie, body: new Uint8Array(1) },
      { cookie, body: {}, headers: { "x-file-name": "%" } },
      { cookie, body: {}, headers: { "x-file-name": "..%2Fetc" } },
    ]) {
      const reply = await call(upload, { projectId }, options);
      expect(reply.status).toBe(422);
    }
    const person = bob;
    expect((await uploadFile(projectId, "x", { person })).status).toBe(404);
    const open = await newProject(alice, "public");
    expect((await uploadFile(open, "x", { person })).status).toBe(403);
  });

  test("knowing a private file's digest does not let another project attach it", async () => {
    const projectA = await newProject(alice);
    const projectB = await newProject(bob);
    const secret = await uploadFile(projectA, "private data");
    const { attachment, uploadToken } = secret.body;
    const steal = (extra: object) =>
      call(
        createRecord,
        { projectId: projectB },
        {
          cookie: bob.cookie,
          body: draft({ attachments: [{ ...attachment, ...extra }] }),
        },
      );
    const { sha256: digest, sizeBytes } = attachment;
    const claim = {
      actorId: bob.actorId,
      projectId: projectB,
      sha256: digest,
      sizeBytes,
    };
    const expired = signUploadToken({ ...claim, ttlSeconds: -1 });
    const forged = signUploadToken(claim).replace(/.$/, (last) =>
      last === "0" ? "1" : "0",
    );
    const own = await uploadFile(projectB, "other", { person: bob });
    const attempts = [
      {},
      uploadToken,
      expired,
      forged,
      own.body.uploadToken,
      7,
    ];
    const refused = { status: 403, body: apiError("forbidden") };
    for (const attached of [false, true]) {
      if (attached)
        await newRecord(projectA, { attachments: [attach(secret)] });
      for (const token of attempts) {
        const extra = typeof token === "object" ? {} : { uploadToken: token };
        expect(await steal(extra)).toMatchObject(refused);
      }
    }
    const unknown = { sha256: sha256("never uploaded") };
    expect(await steal(unknown)).toMatchObject(refused);
    const [count] = await getWebSql()`
      select count(*)::int as n from records where project_id = ${projectB}`;
    expect(count?.n).toBe(0);

    const reupload = await uploadFile(projectB, "private data", {
      person: bob,
    });
    await newRecord(projectB, { attachments: [attach(reupload)] }, bob);
  });

  test("an upload token is bound to its actor, project, file, and time", () => {
    const claim = {
      actorId: randomUUID(),
      projectId: randomUUID(),
      sha256: sha256("x"),
      sizeBytes: 1,
    };
    const token = signUploadToken(claim);
    expect(verifyUploadToken(token, claim)).toBe(true);
    for (const change of [
      { actorId: randomUUID() },
      { projectId: randomUUID() },
      { sha256: sha256("y") },
      { sizeBytes: 2 },
    ]) {
      expect(verifyUploadToken(token, { ...claim, ...change })).toBe(false);
    }
    const [expiry, mac] = token.split(".");
    for (const bad of ["", "1", `${Number(expiry) + 1}.${mac}`, `${token}0`]) {
      expect(verifyUploadToken(bad, claim)).toBe(false);
    }
    vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
    expect(verifyUploadToken(token, claim)).toBe(false);
  });

  test("an edit keeps its files without a new upload", async () => {
    const projectId = await newProject(alice);
    const file = await uploadFile(projectId, "keep me");
    const attachments = [file.body.attachment];
    const { revision } = await newRecord(projectId, {
      attachments: [attach(file)],
    });
    const { recordId, revisionId: baseRevisionId } = revision.ref;
    expect(
      await revise(recordId, draft({ projectId, baseRevisionId, attachments })),
    ).toMatchObject({ status: 201, body: { attachments } });
    const hijack = draft({ projectId, baseRevisionId, attachments });
    expect((await revise(recordId, hijack, bob)).status).toBe(403);
  });
});

describe("/api/v1", () => {
  const create = (
    id: string,
    {
      headers,
      ...options
    }: Options & { headers?: Record<string, string> } = {},
  ) =>
    call(
      createV1,
      { id },
      {
        cookie: alice.cookie,
        body: question(),
        headers: { "idempotency-key": randomUUID(), ...headers },
        ...options,
      },
    );
  const expectError = ({ status, body, headers }: Reply) => {
    const error = apiErrorSchema.parse(body);
    expect(headers.get("x-request-id")).toBe(error.requestId);
    return [status, error.code];
  };

  test("creates a question and replays it, as the contract says", async () => {
    const id = await newProject(alice);
    const requestId = randomUUID();
    const headers = {
      "idempotency-key": randomUUID(),
      "x-request-id": requestId,
    };
    const first = await create(id, { headers });
    expect(first.status).toBe(201);
    expect(first.headers.get("x-request-id")).toBe(requestId);
    const body = createRecordResponseSchema.parse(first.body);
    expect(body).toMatchObject({
      operationId: headers["idempotency-key"],
      requestId,
      replayed: false,
    });
    expect(first.headers.get("location")).toBe(
      `/api/v1/records/${body.revision.ref.recordId}/revisions`,
    );
    const again = await create(id, { headers });
    expect(again.status).toBe(200);
    expect(createRecordResponseSchema.parse(again.body)).toEqual({
      ...body,
      replayed: true,
    });
    expect(
      expectError(await create(id, { headers, body: question("Other") })),
    ).toEqual([409, "idempotency_conflict"]);
  });

  test("every refusal is a contract error", async () => {
    const id = await newProject(alice);
    const cases: [Options, number, string][] = [
      [{ cookie: "" }, 401, "unauthorized"],
      [{ cookie: bob.cookie }, 403, "forbidden"],
      [{ headers: { origin: "https://evil.example" } }, 403, "forbidden"],
      [{ headers: { "idempotency-key": "x" } }, 422, "validation_failed"],
      [{ body: draft() }, 422, "validation_failed"],
      [{ body: [] }, 422, "validation_failed"],
    ];
    for (const [options, status, code] of cases) {
      expect(expectError(await create(id, options))).toEqual([status, code]);
    }
    const { cookie } = alice;
    const keyless = await call(createV1, { id }, { cookie, body: draft() });
    expect(expectError(keyless)).toEqual([422, "validation_failed"]);
    const badId = { "x-request-id": "00000000-0000-0000-0000-000000000000" };
    expectError(await create("nope", { headers: badId }));
  });

  test("lists history, as the contract says", async () => {
    const projectId = await newProject(alice, "public");
    const { revision } = await newRecord(projectId, { visibility: "public" });
    const { recordId: id, revisionId: baseRevisionId } = revision.ref;
    await revise(id, draft({ projectId, baseRevisionId }));
    const list = (query: string, cookie = alice.cookie) =>
      call(listV1, { id }, { cookie, query });
    const first = await list("?limit=1");
    expect(first.status).toBe(200);
    expect(first.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const page = listRecordRevisionsResponseSchema.parse(first.body);
    expect(page.revisions).toEqual([revision]);
    const next = await list(`?limit=1&cursor=${page.pageInfo.nextCursor}`);
    const last = listRecordRevisionsResponseSchema.parse(next.body);
    expect(last.revisions[0]?.parents).toEqual([revision.ref]);
    expect(last.pageInfo.nextCursor).toBeNull();

    expect(expectError(await list("", ""))).toEqual([401, "unauthorized"]);
    for (const query of ["?limit=0", "?cursor=!", "?extra=1", "?cursor=bad"]) {
      expect(expectError(await list(query))).toEqual([
        422,
        "validation_failed",
      ]);
    }
    const missing = await call(
      listV1,
      { id: randomUUID() },
      { cookie: alice.cookie },
    );
    expect(expectError(missing)).toEqual([404, "not_found"]);
  });
});
