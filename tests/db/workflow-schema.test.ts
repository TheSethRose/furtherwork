import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type RecordRevision,
  type RevisionRef,
  recordRevisionSchema,
} from "@furtherwork/contracts";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";

const migration = (n: string) =>
  fileURLToPath(new URL(`../../packages/db/migrations/${n}`, import.meta.url));
const schema = `workflow_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
type Tx = postgres.TransactionSql;
const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const carol = randomUUID();
const aliceAgent = randomUUID();
const bobAgent = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const SHA = "a".repeat(64);
const FK = { code: "23503" };
const UQ = { code: "23505" };
const CK = { code: "23514" };
const FZ = { code: "23001" };
const kindOf = (id: string) =>
  id === aliceAgent || id === bobAgent ? "agent" : "human";
const eff = (id: string) =>
  id === aliceAgent ? alice : id === bobAgent ? bob : id;

function writeFor<T>(
  actor: string,
  work: (tx: Tx, op: string) => Promise<T>,
  op = randomUUID(),
) {
  return sql.begin(async (tx) => {
    await tx`insert into operations (actor_id, id, request_sha256) values (${actor}, ${op}, ${SHA})`;
    const result = await work(tx, op);
    await tx`update operations set completed_at = now(), response_status = 201 where actor_id = ${actor} and id = ${op}`;
    return result;
  });
}
const write = <T>(work: (tx: Tx, op: string) => Promise<T>) =>
  writeFor(alice, work);

function doc(op: string, over: Partial<RecordRevision> = {}): RecordRevision {
  return recordRevisionSchema.parse({
    schemaVersion: 1,
    ref: { originId: LOCAL, recordId: randomUUID(), revisionId: randomUUID() },
    projectId: project,
    operationId: op,
    parents: [],
    createdAt: "2026-12-13T20:00:00Z",
    contributors: [
      {
        type: "person" as const,
        actor: { originId: LOCAL, actorId: alice },
        displayName: "A",
      },
    ],
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: { kind: "question", title: "T", body: "B" },
    ...over,
  });
}
async function createRecord(inProject = project): Promise<RevisionRef> {
  return write(async (tx, op) => {
    const d = doc(op, { projectId: inProject });
    await tx`insert into records values (${d.ref.originId}, ${d.ref.recordId}, ${inProject}, ${d.content.kind}, ${d.ref.revisionId})`;
    await tx`insert into record_revisions (document, write_actor_id, write_operation_id) values (${tx.json(d as postgres.JSONValue)}, ${alice}, ${op})`;
    return d.ref;
  });
}
async function child(parent: RevisionRef): Promise<RevisionRef> {
  const ref = {
    originId: parent.originId,
    recordId: parent.recordId,
    revisionId: randomUUID(),
  };
  await write(
    async (tx, op) =>
      tx`insert into record_revisions (document, write_actor_id, write_operation_id) values (${tx.json(doc(op, { ref, parents: [parent] }) as postgres.JSONValue)}, ${alice}, ${op})`,
  );
  return ref;
}
async function chain() {
  const root = await createRecord();
  const cp = await child(root);
  const submitted = await child(cp);
  return { root, cp, submitted };
}
async function createTask(base: RevisionRef): Promise<string> {
  const id = randomUUID();
  await write(
    async (tx, op) =>
      tx`insert into tasks (id, project_id, title, base_revision_origin_id, base_revision_id, write_actor_id, write_operation_id) values (${id}, ${project}, 'Task', ${base.originId}, ${base.revisionId}, ${alice}, ${op})`,
  );
  return id;
}
async function claim(
  taskId: string,
  claimant: string,
  gen: number,
  base: RevisionRef,
  cp: RevisionRef | null = null,
) {
  const id = randomUUID();
  await writeFor(
    claimant,
    (tx, op) =>
      tx`insert into reservations (id, task_id, project_id, generation, claimant_id, claimant_kind, effective_owner_id, base_revision_origin_id, base_revision_id, checkpoint_revision_origin_id, checkpoint_revision_id, expires_at, write_actor_id, write_operation_id) values (${id}, ${taskId}, ${project}, ${gen}, ${claimant}, ${kindOf(claimant)}, ${eff(claimant)}, ${base.originId}, ${base.revisionId}, ${cp?.originId ?? null}, ${cp?.revisionId ?? null}, now() + interval '1 hour', ${claimant}, ${op})`,
  );
  return id;
}
async function checkpoint(
  rid: string,
  taskId: string,
  gen: number,
  who: string,
  ref: RevisionRef,
) {
  await writeFor(who, async (tx, op) => {
    await tx`insert into task_checkpoints (id, task_id, project_id, reservation_id, generation, revision_origin_id, revision_id, write_actor_id, write_operation_id) values (${randomUUID()}, ${taskId}, ${project}, ${rid}, ${gen}, ${ref.originId}, ${ref.revisionId}, ${who}, ${op})`;
    await tx`update reservations set checkpoint_revision_origin_id = ${ref.originId}, checkpoint_revision_id = ${ref.revisionId}, write_actor_id = ${who}, write_operation_id = ${op} where id = ${rid}`;
    await tx`update tasks set state = 'checkpointed', write_actor_id = ${who}, write_operation_id = ${op} where id = ${taskId}`;
  });
}
async function submit(
  rid: string,
  taskId: string,
  gen: number,
  who: string,
  basedOn: RevisionRef,
  sub: RevisionRef,
) {
  await writeFor(who, async (tx, op) => {
    await tx`insert into task_submissions (id, task_id, project_id, reservation_id, generation, based_on_origin_id, based_on_id, submitted_revision_origin_id, submitted_revision_id, write_actor_id, write_operation_id) values (${randomUUID()}, ${taskId}, ${project}, ${rid}, ${gen}, ${basedOn.originId}, ${basedOn.revisionId}, ${sub.originId}, ${sub.revisionId}, ${who}, ${op})`;
    await tx`update reservations set state = 'consumed', submitted_revision_origin_id = ${sub.originId}, submitted_revision_id = ${sub.revisionId}, write_actor_id = ${who}, write_operation_id = ${op} where id = ${rid}`;
    await tx`update tasks set state = 'submitted', write_actor_id = ${who}, write_operation_id = ${op} where id = ${taskId}`;
  });
}
const setResState = (rid: string, actor: string, state: string) =>
  writeFor(
    actor,
    (tx, op) =>
      tx`update reservations set state = ${state}, write_actor_id = ${actor}, write_operation_id = ${op} where id = ${rid}`,
  );
async function createReview(subject: RevisionRef) {
  const id = randomUUID();
  await write(
    async (tx, op) =>
      tx`insert into reviews (id, project_id, subject_revision_origin_id, subject_revision_id, author_id, author_kind, author_effective_owner_id, assigned_reviewer_id, write_actor_id, write_operation_id) values (${id}, ${project}, ${subject.originId}, ${subject.revisionId}, ${alice}, 'human', ${alice}, ${bob}, ${alice}, ${op})`,
  );
  return id;
}
const decide = (
  rid: string,
  subject: RevisionRef,
  action: string,
  actor: string,
  role: string,
  dissentId: string | null = null,
) =>
  writeFor(
    actor,
    (tx, op) =>
      tx`insert into review_decisions (id, review_id, project_id, subject_revision_origin_id, subject_revision_id, action, actor_id, actor_kind, effective_owner_id, actor_role, dissent_id, write_actor_id, write_operation_id) values (${randomUUID()}, ${rid}, ${project}, ${subject.originId}, ${subject.revisionId}, ${action}, ${actor}, ${kindOf(actor)}, ${eff(actor)}, ${role}, ${dissentId}, ${actor}, ${op})`,
  );
async function approve(rid: string, subject: RevisionRef) {
  await decide(rid, subject, "accept", bob, "reviewer");
  await writeFor(
    bob,
    (tx, op) =>
      tx`update reviews set state = 'approved', reviewer_id = ${bob}, write_actor_id = ${bob}, write_operation_id = ${op} where id = ${rid}`,
  );
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await sql.begin((tx) => tx.file(migration("0001_research.sql")));
  await sql.begin((tx) => tx.file(migration("0003_workflow.sql")));
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null), (${carol}, 'human', 'Carol', null), (${aliceAgent}, 'agent', 'Alice agent', ${alice}), (${bobAgent}, 'agent', 'Bob agent', ${bob})`;
  await write(async (tx, op) => {
    for (const id of [project, otherProject])
      await tx`insert into projects (id, origin_id, title, visibility, write_actor_id, write_operation_id) values (${id}, ${LOCAL}, 'P', 'public', ${alice}, ${op})`;
  });
  await sql`insert into memberships (project_id, actor_id, role) values (${project}, ${alice}, 'member'), (${project}, ${bob}, 'reviewer'), (${project}, ${carol}, 'member')`;
});
afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

