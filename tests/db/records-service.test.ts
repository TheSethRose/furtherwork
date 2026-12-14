import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  provenanceSchema,
  type RecordContent,
  type Source,
} from "@furtherwork/contracts";
import { listRecordRevisionsResponseSchema } from "@furtherwork/contracts/http";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import {
  type CreateResearchRecordInput,
  createResearchRecord,
  getRecord,
  getRevision,
  listProjectRecords,
  listRecordRevisions,
  openAttachmentDownload,
  type ReviseResearchRecordInput,
  type RevisionPage,
  reviseResearchRecord,
  uploadAttachment,
} from "../../packages/core/src/records";
import { LocalAttachmentStore } from "../../packages/core/src/storage/local";
import type { RevisionWrite } from "../../packages/db/src/revisions";

const schema = `records_service_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const stranger = randomUUID();
const agent = randomUUID();
let open: string;
let hidden: string;
let root: string;
let store: LocalAttachmentStore;

const accessError = (code: string) => ({ name: "AccessError", code });
const commandError = (code: string) => ({ name: "CommandError", code });
const bytes = (text: string) => [new TextEncoder().encode(text)];
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const question: RecordContent = {
  kind: "question",
  title: "Why does it drift?",
  body: "Body",
};

const draft = () => ({
  operationId: randomUUID(),
  projectId: open,
  content: question,
  visibility: "public" as const,
  reuseTerms: { type: "no_reuse_granted" as const },
  provenance: { sources: [] },
});
type Overrides = Partial<
  Omit<CreateResearchRecordInput, "actorId" | "identity">
>;
const create = (overrides: Overrides = {}, actorId = alice) =>
  createResearchRecord(sql, { actorId, store, ...draft(), ...overrides });
const revise = (
  { revision }: RevisionWrite,
  overrides: Partial<
    Omit<ReviseResearchRecordInput, "actorId" | "identity">
  > = {},
  actorId = alice,
) =>
  reviseResearchRecord(sql, {
    actorId,
    store,
    ...draft(),
    recordId: revision.ref.recordId,
    baseRevisionId: revision.ref.revisionId,
    ...overrides,
  });
const upload = (text: string, filename = "data.csv", actorId = alice) =>
  uploadAttachment(store, sql, {
    actorId,
    projectId: open,
    stream: bytes(text),
    filename,
    mediaType: "text/csv",
    maxBytes: 100,
  });
const list = (viewerActorId: string | null, projectId = open) =>
  listProjectRecords(sql, { viewerActorId, projectId });
const stagedFiles = () => readdir(join(root, "staging")).catch(() => []);
const history = (
  viewerActorId: string | null,
  recordId: string,
  rest: { limit?: number; cursor?: string } = {},
) => listRecordRevisions(sql, { viewerActorId, recordId, ...rest });
const ids = (page: RevisionPage | null) =>
  page?.revisions.map(({ ref }) => ref.revisionId);

async function readAll(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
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
    (${stranger}, 'human', 'Stranger', null),
    (${agent}, 'agent', 'Helper', ${alice})`;
  root = await mkdtemp(join(tmpdir(), "records-service-"));
  store = new LocalAttachmentStore({ rootDir: root });
});

