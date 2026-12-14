import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type RecordRevision,
  type RevisionRef,
  recordRevisionSchema,
} from "@furtherwork/contracts";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const migration = fileURLToPath(
  new URL("../../packages/db/migrations/0001_research.sql", import.meta.url),
);
const schema = `research_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
type Tx = postgres.TransactionSql;

const LOCAL = randomUUID();
const REMOTE = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const agent = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const SHA = "a".repeat(64);

const FOREIGN_KEY = { code: "23503" };
const UNIQUE = { code: "23505" };
const CHECK = { code: "23514" };
const FROZEN = { code: "23001" };

/** Runs work inside one ledgered operation, as a command will. */
function write<T>(work: (tx: Tx, op: string) => Promise<T>, op = randomUUID()) {
  return sql.begin(async (tx) => {
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${op}, ${SHA})`;
    const result = await work(tx, op);
    await tx`update operations set completed_at = now(), response_status = 201
      where actor_id = ${alice} and id = ${op}`;
    return result;
  });
}

const person = (actorId: string, originId = LOCAL) => ({
  type: "person" as const,
  actor: { originId, actorId },
  displayName: "Contributor",
});

function revision(
  op: string,
  overrides: Partial<RecordRevision> = {},
): RecordRevision {
  return recordRevisionSchema.parse({
    schemaVersion: 1,
    ref: {
      originId: LOCAL,
      recordId: randomUUID(),
      revisionId: randomUUID(),
    },
    projectId: project,
    operationId: op,
    parents: [],
    createdAt: "2026-12-13T20:00:00Z",
    contributors: [person(alice)],
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: { kind: "question", title: "Title", body: "Body" },
    ...overrides,
  });
}

const addRecord = (tx: Tx, { ref, projectId, content }: RecordRevision) =>
  tx`insert into records (origin_id, id, project_id, kind, current_revision_id)
    values (${ref.originId}, ${ref.recordId}, ${projectId}, ${content.kind}, ${ref.revisionId})`;

const addRevision = (tx: Tx, document: RecordRevision, op: string) =>
  tx`insert into record_revisions (document, write_actor_id, write_operation_id)
    values (${tx.json(document as postgres.JSONValue)}, ${alice}, ${op})`;

const create = (overrides: Partial<RecordRevision> = {}) =>
  write(async (tx, op) => {
    const document = revision(op, overrides);
    await addRecord(tx, document);
    await addRevision(tx, document, op);
    return document;
  });

const child = ({ recordId, originId }: RevisionRef): RevisionRef => ({
  originId,
  recordId,
  revisionId: randomUUID(),
});

const revise = (parent: RevisionRef, overrides: Partial<RecordRevision> = {}) =>
  write(async (tx, op) => {
    const ref = child(parent);
    await addRevision(
      tx,
      revision(op, { ref, parents: [parent], ...overrides }),
      op,
    );
    return ref;
  });

const setCurrent = (db: Tx | typeof sql, ref: RevisionRef) =>
  db`update records set current_revision_id = ${ref.revisionId}
    where origin_id = ${ref.originId} and id = ${ref.recordId}`;

const addLink = (
  tx: Tx,
  op: string,
  from: RevisionRef,
  relation: string,
  to: RevisionRef,
) =>
  tx`insert into revision_links values (
    ${from.originId}, ${from.recordId}, ${from.revisionId}, ${relation},
    ${to.originId}, ${to.recordId}, ${to.revisionId}, ${alice}, ${op})`;

const link = (from: RevisionRef, relation: string, to: RevisionRef) =>
  write((tx, op) => addLink(tx, op, from, relation, to));