test("handoff: claim, checkpoint, expire, resume on pin, submit; change pointer", async () => {
  const { root, cp, submitted } = await chain();
  const taskId = await createTask(root);
  const r1 = await claim(taskId, aliceAgent, 1, root);
  await checkpoint(r1, taskId, 1, aliceAgent, cp);
  await setResState(r1, alice, "expired");
  const r2 = await claim(taskId, bob, 2, root, cp);
  await submit(r2, taskId, 2, bob, cp, submitted);
  const [row] =
    await sql`select state, generation, checkpoint_revision_id, submitted_revision_id from reservations where id = ${r2}`;
  expect(row).toMatchObject({
    state: "consumed",
    generation: 2,
    checkpoint_revision_id: cp.revisionId,
    submitted_revision_id: submitted.revisionId,
  });
  const [change] = await writeFor(
    bob,
    (tx, op) =>
      tx<
        { seq: string }[]
      >`insert into project_changes (project_id, type, task_id, write_actor_id, write_operation_id) values (${project}, 'task.submitted', ${taskId}, ${bob}, ${op}) returning seq`,
  );
  expect(Number(change?.seq)).toBeGreaterThan(0);
});

test("duplicate active exclusive claim and stale generation are rejected", async () => {
  const { root } = await chain();
  const taskId = await createTask(root);
  const r1 = await claim(taskId, alice, 1, root);
  await expect(claim(taskId, bob, 2, root)).rejects.toMatchObject(UQ);
  await setResState(r1, alice, "released");
  await expect(claim(taskId, bob, 3, root)).rejects.toMatchObject(CK);
});