beforeEach(async () => {
  open = await addProject("public", [
    [alice, "owner"],
    [bob, "member"],
  ]);
  hidden = await addProject("private", [[alice, "owner"]]);
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("records", () => {
  test("research grows from one question and no tasks", async () => {
    const start = await create();
    const to = start.revision.ref;
    const add = (
      content: RecordContent,
      relation: "depends_on" | "contradicts",
      target = to,
    ) => create({ content, links: [{ relation, to: target }] });
    const claim = { title: "Title", body: "Body" };
    await add({ kind: "assumption", ...claim }, "depends_on");
    await add(
      { kind: "attempt", ...claim, details: { outcome: "failed" } },
      "depends_on",
    );
    await add(
      { kind: "evidence", ...claim, details: { basis: "worked_example" } },
      "depends_on",
    );
    const first = await add({ kind: "result", ...claim }, "depends_on");
    const rival = await create({
      content: { kind: "result", title: "Rival reading", body: "Body" },
      links: [
        { relation: "depends_on", to },
        { relation: "contradicts", to: first.revision.ref },
      ],
    });
    const [tasks] = await sql`select count(*)::int as count from tasks`;
    expect(tasks?.count).toBe(0);

    const detail = await getRecord(sql, {
      viewerActorId: null,
      recordId: to.recordId,
    });
    expect(
      detail?.incomingLinks.map(({ peerSummary }) => peerSummary.kind),
    ).toEqual(["assumption", "attempt", "evidence", "result", "result"]);
    const disputed = await getRecord(sql, {
      viewerActorId: null,
      recordId: first.revision.ref.recordId,
    });
    expect(disputed?.incomingLinks).toEqual([
      {
        relation: "contradicts",
        from: rival.revision.ref,
        to: first.revision.ref,
        peerSummary: {
          ref: rival.revision.ref,
          projectId: open,
          kind: "result",
          title: "Rival reading",
          visibility: "public",
          isCurrent: true,
        },
      },
    ]);

    // Editing the question keeps the work that was linked to its first version.
    const edited = await revise(start);
    const now = await getRecord(sql, {
      viewerActorId: null,
      recordId: to.recordId,
    });
    expect(now?.revision).toEqual(edited.revision);
    expect(now?.revisionCount).toBe(2);
    expect(now?.incomingLinks).toEqual(detail?.incomingLinks);
  });

  test("lists only the records a viewer may read", async () => {
    const shown = await create({
      attachments: [await upload("a")],
    });
    const secret = await create({
      visibility: "private",
      content: { kind: "gap", title: "Secret", body: "Body" },
      links: [{ relation: "inspired_by", to: shown.revision.ref }],
    });
    for (const viewer of [null, stranger])
      expect(await list(viewer)).toEqual([
        {
          ref: shown.revision.ref,
          projectId: open,
          kind: "question",
          title: "Why does it drift?",
          visibility: "public",
          updatedAt: shown.revision.createdAt,
          attachmentCount: 1,
          outgoingLinkCount: 0,
          incomingLinkCount: 0,
        },
      ]);
    expect(await list(bob)).toMatchObject([
      { ref: secret.revision.ref, outgoingLinkCount: 1, incomingLinkCount: 0 },
      { ref: shown.revision.ref, outgoingLinkCount: 0, incomingLinkCount: 1 },
    ]);
    expect(
      await listProjectRecords(sql, {
        viewerActorId: bob,
        projectId: open,
        kind: "gap",
        limit: 5,
      }),
    ).toMatchObject([{ title: "Secret" }]);

    // A private project looks exactly like a missing one.
    await create({ projectId: hidden });
    for (const viewer of [null, stranger, bob])
      for (const projectId of [hidden, randomUUID()])
        await expect(list(viewer, projectId)).rejects.toMatchObject(
          accessError("not_found"),
        );
    expect(await list(alice, hidden)).toHaveLength(1);
    await sql`delete from memberships
      where project_id = ${open} and actor_id = ${bob}`;
    expect(await list(bob)).toHaveLength(1);
  });

  test("hides links to work the viewer may not read", async () => {
    const target = await create({ projectId: hidden });
    const shown = await create({
      links: [{ relation: "inspired_by", to: target.revision.ref }],
    });
    const { ref } = shown.revision;
    await create({
      projectId: hidden,
      links: [{ relation: "contradicts", to: ref }],
    });
    const both = (viewerActorId: string | null) =>
      Promise.all([
        getRecord(sql, { viewerActorId, recordId: ref.recordId }),
        getRevision(sql, { viewerActorId, ...ref }),
      ]);
    for (const viewer of [null, stranger, bob]) {
      for (const detail of await both(viewer))
        expect(detail).toMatchObject({ outgoingLinks: [], incomingLinks: [] });
      expect(await list(viewer)).toMatchObject([
        { outgoingLinkCount: 0, incomingLinkCount: 0 },
      ]);
    }
    for (const detail of await both(alice)) {
      expect(detail?.outgoingLinks).toMatchObject([
        { to: target.revision.ref, peerSummary: { projectId: hidden } },
      ]);
      expect(detail?.incomingLinks).toHaveLength(1);
    }
    const { recordId } = target.revision.ref;
    expect(await getRecord(sql, { viewerActorId: bob, recordId })).toBeNull();
    expect(
      await getRecord(sql, { viewerActorId: bob, recordId: randomUUID() }),
    ).toBeNull();
  });
});

describe("history", () => {
  test("pins exact versions and pages oldest first", async () => {
    const file = await upload("v1");
    const one = await create({ attachments: [file] });
    const two = await revise(one);
    const three = await revise(two);
    const { recordId, revisionId } = one.revision.ref;

    const pinned = { viewerActorId: null, ...one.revision.ref };
    expect(await getRevision(sql, pinned)).toEqual({
      revision: one.revision,
      attachments: [file],
      outgoingLinks: [],
      incomingLinks: [],
      isCurrent: false,
    });
    expect(
      await getRevision(sql, { viewerActorId: null, ...three.revision.ref }),
    ).toMatchObject({ isCurrent: true, attachments: [] });
    for (const wrong of [
      { revisionId: randomUUID() },
      { recordId: randomUUID() },
      { originId: randomUUID() },
    ])
      expect(await getRevision(sql, { ...pinned, ...wrong })).toBeNull();

    const pages: RevisionPage[] = [];
    let cursor: string | null = null;
    do {
      const page: RevisionPage | null = await history(null, recordId, {
        limit: 2,
        ...(cursor && { cursor }),
      });
      if (!page) throw new Error("Expected a page");
      const { attachmentsByRevision: _, ...response } = page;
      expect(listRecordRevisionsResponseSchema.parse(response)).toEqual(
        response,
      );
      pages.push(page);
      cursor = page.pageInfo.nextCursor;
    } while (cursor);
    expect(pages.map((page) => page.revisions)).toEqual([
      [one.revision, two.revision],
      [three.revision],
    ]);
    expect(pages[0]?.attachmentsByRevision).toEqual({
      [revisionId]: [file],
      [two.revision.ref.revisionId]: [],
    });

    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const bad of [
      "abc",
      "not a cursor!",
      encode({ after: "x" }),
      encode({ after: randomUUID() }),
    ])
      await expect(
        history(null, recordId, { cursor: bad }),
      ).rejects.toMatchObject(accessError("invalid_input"));
  });

  test("checks access to each revision", async () => {
    const one = await create({ visibility: "private" });
    const { recordId } = one.revision.ref;
    expect(await history(null, recordId)).toBeNull();
    const two = await revise(one);
    const three = await revise(two, { visibility: "private" });
    const all = [one, two, three].map((w) => w.revision.ref.revisionId);

    expect(ids(await history(bob, recordId))).toEqual(all);
    expect(ids(await history(null, recordId))).toEqual([all[1]]);
    const view = (write: RevisionWrite) =>
      getRevision(sql, { viewerActorId: null, ...write.revision.ref });
    expect(await view(one)).toBeNull();
    expect(await view(two)).toMatchObject({ isCurrent: false });
    expect(await getRecord(sql, { viewerActorId: null, recordId })).toBeNull();
    // A cursor for a hidden revision is no different from an invented one.
    const cursor = Buffer.from(JSON.stringify({ after: all[0] })).toString(
      "base64url",
    );
    expect(ids(await history(bob, recordId, { cursor }))).toEqual(all.slice(1));
    await expect(history(null, recordId, { cursor })).rejects.toMatchObject(
      accessError("invalid_input"),
    );

    await sql`update projects set visibility = 'private' where id = ${open}`;
    expect(await history(null, recordId)).toBeNull();
    expect(await view(two)).toBeNull();
    expect(await history(null, randomUUID())).toBeNull();
  });

  test("a stale edit gets the current revision and changes nothing", async () => {
    const one = await create();
    const operationId = randomUUID();
    const two = await revise(one, { operationId }, bob);
    expect(two.replayed).toBe(false);
    await expect(revise(one)).rejects.toMatchObject({
      ...commandError("version_conflict"),
      details: { currentRevision: two.revision.ref },
      current: two.revision,
    });
    const page = await history(null, one.revision.ref.recordId);
    expect(page?.revisions).toEqual([one.revision, two.revision]);
    expect(await revise(one, { operationId }, bob)).toEqual({
      ...two,
      replayed: true,
    });
    await expect(revise(one, {}, stranger)).rejects.toMatchObject(
      commandError("access_denied"),
    );
  });

  test("an agent writes under its own identity", async () => {
    const identity = {
      type: "agent" as const,
      actorId: agent,
      model: "model-1",
    };
    const write = () => createResearchRecord(sql, { identity, ...draft() });
    await expect(write()).rejects.toMatchObject(commandError("access_denied"));
    await sql`insert into agent_grants
      (id, project_id, agent_id, owner_id, actions, expires_at)
      values (${randomUUID()}, ${open}, ${agent}, ${alice},
        ${["record.create"]}, now() + interval '1 hour')`;
    expect((await write()).revision.contributors).toMatchObject([
      { type: "agent", model: "model-1", operator: { actorId: alice } },
    ]);
  });
});

describe("attachments", () => {
  test("uploads, attaches atomically, and downloads", async () => {
    const b = await upload("shared", "b.csv");
    const a = await upload("shared", "a.csv");
    expect(b).toEqual({
      name: "b.csv",
      sha256: sha256("shared"),
      sizeBytes: 6,
      mediaType: "text/csv",
    });
    const operationId = randomUUID();
    const write = await create({ operationId, attachments: [b, a] });
    expect(write.attachments).toEqual([a, b]);
    expect(await create({ operationId, attachments: [a, b] })).toEqual({
      ...write,
      replayed: true,
    });
    await expect(
      create({ operationId, attachments: [a] }),
    ).rejects.toMatchObject(commandError("idempotency_conflict"));

    const { originId, revisionId } = write.revision.ref;
    const target = { viewerActorId: null, originId, revisionId, name: "a.csv" };
    const download = await openAttachmentDownload(store, sql, target);
    if (!download) throw new Error("Expected a download");
    const { stream, ...file } = download;
    expect(file).toEqual(a);
    expect(await readAll(stream)).toBe("shared");
    for (const wrong of [{ name: "c.csv" }, { revisionId: randomUUID() }])
      expect(
        await openAttachmentDownload(store, sql, { ...target, ...wrong }),
      ).toBeNull();
  });

  test("private files open for members only, as rights stand now", async () => {
    const write = await create({
      visibility: "private",
      attachments: [await upload("secret")],
    });
    const { originId, revisionId } = write.revision.ref;
    const download = (viewerActorId: string | null) =>
      openAttachmentDownload(store, sql, {
        viewerActorId,
        originId,
        revisionId,
        name: "data.csv",
      });
    expect(await download(null)).toBeNull();
    expect(await download(stranger)).toBeNull();
    const file = await download(bob);
    expect(file && (await readAll(file.stream))).toBe("secret");
    await sql`delete from memberships
      where project_id = ${open} and actor_id = ${bob}`;
    expect(await download(bob)).toBeNull();
  });

  test("refuses an upload before taking or keeping bytes", async () => {
    let pulled = 0;
    const stream = (function* () {
      pulled++;
      yield* bytes("x");
    })();
    const send = (actorId: string, projectId: string, rest: object = {}) =>
      uploadAttachment(store, sql, {
        actorId,
        projectId,
        stream,
        filename: "data.csv",
        mediaType: "text/csv",
        maxBytes: 100,
        ...rest,
      });
    await expect(send(stranger, open)).rejects.toMatchObject(
      accessError("forbidden"),
    );
    await expect(send(bob, hidden)).rejects.toMatchObject(
      accessError("not_found"),
    );
    for (const filename of ["", " ", "a/b", "a\\b", "..", ".", "a\0", "a\nb"])
      await expect(send(alice, open, { filename })).rejects.toMatchObject(
        accessError("invalid_input"),
      );
    for (const mediaType of ["", "text", "text/html\r\nx: y"])
      await expect(send(alice, open, { mediaType })).rejects.toMatchObject(
        accessError("invalid_input"),
      );
    expect(pulled).toBe(0);

    await expect(
      send(alice, open, { stream: bytes("too large"), maxBytes: 4 }),
    ).rejects.toMatchObject({ code: "size_limit_exceeded", limit: 4 });
    expect(await store.stat(sha256("too large"))).toBeNull();
    expect(await stagedFiles()).toEqual([]);
  });

  test("rejects files that were never uploaded or do not match", async () => {
    const file = await upload("real");
    const counts = async () =>
      (
        await sql`select (select count(*) from records)::int as records,
          (select count(*) from operations)::int as operations,
          (select count(*) from assets)::int as assets`
      )[0];
    const before = await counts();
    const bad = [
      [{ ...file, sha256: sha256("invented") }],
      [{ ...file, sizeBytes: 5 }],
      [{ ...file, name: "../x" }],
      [file, file],
    ];
    for (const attachments of bad)
      await expect(create({ attachments })).rejects.toMatchObject(
        commandError("invalid_input"),
      );
    await expect(
      createResearchRecord(sql, {
        actorId: alice,
        ...draft(),
        attachments: [file],
      }),
    ).rejects.toMatchObject(commandError("invalid_input"));
    // A person without access learns nothing about what is stored.
    await expect(
      create({ attachments: bad[0] }, stranger),
    ).rejects.toMatchObject(commandError("access_denied"));
    expect(await counts()).toEqual(before);
  });

  test("the recorded size of a file cannot change", async () => {
    const file = await upload("sized");
    await sql`insert into assets (sha256, size_bytes)
      values (${file.sha256}, 999)`;
    await expect(create({ attachments: [file] })).rejects.toMatchObject(
      commandError("invalid_input"),
    );
  });
});

test("cites restricted sources without copying them", async () => {
  const sources: Source[] = [
    { citation: "Archive box 12, folder 3. Reading room only." },
    {
      citation: "Licensed dataset, table 4.",
      retrieval: {
        url: "https://example.org/restricted/4",
        retrievedAt: "2026-01-01T00:00:00Z",
        sha256: null,
      },
    },
  ];
  expect(provenanceSchema.parse({ sources })).toEqual({ sources });
  const write = await create({ provenance: { sources } });
  expect(write.attachments).toEqual([]);
  const { recordId, revisionId } = write.revision.ref;
  const detail = await getRecord(sql, { viewerActorId: null, recordId });
  expect(detail?.revision.provenance.sources).toEqual(sources);
  expect(detail?.attachments).toEqual([]);
  expect([
    ...(await sql`select url, sha256 from revision_citations
      where revision_id = ${revisionId} order by position`),
  ]).toEqual([
    { url: null, sha256: null },
    { url: "https://example.org/restricted/4", sha256: null },
  ]);
});