const addChange = (
  tx: Tx,
  op: string,
  ref?: RevisionRef,
  inProject = project,
) =>
  tx<{ seq: string }[]>`
    insert into project_changes
      (project_id, type, revision_origin_id, revision_id, write_actor_id, write_operation_id)
    values (${inProject}, 'record.created', ${ref?.originId ?? null},
      ${ref?.revisionId ?? null}, ${alice}, ${op})
    returning seq`;

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await sql.begin((tx) => tx.file(migration));
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${agent}, 'agent', 'Alice agent', ${alice})`;
  await write(async (tx, op) => {
    for (const id of [project, otherProject])
      await tx`insert into projects
        (id, origin_id, title, visibility, write_actor_id, write_operation_id)
        values (${id}, ${LOCAL}, 'Project', 'public', ${alice}, ${op})`;
  });
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

describe("identity and rights", () => {
  test("keeps one installation, fixed identities, and human owners", async () => {
    await expect(
      sql`insert into installation (id) values (${REMOTE})`,
    ).rejects.toMatchObject(UNIQUE);
    const addAgent = (owner: string | null) =>
      sql`insert into actors (id, kind, display_name, owner_id)
        values (${randomUUID()}, 'agent', 'Agent', ${owner})`;
    await expect(addAgent(null)).rejects.toMatchObject(CHECK);
    await expect(addAgent(agent)).rejects.toMatchObject(FOREIGN_KEY);
    await expect(
      sql`update actors set owner_id = ${bob} where id = ${agent}`,
    ).rejects.toMatchObject(FROZEN);
    await sql`update actors set suspended_at = now() where id = ${bob}`;
    await sql`update actors set suspended_at = null where id = ${bob}`;
  });

  test("gives agents grants, never memberships, and drops them with the owner", async () => {
    const join = (id: string) =>
      sql`insert into memberships (project_id, actor_id, role) values (${project}, ${id}, 'owner')`;
    const grant = (owner: string) =>
      sql`insert into agent_grants (id, project_id, agent_id, owner_id, actions, expires_at)
        values (${randomUUID()}, ${project}, ${agent}, ${owner}, ${["record.create"]}, now() + interval '1 day')`;
    await expect(join(agent)).rejects.toMatchObject(FOREIGN_KEY);
    await expect(grant(alice)).rejects.toMatchObject(FOREIGN_KEY);
    await join(alice);
    await join(bob);
    await expect(grant(bob)).rejects.toMatchObject(FOREIGN_KEY);
    await grant(alice);
    await expect(
      sql`update agent_grants set actions = ${["anything"]}`,
    ).rejects.toMatchObject(FROZEN);
    await sql`update agent_grants set revoked_at = now()`;
    await expect(
      sql`update agent_grants set revoked_at = null`,
    ).rejects.toMatchObject(FROZEN);
    await sql`delete from memberships where actor_id = ${alice}`;
    expect(await sql`select from agent_grants`).toHaveLength(0);
  });
});

describe("write ledger", () => {
  test("stores one response per actor and operation", async () => {
    const op = randomUUID();
    await write(async () => {}, op);
    await expect(write(async () => {}, op)).rejects.toMatchObject(UNIQUE);
    await expect(
      sql`update operations set response_status = 500 where id = ${op}`,
    ).rejects.toMatchObject(FROZEN);
    await sql.begin(async (tx) => {
      await tx`insert into operations values (${bob}, ${op}, ${SHA}, 200, '{"ok":true}', now(), now())`;
    });
    await expect(
      sql`insert into operations (actor_id, id, request_sha256) values (${bob}, ${randomUUID()}, ${SHA})`,
    ).rejects.toMatchObject(CHECK);
  });

  test("makes a concurrent retry wait, then reject the duplicate", async () => {
    const op = randomUUID();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = write(async () => {
      started.resolve();
      await finish.promise;
    }, op);
    await started.promise;
    let settled = false;
    const retry = write(async () => {}, op).finally(() => {
      settled = true;
    });
    const rejected = expect(retry).rejects.toMatchObject(UNIQUE);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    finish.resolve();
    await first;
    await rejected;
  });

  test("rejects writes under a finished operation", async () => {
    const { operationId, ref } = await create();
    await expect(
      sql.begin((tx) =>
        addRevision(
          tx,
          revision(operationId, { ref: child(ref), parents: [ref] }),
          operationId,
        ),
      ),
    ).rejects.toMatchObject(CHECK);
  });
});

describe("records and revisions", () => {
  test("returns the full contract document and its citations", async () => {
    const citation = "Smith 2020, p. 4";
    const url = "https://example.org/paper";
    const retrievedAt = "2026-12-01T00:00:00Z";
    const document = await create({
      contributors: [
        person(alice),
        person(randomUUID(), REMOTE),
        {
          ...person(agent),
          type: "agent",
          model: "model-1",
          operator: { originId: LOCAL, actorId: alice },
        },
      ],
      provenance: {
        sources: [
          { citation, retrieval: { url, retrievedAt, sha256: SHA } },
          { citation: "Field notes" },
        ],
      },
    });
    const { revisionId } = document.ref;
    const [row] =
      await sql`select document, kind from record_revisions where id = ${revisionId}`;
    expect(recordRevisionSchema.parse(row?.document)).toEqual(document);
    expect(row?.kind).toBe("question");
    expect([
      ...(await sql`select position::int, citation, url, sha256
        from revision_citations where revision_id = ${revisionId} order by position`),
    ]).toEqual([
      { position: 1, citation, url, sha256: SHA },
      { position: 2, citation: "Field notes", url: null, sha256: null },
    ]);
  });

  test("rejects false local authorship", async () => {
    const asAgent = (operator: string) => ({
      ...person(agent),
      type: "agent" as const,
      model: "model-1",
      operator: { originId: LOCAL, actorId: operator },
    });
    for (const claim of [person(randomUUID()), person(agent), asAgent(bob)])
      await expect(create({ contributors: [claim] })).rejects.toMatchObject(
        FOREIGN_KEY,
      );
    await expect(create({ operationId: randomUUID() })).rejects.toMatchObject(
      CHECK,
    );
  });

  test("keeps project, kind, origin, and current revision consistent", async () => {
    const { ref } = await create();
    const gap = { kind: "gap" as const, title: "T", body: "B" };
    await expect(revise(ref, { content: gap })).rejects.toMatchObject(
      FOREIGN_KEY,
    );
    await expect(
      revise(ref, { projectId: otherProject }),
    ).rejects.toMatchObject(FOREIGN_KEY);
    await expect(
      create({ ref: { ...child(ref), originId: REMOTE } }),
    ).rejects.toMatchObject(FOREIGN_KEY);
    await expect(
      write((tx, op) => addRecord(tx, revision(op))),
    ).rejects.toMatchObject({
      ...FOREIGN_KEY,
      constraint_name: "records_current_revision_fkey",
    });
    const other = await create();
    await expect(
      setCurrent(sql, { ...ref, revisionId: other.ref.revisionId }),
    ).rejects.toMatchObject(CHECK);
  });

  test("pins parents to stored revisions and allows one root", async () => {
    const { ref } = await create();
    await expect(revise(ref, { parents: [child(ref)] })).rejects.toMatchObject(
      FOREIGN_KEY,
    );
    await expect(revise(ref, { parents: [] })).rejects.toMatchObject(UNIQUE);
    const reused = { ...child(ref), recordId: randomUUID() };
    await expect(
      create({ ref: { ...reused, revisionId: ref.revisionId } }),
    ).rejects.toMatchObject(UNIQUE);
  });

  test("moves the current revision only to a descendant", async () => {
    const { ref: root } = await create();
    const left = await revise(root);
    const right = await revise(root);
    const merged = await revise(left, { parents: [left, right] });
    await setCurrent(sql, left);
    await expect(setCurrent(sql, right)).rejects.toMatchObject(CHECK);
    await expect(setCurrent(sql, root)).rejects.toMatchObject(CHECK);
    await setCurrent(sql, merged);
  });

  test("lets one of two racing edits become current", async () => {
    const { ref: root } = await create();
    const edits = [await revise(root), await revise(root)];
    const results = await Promise.allSettled(
      edits.map((ref) => sql.begin((tx) => setCurrent(tx, ref))),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
  });

  test("imports another origin without giving its people local identity", async () => {
    const remoteProject = randomUUID();
    const author = randomUUID();
    const ref = { ...child((await create()).ref), originId: REMOTE };
    await write(async (tx, op) => {
      await tx`insert into projects
        (id, origin_id, title, visibility, write_actor_id, write_operation_id)
        values (${remoteProject}, ${REMOTE}, 'Imported', 'public', ${alice}, ${op})`;
      const document = revision(randomUUID(), {
        ref,
        projectId: remoteProject,
        contributors: [person(author, REMOTE)],
      });
      await addRecord(tx, document);
      await addRevision(tx, document, op);
    });
    expect(await sql`select from actors where id = ${author}`).toHaveLength(0);
    await link((await create()).ref, "depends_on", ref);
  });
});

describe("links and assets", () => {
  test("pins both ends and rejects duplicates and cycles", async () => {
    const [a, b, c] = [
      (await create()).ref,
      (await create()).ref,
      (await create()).ref,
    ];
    await link(a, "depends_on", b);
    await link(b, "depends_on", c);
    await expect(link(a, "depends_on", b)).rejects.toMatchObject(UNIQUE);
    await expect(link(c, "depends_on", a)).rejects.toMatchObject(CHECK);
    await expect(link(a, "inspired_by", a)).rejects.toMatchObject(CHECK);
    await expect(
      link(a, "inspired_by", { ...b, recordId: c.recordId }),
    ).rejects.toMatchObject(FOREIGN_KEY);
    await link(c, "contradicts", a);
  });

  test("lets only one of two racing links close a cycle", async () => {
    const [a, b] = [(await create()).ref, (await create()).ref];
    const results = await Promise.allSettled([
      link(a, "replaces", b),
      link(b, "replaces", a),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
  });

  test("attaches assets only while the revision is being written", async () => {
    await sql`insert into assets (sha256, size_bytes) values (${SHA}, 3)`;
    const attach = (
      db: Tx | typeof sql,
      { originId, revisionId }: RevisionRef,
    ) =>
      db`insert into revision_assets values (${originId}, ${revisionId}, 'data.csv', ${SHA}, 'text/csv')`;
    const { ref } = await write(async (tx, op) => {
      const document = revision(op);
      await addRecord(tx, document);
      await addRevision(tx, document, op);
      await attach(tx, document.ref);
      return document;
    });
    await expect(attach(sql, (await create()).ref)).rejects.toMatchObject(
      CHECK,
    );
    await expect(sql`delete from assets`).rejects.toMatchObject(FOREIGN_KEY);
    await expect(
      sql`delete from revision_assets where revision_id = ${ref.revisionId}`,
    ).rejects.toMatchObject(FROZEN);
  });
});

test("history cannot be updated, deleted, or truncated", async () => {
  const { ref } = await create();
  await link(ref, "inspired_by", (await create()).ref);
  await write((tx, op) => addChange(tx, op, ref));
  await expect(sql`update records set kind = 'gap'`).rejects.toMatchObject(
    FOREIGN_KEY,
  );
  for (const statement of [
    "update record_revisions set recorded_at = now()",
    "update revision_links set relation = 'contradicts'",
    "update project_changes set type = 'record.edited'",
    "update projects set created_at = now() + interval '1 day'",
    "delete from record_revisions",
    "delete from revision_links",
    "delete from project_changes",
    "delete from records",
    "delete from operations",
    "truncate record_revisions cascade",
    "truncate projects cascade",
  ])
    await expect(sql.unsafe(statement), statement).rejects.toMatchObject(
      FROZEN,
    );
});

test("change order follows commit order and stays inside the project", async () => {
  const { ref } = await create();
  await expect(
    write((tx, op) => addChange(tx, op, ref, otherProject)),
  ).rejects.toMatchObject(FOREIGN_KEY);

  const locked = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const committed: string[] = [];
  const first = write(async (tx, op) => {
    const [row] = await addChange(tx, op, ref);
    locked.resolve();
    await finish.promise;
    return Number(row?.seq);
  }).finally(() => committed.push("first"));
  await locked.promise;
  const second = write(async (tx, op) => {
    const [row] = await addChange(tx, op, ref);
    return Number(row?.seq);
  }).finally(() => committed.push("second"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(committed).toEqual([]);
  finish.resolve();
  expect(await second).toBe((await first) + 1);
  expect(committed).toEqual(["first", "second"]);
});