test("mismatched checkpoint and submission are rejected", async () => {
  const { root, cp } = await chain();
  const other = await createRecord();
  const otherChild = await child(other);
  const taskId = await createTask(root);
  const r1 = await claim(taskId, alice, 1, root);
  await expect(checkpoint(r1, taskId, 1, alice, other)).rejects.toMatchObject(
    CK,
  );
  await checkpoint(r1, taskId, 1, alice, cp);
  const submitted = await child(cp);
  await expect(
    submit(r1, taskId, 1, alice, root, submitted),
  ).rejects.toMatchObject(CK);
  await expect(
    submit(r1, taskId, 1, alice, cp, otherChild),
  ).rejects.toMatchObject(CK);
});

test("a revision from another project cannot anchor a claim", async () => {
  const foreign = await createRecord(otherProject);
  const { root } = await chain();
  const taskId = await createTask(root);
  await expect(claim(taskId, alice, 1, foreign)).rejects.toMatchObject(FK);
});

test("agent and author approvals rejected; assigned human decides; review pointer", async () => {
  const { submitted } = await chain();
  const rid = await createReview(submitted);
  await expect(
    decide(rid, submitted, "accept", bobAgent, "reviewer"),
  ).rejects.toMatchObject(CK);
  await expect(
    decide(rid, submitted, "accept", alice, "reviewer"),
  ).rejects.toMatchObject(CK);
  await expect(
    writeFor(
      bob,
      (tx, op) =>
        tx`update reviews set state = 'approved', reviewer_id = ${bobAgent}, write_actor_id = ${bob}, write_operation_id = ${op} where id = ${rid}`,
    ),
  ).rejects.toMatchObject({
    code: CK.code,
    message: "only the assigned reviewer may act",
  });
  await approve(rid, submitted);
  const [row] =
    await sql`select state, reviewer_id from reviews where id = ${rid}`;
  expect(row).toMatchObject({ state: "approved", reviewer_id: bob });
  await writeFor(
    bob,
    (tx, op) =>
      tx`insert into project_changes (project_id, type, review_id, write_actor_id, write_operation_id) values (${project}, 'review.approved', ${rid}, ${bob}, ${op})`,
  );
});

test("open dissent blocks approval until independently resolved; history kept", async () => {
  const { submitted } = await chain();
  const rid = await createReview(submitted);
  const dissentId = randomUUID();
  await writeFor(
    carol,
    (tx, op) =>
      tx`insert into review_dissents (id, review_id, project_id, subject_revision_origin_id, subject_revision_id, actor_id, actor_kind, effective_owner_id, write_actor_id, write_operation_id) values (${dissentId}, ${rid}, ${project}, ${submitted.originId}, ${submitted.revisionId}, ${carol}, 'human', ${carol}, ${carol}, ${op})`,
  );
  await decide(rid, submitted, "dissent", carol, "member", dissentId);
  await expect(
    writeFor(
      carol,
      (tx, op) =>
        tx`update review_dissents set status = 'resolved', resolved_by_actor_id = ${carol}, resolved_at = now(), write_actor_id = ${carol}, write_operation_id = ${op} where id = ${dissentId}`,
    ),
  ).rejects.toMatchObject(CK);
  await expect(approve(rid, submitted)).rejects.toMatchObject(CK);
  await decide(rid, submitted, "resolve-dissent", bob, "reviewer", dissentId);
  await writeFor(
    bob,
    (tx, op) =>
      tx`update review_dissents set status = 'resolved', resolved_by_actor_id = ${bob}, resolved_at = now(), write_actor_id = ${bob}, write_operation_id = ${op} where id = ${dissentId}`,
  );
  await approve(rid, submitted);
  const [row] =
    await sql`select status from review_dissents where id = ${dissentId}`;
  expect(row?.status).toBe("resolved");
});

test("correction pins both revisions; history cannot be rewritten or deleted", async () => {
  const { root } = await chain();
  const fix = await child(root);
  const rid = await createReview((await chain()).submitted);
  await write(
    async (tx, op) =>
      tx`insert into corrections (id, project_id, target_revision_origin_id, target_revision_id, correction_revision_origin_id, correction_revision_id, review_id, write_actor_id, write_operation_id) values (${randomUUID()}, ${project}, ${root.originId}, ${root.revisionId}, ${fix.originId}, ${fix.revisionId}, ${rid}, ${alice}, ${op})`,
  );
  await expect(
    write(
      (tx, op) =>
        tx`update reviews set created_at = now(), write_actor_id = ${alice}, write_operation_id = ${op} where id = ${rid}`,
    ),
  ).rejects.toMatchObject(FZ);
  await expect(
    sql`delete from reviews where id = ${rid}`,
  ).rejects.toMatchObject(FZ);
  await expect(sql`delete from corrections`).rejects.toMatchObject(FZ);
});
