import { randomUUID } from "node:crypto";
import type { RevisionRef } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { WriteIdentity } from "../../packages/db/src/operations";
import {
  type AccessRequest,
  type AppendRevisionInput,
  type Authorize,
  appendRevision,
  type CreateRecordInput,
  createRecord,
  type RevisionWrite,
} from "../../packages/db/src/revisions";

const schema = `revisions_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 8,
  onnotice: () => {},
  connection: { search_path: schema },
});

const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const keeper = randomUUID();
const agent = randomUUID();
const project = randomUUID();
const hidden = randomUUID();
const asAlice: WriteIdentity = { type: "person", actorId: alice };
const asBob: WriteIdentity = { type: "person", actorId: bob };
const asAgent: WriteIdentity = {
  type: "agent",
  actorId: agent,
  model: "model-1",
};

/** Members act in their projects, and agents follow their operator. */
const members: Authorize = async (tx, actor, { projectId }) => {
  const person = actor.type === "agent" ? actor.operator : actor.actor;
  const rows = await tx`select from memberships
    where project_id = ${projectId} and actor_id = ${person.actorId} for share`;
  return rows.length === 1;
};
const by = (identity: WriteIdentity, authorize = members) => ({
  identity,
  authorize,
});

const draft = (
  overrides: Partial<CreateRecordInput> = {},
): CreateRecordInput => ({
  operationId: randomUUID(),
  projectId: project,
  content: { kind: "question", title: "Title", body: "Body" },
  visibility: "private",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
  ...overrides,
});
const edit = (
  { recordId, revisionId }: RevisionRef,
  overrides: Partial<AppendRevisionInput> = {},
): AppendRevisionInput => ({
  ...draft(),
  recordId,
  baseRevisionId: revisionId,
  ...overrides,
});
const create = (
  overrides: Partial<CreateRecordInput> = {},
  who: WriteIdentity = asAlice,
) => createRecord(sql, by(who), draft(overrides));

/** Every row a command can write. */
async function stored() {
  const [row] = await sql`select
    (select count(*)::int from operations) as operations,
    (select count(*)::int from records) as records,
    (select count(*)::int from record_revisions) as revisions,
    (select count(*)::int from revision_links) as links,
    (select count(*)::int from project_changes) as changes,
    (select count(*)::int from pending_notifications) as pending,
    (select sum(last_change_seq)::int from projects) as seq`;
  return row as Record<string, number>;
}
async function added(work: () => Promise<unknown>) {
  const before = await stored();
  await work();
  const after = await stored();
  return Object.fromEntries(
    Object.entries(after)
      .map(([key, value]) => [key, value - (before[key] ?? 0)] as const)
      .filter(([, value]) => value !== 0),
  );
}
const head = async ({ recordId }: RevisionRef) =>
  (
    await sql`select current_revision_id as id from records where id = ${recordId}`
  )[0]?.id;

async function untilBlocked(count: number) {
  await expect
    .poll(
      async () =>
        (await sql`select distinct pid from pg_locks where not granted`).length,
      { timeout: 5_000, interval: 10 },
    )
    .toBe(count);
}
/** Stops one write after its access check, while it holds its locks. */
function pausedPolicy() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const authorize: Authorize = async (tx, actor, request) => {
    const allowed = await members(tx, actor, request);
    reached.resolve();
    await release.promise;
    return allowed;
  };
  return { authorize, reached: reached.promise, release: release.resolve };
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${keeper}, 'human', 'Keeper', null), (${agent}, 'agent', 'Helper', ${alice})`;
  await sql.begin(async (tx) => {
    const op = randomUUID();
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${op}, ${"a".repeat(64)})`;
    for (const id of [project, hidden])
      await tx`insert into projects
        (id, origin_id, title, visibility, write_actor_id, write_operation_id)
        values (${id}, ${LOCAL}, 'Project', 'private', ${alice}, ${op})`;
    await tx`update operations set completed_at = now(), response_status = 201
      where id = ${op}`;
  });
  await sql`insert into memberships (project_id, actor_id, role) values
    (${project}, ${alice}, 'owner'), (${project}, ${bob}, 'member'),
    (${hidden}, ${bob}, 'owner'), (${hidden}, ${keeper}, 'owner')`;
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

describe("history", () => {
  test("creates a record, then appends without touching the first revision", async () => {
    const target = await create();
    const first = await create({
      links: [{ relation: "inspired_by", to: target.revision.ref }],
    });
    let second: RevisionWrite | undefined;
    const rows = await added(async () => {
      second = await appendRevision(
        sql,
        by(asBob),
        edit(first.revision.ref, {
          content: { kind: "question", title: "Better", body: "Body" },
          links: [{ relation: "depends_on", to: target.revision.ref }],
        }),
      );
    });
    expect(rows).toEqual({
      operations: 1,
      revisions: 1,
      links: 1,
      changes: 1,
      pending: 1,
      seq: 1,
    });
    expect(first.revision).toMatchObject({
      ref: { originId: LOCAL },
      projectId: project,
      parents: [],
      contributors: [
        {
          type: "person",
          actor: { originId: LOCAL, actorId: alice },
          displayName: "Alice",
        },
      ],
    });
    expect(second?.revision).toMatchObject({
      parents: [first.revision.ref],
      contributors: [{ actor: { actorId: bob }, displayName: "Bob" }],
      content: { title: "Better" },
    });
    expect(await head(first.revision.ref)).toBe(
      second?.revision.ref.revisionId,
    );
    const documents = await sql`select document from record_revisions
      where record_id = ${first.revision.ref.recordId} order by recorded_at`;
    expect(documents.map((row) => row.document)).toEqual([
      first.revision,
      second?.revision,
    ]);
    const changes = await sql`select type, revision_id from project_changes
      where project_id = ${project} order by seq desc limit 2`;
    expect([...changes]).toEqual([
      {
        type: "record.revised",
        revision_id: second?.revision.ref.revisionId,
      },
      { type: "record.created", revision_id: first.revision.ref.revisionId },
    ]);
  });

  test("names the agent's operator from the database", async () => {
    const { revision } = await create({}, asAgent);
    expect(revision.contributors).toEqual([
      {
        type: "agent",
        actor: { originId: LOCAL, actorId: agent },
        displayName: "Helper",
        model: "model-1",
        operator: { originId: LOCAL, actorId: alice },
      },
    ]);
  });

  test("accepts one of two racing edits and names the winner to the other", async () => {
    const { ref } = (await create()).revision;
    const paused = pausedPolicy();
    let results: PromiseSettledResult<RevisionWrite>[] = [];
    const rows = await added(async () => {
      const first = appendRevision(
        sql,
        by(asAlice, paused.authorize),
        edit(ref),
      );
      await paused.reached;
      const second = appendRevision(sql, by(asBob), edit(ref));
      const settled = Promise.allSettled([first, second]);
      await untilBlocked(1);
      paused.release();
      results = await settled;
    });
    const [winner, loser] = results;
    if (winner?.status !== "fulfilled") throw new Error("First edit failed");
    const currentRevision = winner.value.revision.ref;
    expect(loser).toMatchObject({
      status: "rejected",
      reason: { code: "version_conflict", details: { currentRevision } },
    });
    expect(await head(ref)).toBe(currentRevision.revisionId);
    expect(rows).toEqual({
      operations: 1,
      revisions: 1,
      changes: 1,
      pending: 1,
      seq: 1,
    });
  });

  test("rejects a changed kind and a record from another project", async () => {
    const { ref } = (await create()).revision;
    const content = { kind: "gap", title: "Title", body: "Body" } as const;
    expect(
      await added(async () => {
        await expect(
          appendRevision(sql, by(asAlice), edit(ref, { content })),
        ).rejects.toMatchObject({ code: "kind_changed" });
        await expect(
          appendRevision(sql, by(asBob), edit(ref, { projectId: hidden })),
        ).rejects.toMatchObject({ code: "access_denied" });
      }),
    ).toEqual({});
  });
});

describe("retries", () => {
  test("stores simultaneous identical requests once", async () => {
    const { ref } = (await create()).revision;
    for (const run of [
      (input = draft({ links: [{ relation: "replaces", to: ref }] })) =>
        (authorize?: Authorize) =>
          createRecord(sql, by(asAlice, authorize), input),
      (input = edit(ref, { links: [{ relation: "replaces", to: ref }] })) =>
        (authorize?: Authorize) =>
          appendRevision(sql, by(asAlice, authorize), input),
    ]) {
      const send = run();
      const paused = pausedPolicy();
      let results: RevisionWrite[] = [];
      const rows = await added(async () => {
        const first = send(paused.authorize);
        await paused.reached;
        const all = Promise.all([first, send(), send(), send()]);
        await untilBlocked(3);
        paused.release();
        results = await all;
      });
      expect(rows).toMatchObject({
        operations: 1,
        revisions: 1,
        links: 1,
        changes: 1,
        pending: 1,
        seq: 1,
      });
      expect(results.map(({ replayed }) => replayed)).toEqual([
        false,
        true,
        true,
        true,
      ]);
      for (const { revision, links } of results) {
        expect({ revision, links }).toEqual({
          revision: results[0]?.revision,
          links: results[0]?.links,
        });
      }
    }
  });

  test("replays the original after later edits and ignores key and link order", async () => {
    const a = (await create()).revision.ref;
    const b = (await create()).revision.ref;
    const links = [a, b].map((to) => ({
      relation: "inspired_by" as const,
      to,
    }));
    const input = draft({ links });
    const original = await createRecord(sql, by(asAlice), input);
    await appendRevision(sql, by(asBob), edit(original.revision.ref));
    const reordered = Object.fromEntries(
      Object.entries({ ...input, links: links.toReversed() }).reverse(),
    ) as CreateRecordInput;
    const rows = await added(async () => {
      expect(await createRecord(sql, by(asAlice), reordered)).toEqual({
        ...original,
        replayed: true,
      });
    });
    expect(rows).toEqual({});
  });

  test("rejects a reused operation ID when anything in the request differs", async () => {
    const one = (await create()).revision.ref;
    const two = (await create()).revision.ref;
    const input = edit(one);
    const { revision } = await appendRevision(sql, by(asBob), input);
    const { recordId: _r, baseRevisionId: _b, ...asCreate } = input;
    const conflict = { code: "idempotency_conflict" };
    const rows = await added(async () => {
      for (const changed of [
        { ...input, visibility: "public" as const },
        { ...input, baseRevisionId: revision.ref.revisionId },
        { ...input, recordId: two.recordId },
        { ...input, links: [{ relation: "depends_on" as const, to: two }] },
      ])
        await expect(
          appendRevision(sql, by(asBob), changed),
        ).rejects.toMatchObject(conflict);
      for (const projectId of [project, hidden])
        await expect(
          createRecord(sql, by(asBob), { ...asCreate, projectId }),
        ).rejects.toMatchObject(conflict);
    });
    expect(rows).toEqual({});
    // Another actor's use of the same ID is a separate operation.
    const other = await createRecord(sql, by(asAlice), asCreate);
    expect(other.replayed).toBe(false);
  });
});

describe("access", () => {
  test("checks project, record, and link access on the write and its replay", async () => {
    const target = (await create({ projectId: hidden }, asBob)).revision.ref;
    const { ref } = (await create()).revision;
    const seen: AccessRequest[] = [];
    const context = by(asBob, async (tx, actor, request) => {
      seen.push(request);
      return members(tx, actor, request);
    });
    const input = edit(ref, {
      visibility: "public",
      links: [{ relation: "depends_on", to: target }],
    });
    await appendRevision(sql, context, input);
    const expected = [
      {
        action: "record.revise",
        projectId: project,
        recordId: ref.recordId,
        currentVisibility: "private",
        visibility: "public",
      },
      {
        action: "revision.link",
        projectId: hidden,
        target,
        targetVisibility: "private",
        relation: "depends_on",
        fromProjectId: project,
        fromVisibility: "public",
      },
    ];
    expect(seen.splice(0)).toEqual(expected);
    await appendRevision(sql, context, input);
    expect(seen).toEqual([
      { ...expected[0], currentVisibility: "public" },
      expected[1],
    ]);
  });

  test("denies a replay after access to the project or a link target ends", async () => {
    const target = (await create({ projectId: hidden }, asBob)).revision.ref;
    const links = [{ relation: "depends_on" as const, to: target }];
    const input = draft({ links });
    await createRecord(sql, by(asBob), input);
    for (const projectId of [hidden, project]) {
      const [row] = await sql`delete from memberships
        where project_id = ${projectId} and actor_id = ${bob} returning role`;
      const rows = await added(() =>
        expect(createRecord(sql, by(asBob), input)).rejects.toMatchObject({
          code: "access_denied",
          details: {},
        }),
      );
      expect(rows).toEqual({});
      await sql`insert into memberships (project_id, actor_id, role)
        values (${projectId}, ${bob}, ${row?.role})`;
    }
  });

  test("makes a revocation wait for a write that already passed the check", async () => {
    const paused = pausedPolicy();
    const writing = createRecord(sql, by(asBob, paused.authorize), draft());
    await paused.reached;
    const revoking = sql`delete from memberships
      where project_id = ${project} and actor_id = ${bob}`.execute();
    await untilBlocked(1);
    paused.release();
    await expect(writing).resolves.toMatchObject({ replayed: false });
    await revoking;
    await expect(create({}, asBob)).rejects.toMatchObject({
      code: "access_denied",
    });
    await sql`insert into memberships (project_id, actor_id, role)
      values (${project}, ${bob}, 'member')`;
  });

  test("gives one answer for hidden and missing targets and rolls back", async () => {
    const secret = (await create({ projectId: hidden }, asBob)).revision.ref;
    const visible = (await create()).revision.ref;
    const good = { relation: "inspired_by" as const, to: visible };
    const errors: unknown[] = [];
    const rows = await added(async () => {
      for (const to of [secret, { ...secret, revisionId: randomUUID() }])
        await create({
          links: [good, { relation: "depends_on", to }],
        }).catch((error) => errors.push(error));
      for (const projectId of [hidden, randomUUID()])
        await create({ projectId }).catch((error) => errors.push(error));
      for (const recordId of [secret.recordId, randomUUID()])
        await appendRevision(
          sql,
          by(asAlice),
          edit(secret, { projectId: hidden, recordId }),
        ).catch((error) => errors.push(error));
    });
    expect(rows).toEqual({});
    expect(errors).toHaveLength(6);
    for (const error of errors) {
      expect(error).toMatchObject({ code: "access_denied", details: {} });
      expect(String(error)).toBe(String(errors[0]));
    }
  });

  test("stops suspended people, their agents, and mismatched identities", async () => {
    const input = draft();
    await createRecord(sql, by(asAgent), input);
    const rejected = { code: "identity_rejected" };
    await sql`update actors set suspended_at = now() where id = ${alice}`;
    try {
      await expect(createRecord(sql, by(asAgent), input)).rejects.toMatchObject(
        rejected,
      );
      await expect(create()).rejects.toMatchObject(rejected);
    } finally {
      await sql`update actors set suspended_at = null where id = ${alice}`;
    }
    for (const identity of [
      { type: "person", actorId: agent },
      { type: "agent", actorId: alice, model: "model-1" },
      { type: "person", actorId: randomUUID() },
    ] satisfies WriteIdentity[])
      await expect(create({}, identity)).rejects.toMatchObject(rejected);
  });
});

describe("failures", () => {
  test("rejects bad input before it reaches the database", async () => {
    const body = (text: string) => ({
      content: { kind: "question" as const, title: "Title", body: text },
    });
    const { ref } = (await create()).revision;
    const link = { relation: "depends_on" as const, to: ref };
    const inputs = [
      draft(body("private\0text")),
      draft(body("private\ud800text")),
      draft({ provenance: { sources: [], note: "private\udc00" } }),
      draft({ links: [link, link] }),
      draft({ operationId: "not-an-id" }),
      { ...draft(), contributors: [{ type: "person", displayName: "Bob" }] },
      { ...draft(), createdAt: "2020-01-01T00:00:00Z" },
    ];
    const rows = await added(async () => {
      for (const input of inputs) {
        const error = await createRecord(sql, by(asAlice), input).catch(
          (caught) => caught,
        );
        expect(error).toMatchObject({ code: "invalid_input" });
        expect(JSON.stringify(error.details)).not.toContain("private");
      }
      await expect(
        create({}, { ...asAgent, model: "bad\0" } as WriteIdentity),
      ).rejects.toMatchObject({ code: "invalid_input" });
    });
    expect(rows).toEqual({});
    const emoji = await create(body("café \u{1f600} \\u0000"));
    expect(emoji.revision.content.body).toBe("café \u{1f600} \\u0000");
  });

  test("rolls back a late database failure, hides its detail, and allows a retry", async () => {
    const { ref } = (await create()).revision;
    const input = edit(ref, {
      links: [{ relation: "inspired_by", to: ref }],
      content: { kind: "question", title: "Secret title", body: "Body" },
    });
    await sql`alter table project_changes
      add constraint test_failure check (type <> 'record.revised') not valid`;
    const rows = await added(async () => {
      const error = await appendRevision(sql, by(asAlice), input).catch(
        (caught) => caught,
      );
      expect(error).toMatchObject({
        code: "storage_failure",
        details: { sqlState: "23514", constraint: "test_failure" },
      });
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error) + error.stack).not.toContain("Secret");
    }).finally(
      () => sql`alter table project_changes drop constraint test_failure`,
    );
    expect(rows).toEqual({});
    expect(await head(ref)).toBe(ref.revisionId);
    await expect(
      appendRevision(sql, by(asAlice), input),
    ).resolves.toMatchObject({ replayed: false });
  });
});
