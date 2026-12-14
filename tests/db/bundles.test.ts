import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RecordRevision, RevisionRef } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createDbRevisionAuthorizer } from "../../packages/core/src/access/authorize";
import { exportProjectBundle } from "../../packages/core/src/bundles/export";
import {
  dryRunImportBundle,
  importProjectBundle,
  type PostImportedBundle,
  toImportOutcome,
} from "../../packages/core/src/bundles/import";
import {
  sha256Hex,
  validateBundleDirectory,
} from "../../packages/core/src/bundles/validate";
import { LocalAttachmentStore } from "../../packages/core/src/storage/local";
import {
  createRecord,
  type RevisionWrite,
} from "../../packages/db/src/revisions";

type SqlClient = ReturnType<typeof postgres>;
type Tx = postgres.TransactionSql;

const execFileAsync = promisify(execFile);
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const schemaA = `bundle_a_${randomUUID().replaceAll("-", "")}`;
const schemaB = `bundle_b_${randomUUID().replaceAll("-", "")}`;
const schemas = [schemaA, schemaB];
const clients: SqlClient[] = [];
const REQUEST_SHA256 = "a".repeat(64);
const CLI = fileURLToPath(
  new URL("../../tools/bundle/validate.ts", import.meta.url),
);

const A = {
  installation: randomUUID(),
  owner: randomUUID(),
  reviewer: randomUUID(),
  agent: randomUUID(),
  project: randomUUID(),
  privateProject: randomUUID(),
  branchProject: randomUUID(),
  username: "server-a-owner",
  password: "$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$server-a-only",
  sessionHash: "b".repeat(64),
};
const B = {
  installation: randomUUID(),
  owner: randomUUID(),
  project: randomUUID(),
};

const attachmentBytes = new TextEncoder().encode("portable attachment 内容\n");
const attachmentDigest = sha256Hex(attachmentBytes);
const ATTACHMENT_NAME = "field-notes.txt";
const SOURCE_URL = "https://example.test/notes";
const RETRIEVED_AT = "2026-01-02T00:00:00Z";

let sqlA: SqlClient;
let sqlB: SqlClient;
let storeA: LocalAttachmentStore;
let storeB: LocalAttachmentStore;
let workDir: string;
let bundleA: string;
let bundleV1: string;
let bundleV2: string;
let bundleAlt: string;
let exportResult: Awaited<ReturnType<typeof exportProjectBundle>>;

const question: { ref: RevisionRef } = { ref: {} as RevisionRef };
const evidence: { ref: RevisionRef } = { ref: {} as RevisionRef };
const dependent: { ref: RevisionRef } = { ref: {} as RevisionRef };
const branchRoot: { ref: RevisionRef } = { ref: {} as RevisionRef };
let branchNext: RevisionWrite | undefined;

function clientFor(schema: string): SqlClient {
  const sql = postgres(databaseUrl, {
    max: 4,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  clients.push(sql);
  return sql;
}

const person = (actorId: string) => ({
  identity: { type: "person" as const, actorId },
  authorize: createDbRevisionAuthorizer(),
});

/** One ledgered write, so tables that require an open operation accept rows. */
async function withOperation(
  sql: SqlClient,
  actorId: string,
  work: (tx: Tx, operationId: string) => Promise<void>,
): Promise<void> {
  const operationId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${actorId}, ${operationId}, ${REQUEST_SHA256})`;
    await work(tx, operationId);
    await tx`update operations set response_status = 201, completed_at = now()
      where actor_id = ${actorId} and id = ${operationId}`;
  });
}

async function seedProjects(sql: SqlClient): Promise<void> {
  await withOperation(sql, A.owner, async (tx, operationId) => {
    const projects: [string, string, "public" | "private"][] = [
      [A.project, "Exportable Project", "public"],
      [A.privateProject, "Secret Roster", "private"],
      [A.branchProject, "Branch Project", "public"],
    ];
    for (const [id, title, visibility] of projects)
      await tx`insert into projects
        (id, origin_id, title, visibility, write_actor_id, write_operation_id)
        values (${id}, ${A.installation}, ${title}, ${visibility},
          ${A.owner}, ${operationId})`;
    await tx`insert into project_policies
      (project_id, participation_rules, permitted_tools, evidence_criteria,
        min_independent_reviewers, require_human_decision,
        write_actor_id, write_operation_id)
      values (${A.project}, 'Bring sources and say what would falsify it.',
        ${["notes", "calculator"]}, 'Observation with a retrievable source.',
        1, true, ${A.owner}, ${operationId})`;
    await tx`insert into memberships (project_id, actor_id, role) values
      (${A.project}, ${A.owner}, 'owner'),
      (${A.project}, ${A.reviewer}, 'reviewer'),
      (${A.privateProject}, ${A.reviewer}, 'owner'),
      (${A.branchProject}, ${A.owner}, 'owner')`;
  });
  await sql`insert into agent_grants
    (id, project_id, agent_id, owner_id, actions, expires_at)
    values (${randomUUID()}, ${A.project}, ${A.agent}, ${A.owner},
      ${["record.read"]}, now() + interval '1 day')`;
}

async function seedRecords(sql: SqlClient): Promise<void> {
  question.ref = (
    await createRecord(sql, person(A.owner), {
      operationId: randomUUID(),
      projectId: A.project,
      content: {
        kind: "question",
        title: "Does the method transfer?",
        body: "Asked by the exporting server.",
      },
      visibility: "public",
      reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
      provenance: {
        sources: [
          {
            citation: "Original field notes",
            retrieval: {
              url: SOURCE_URL,
              retrievedAt: RETRIEVED_AT,
              sha256: null,
            },
          },
        ],
      },
    })
  ).revision.ref;

  evidence.ref = (
    await createRecord(sql, person(A.owner), {
      operationId: randomUUID(),
      projectId: A.project,
      content: {
        kind: "evidence",
        title: "Evidence with a file",
        body: "One observation and one attachment.",
        details: { basis: "observation" },
      },
      visibility: "public",
      reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
      provenance: {
        sources: [
          {
            citation: "Original field notes",
            retrieval: {
              url: SOURCE_URL,
              retrievedAt: RETRIEVED_AT,
              sha256: attachmentDigest,
            },
          },
        ],
      },
      links: [{ relation: "depends_on", to: question.ref }],
      attachments: [
        {
          name: ATTACHMENT_NAME,
          sha256: attachmentDigest,
          sizeBytes: attachmentBytes.byteLength,
          mediaType: "text/plain",
        },
      ],
    })
  ).revision.ref;

  // A private record in a project the exporter cannot read.
  const hidden = (
    await createRecord(sql, person(A.reviewer), {
      operationId: randomUUID(),
      projectId: A.privateProject,
      content: {
        kind: "evidence",
        title: "Secret roster intervals",
        body: "Never leaves the private project.",
        details: { basis: "dataset" },
      },
      visibility: "private",
      reuseTerms: { type: "no_reuse_granted" },
      provenance: { sources: [] },
    })
  ).revision.ref;

  // Public work by another member that depends on that private record.
  dependent.ref = (
    await createRecord(sql, person(A.reviewer), {
      operationId: randomUUID(),
      projectId: A.project,
      content: {
        kind: "assumption",
        title: "Depends on a private source",
        body: "The link target must not travel.",
      },
      visibility: "public",
      reuseTerms: { type: "no_reuse_granted" },
      provenance: { sources: [] },
      links: [{ relation: "depends_on", to: hidden }],
    })
  ).revision.ref;

  await withOperation(sql, A.reviewer, async (tx, operationId) => {
    await tx`insert into reviews
      (id, project_id, subject_revision_origin_id, subject_revision_id,
        author_id, author_kind, author_effective_owner_id, state,
        write_actor_id, write_operation_id)
      values (${randomUUID()}, ${A.project}, ${evidence.ref.originId},
        ${evidence.ref.revisionId}, ${A.reviewer}, 'human', ${A.reviewer},
        'requested', ${A.reviewer}, ${operationId})`;
  });
}

async function exportBranchBundles(
  sql: SqlClient,
  store: LocalAttachmentStore,
): Promise<void> {
  branchRoot.ref = (
    await createRecord(sql, person(A.owner), {
      operationId: randomUUID(),
      projectId: A.branchProject,
      content: {
        kind: "question",
        title: "Branch root",
        body: "Exported before the branch grew.",
      },
      visibility: "public",
      reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
      provenance: { sources: [] },
    })
  ).revision.ref;
  bundleV1 = await mkdtemp(join(workDir, "branch-v1-"));
  await exportProjectBundle(sql, store, {
    viewerActorId: A.owner,
    projectId: A.branchProject,
    outputDir: bundleV1,
  });

  branchNext = await appendBranch(sql);
  bundleV2 = await mkdtemp(join(workDir, "branch-v2-"));
  await exportProjectBundle(sql, store, {
    viewerActorId: A.owner,
    projectId: A.branchProject,
    outputDir: bundleV2,
  });

  await insertSiblingBranch(sql, bundleV2);
  bundleAlt = await mkdtemp(join(workDir, "branch-alt-"));
  await exportProjectBundle(sql, store, {
    viewerActorId: A.owner,
    projectId: A.branchProject,
    outputDir: bundleAlt,
  });
}

async function appendBranch(sql: SqlClient): Promise<RevisionWrite> {
  return appendRevisionFor(sql, branchRoot.ref);
}

/** A second branch from the same root, so the two heads cannot merge. */
async function insertSiblingBranch(
  sql: SqlClient,
  bundleDir: string,
): Promise<void> {
  const path = join(
    bundleDir,
    "revisions",
    branchRoot.ref.originId,
    `${branchRoot.ref.revisionId}.json`,
  );
  const root = JSON.parse(await readFile(path, "utf8")) as RecordRevision;
  await withOperation(sql, A.owner, async (tx, operationId) => {
    const sibling: RecordRevision = {
      ...root,
      ref: { ...root.ref, revisionId: randomUUID() },
      operationId,
      parents: [root.ref],
      createdAt: new Date().toISOString(),
      content: {
        kind: "question",
        title: "Sibling branch",
        body: "A branch the importing server never saw.",
      },
    };
    await tx`insert into record_revisions
      (document, write_actor_id, write_operation_id)
      values (${tx.json(sibling as unknown as postgres.JSONValue)},
        ${A.owner}, ${operationId})`;
  });
}

async function appendRevisionFor(
  sql: SqlClient,
  ref: RevisionRef,
): Promise<RevisionWrite> {
  const { appendRevision } = await import("../../packages/db/src/revisions");
  return appendRevision(sql, person(A.owner), {
    operationId: randomUUID(),
    projectId: A.branchProject,
    recordId: ref.recordId,
    baseRevisionId: ref.revisionId,
    content: {
      kind: "question",
      title: "Branch head",
      body: "Added after the first export.",
    },
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
  });
}

/** Row counts that prove what an import did and did not create. */
async function countRows(sql: SqlClient, projectId: string) {
  const [row] = await sql<
    Record<
      | "revisions"
      | "links"
      | "assets"
      | "reviews"
      | "conclusions"
      | "memberships"
      | "accounts"
      | "sessions"
      | "invitations"
      | "grants"
      | "credentials",
      number
    >[]
  >`select
    (select count(*)::int from record_revisions
      where project_id = ${projectId}) as revisions,
    (select count(*)::int from revision_links l join record_revisions r
      on r.origin_id = l.from_origin_id and r.id = l.from_revision_id
      where r.project_id = ${projectId}) as links,
    (select count(*)::int from revision_assets f join record_revisions r
      on r.origin_id = f.origin_id and r.id = f.revision_id
      where r.project_id = ${projectId}) as assets,
    (select count(*)::int from reviews where project_id = ${projectId}) as reviews,
    (select count(*)::int from conclusions
      where project_id = ${projectId}) as conclusions,
    (select count(*)::int from memberships
      where project_id = ${projectId}) as memberships,
    (select count(*)::int from local_accounts) as accounts,
    (select count(*)::int from sessions) as sessions,
    (select count(*)::int from invitations) as invitations,
    (select count(*)::int from agent_grants
      where project_id = ${projectId}) as grants,
    (select count(*)::int from agent_credentials) as credentials`;
  if (!row) throw new Error("counts unavailable");
  return row;
}

/** Every text file in a bundle, joined, for leak checks. */
async function bundleText(dir: string): Promise<string> {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  const parts: string[] = [];
  for (const entry of found) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? dir, entry.name);
    if (path.includes(`${join(dir, "attachments")}`)) continue;
    parts.push(await readFile(path, "utf8"));
  }
  return parts.join("\n");
}

async function copyBundle(from: string, label: string): Promise<string> {
  const target = await mkdtemp(join(workDir, `${label}-`));
  await cp(from, target, { recursive: true });
  return target;
}

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[]): Promise<CliRun> {
  try {
    const { stdout, stderr } = await execFileAsync("bun", [CLI, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

beforeAll(async () => {
  const migrations = await loadMigrations();
  await admin.unsafe(`create schema "${schemaA}"`);
  await admin.unsafe(`create schema "${schemaB}"`);
  sqlA = clientFor(schemaA);
  sqlB = clientFor(schemaB);
  await migrate(sqlA, migrations);
  await migrate(sqlB, migrations);
  workDir = await mkdtemp(join(tmpdir(), "bundle-test-"));
  storeA = new LocalAttachmentStore({
    rootDir: await mkdtemp(join(workDir, "store-a-")),
  });
  storeB = new LocalAttachmentStore({
    rootDir: await mkdtemp(join(workDir, "store-b-")),
  });
  await storeA.put([attachmentBytes], { expectedDigest: attachmentDigest });

  await sqlA`insert into installation (id) values (${A.installation})`;
  await sqlA`insert into actors (id, kind, display_name, owner_id) values
    (${A.owner}, 'human', 'Server A Owner', null),
    (${A.reviewer}, 'human', 'Server A Reviewer', null),
    (${A.agent}, 'agent', 'Server A Helper', ${A.owner})`;
  await sqlA`insert into local_accounts (actor_id, username, password_hash)
    values (${A.owner}, ${A.username}, ${A.password})`;
  await sqlA`insert into sessions (id, actor_id, token_hash, expires_at)
    values (${randomUUID()}, ${A.owner}, ${A.sessionHash},
      now() + interval '1 day')`;
  await seedProjects(sqlA);
  await seedRecords(sqlA);

  bundleA = await mkdtemp(join(workDir, "project-"));
  exportResult = await exportProjectBundle(sqlA, storeA, {
    viewerActorId: A.owner,
    projectId: A.project,
    outputDir: bundleA,
  });
  await exportBranchBundles(sqlA, storeA);

  await sqlB`insert into installation (id) values (${B.installation})`;
  await sqlB`insert into actors (id, kind, display_name, owner_id) values
    (${B.owner}, 'human', 'Server B Owner', null)`;
  await withOperation(sqlB, B.owner, async (tx, operationId) => {
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${B.project}, ${B.installation}, 'Local Server B Project',
        'public', ${B.owner}, ${operationId})`;
  });
  await sqlB`insert into memberships (project_id, actor_id, role)
    values (${B.project}, ${B.owner}, 'owner')`;
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => {})));
  for (const name of schemas)
    await admin
      .unsafe(`drop schema if exists "${name}" cascade`)
      .catch(() => undefined);
  await admin.end({ timeout: 5 }).catch(() => {});
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

test("exports one project as a self-verifying directory", async () => {
  expect(exportResult.summary).toMatchObject({
    formatVersion: 1,
    originId: A.installation,
    projectId: A.project,
    revisionCount: 3,
    linkCount: 1,
    attachmentCount: 1,
    reviewCount: 1,
    omittedDependency: true,
  });
  expect(exportResult.manifest.entries.map((e) => e.path)).toEqual(
    expect.arrayContaining([
      "project.json",
      "links.json",
      "reviews.json",
      "attachments.json",
      "integrity-note.txt",
      `attachments/${attachmentDigest}`,
    ]),
  );

  const offline = await validateBundleDirectory(bundleA);
  expect(offline).toEqual({ valid: true, summary: exportResult.summary });

  const cli = await runCli([bundleA]);
  expect(cli.code, cli.stderr).toBe(0);
  expect(JSON.parse(cli.stdout).valid).toBe(true);
});

test("omits an unreadable dependency without leaking it", async () => {
  const text = await bundleText(bundleA);
  for (const secret of [
    "Secret Roster",
    "Secret roster intervals",
    "Never leaves the private project",
    A.username,
    A.password,
    A.sessionHash,
    "Server A Helper",
  ]) {
    expect(text).not.toContain(secret);
  }
  // Exactly one marker, and it names nothing.
  expect(exportResult.manifest.omissions).toEqual([
    { visibleMissingDependency: true },
  ]);
  const links = JSON.parse(
    await readFile(join(bundleA, "links.json"), "utf8"),
  ) as { links: { relation: string }[] };
  expect(links.links).toHaveLength(1);
  // The public dependent revision still travels, with its link dropped.
  const dependentFile = await readFile(
    join(
      bundleA,
      "revisions",
      dependent.ref.originId,
      `${dependent.ref.revisionId}.json`,
    ),
    "utf8",
  );
  expect(dependentFile).toContain("Depends on a private source");
});

test("rejects tampered, traversing, oversized, and duplicate-content bundles", async () => {
  const tampered = await copyBundle(bundleA, "tampered");
  const target = join(
    tampered,
    "revisions",
    question.ref.originId,
    `${question.ref.revisionId}.json`,
  );
  const original = await readFile(target, "utf8");
  await writeFile(
    target,
    original.replace("Does the method transfer?", "Does the method transfEr?"),
    "utf8",
  );
  const tamperedResult = await validateBundleDirectory(tampered);
  expect(tamperedResult.valid).toBe(false);
  if (!tamperedResult.valid)
    expect(tamperedResult.issues.map((i) => i.code)).toContain("hash_mismatch");
  expect((await runCli([tampered])).code).toBe(1);

  const traversal = await copyBundle(bundleA, "traversal");
  const manifestPath = join(traversal, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    entries: { path: string }[];
    omissions: unknown[];
  };
  const first = manifest.entries[0];
  if (first) first.path = "../escape.json";
  await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
  const traversalResult = await validateBundleDirectory(traversal);
  expect(traversalResult.valid).toBe(false);
  if (!traversalResult.valid)
    expect(traversalResult.issues.map((i) => i.code)).toContain(
      "invalid_manifest",
    );

  const oversized = await validateBundleDirectory(bundleA, {
    maxTotalBytes: 1,
  });
  expect(oversized.valid).toBe(false);
  if (!oversized.valid)
    expect(oversized.issues.map((i) => i.code)).toContain(
      "size_limit_exceeded",
    );
  expect((await runCli([bundleA, "--max-bytes", "1"])).code).toBe(1);

  const duplicated = await copyBundle(bundleA, "duplicate");
  const sourcePath = join(
    duplicated,
    "revisions",
    evidence.ref.originId,
    `${evidence.ref.revisionId}.json`,
  );
  const bytes = await readFile(sourcePath);
  const extraPath = `revisions/${evidence.ref.originId}/${randomUUID()}.json`;
  await writeFile(join(duplicated, ...extraPath.split("/")), bytes);
  const duplicateManifest = JSON.parse(
    await readFile(join(duplicated, "manifest.json"), "utf8"),
  ) as {
    entries: {
      path: string;
      sizeBytes: number;
      sha256: string;
      contentKind: string;
    }[];
  };
  const evidenceEntry = duplicateManifest.entries.find(
    (entry) =>
      entry.path ===
      `revisions/${evidence.ref.originId}/${evidence.ref.revisionId}.json`,
  );
  expect(evidenceEntry).toBeDefined();
  duplicateManifest.entries.push({
    path: extraPath,
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    contentKind: evidenceEntry?.contentKind ?? "evidence",
  });
  await writeFile(
    join(duplicated, "manifest.json"),
    JSON.stringify(duplicateManifest),
    "utf8",
  );
  const duplicateResult = await validateBundleDirectory(duplicated);
  expect(duplicateResult.valid).toBe(false);
  if (!duplicateResult.valid)
    expect(duplicateResult.issues.map((i) => i.code)).toContain(
      "invalid_revision",
    );
});

test("shuts server A down before importing", async () => {
  await sqlA.end({ timeout: 5 });
  await expect(sqlA`select 1`).rejects.toBeTruthy();
});

test("dry run reports new work and zero rights transfer", async () => {
  const plan = await dryRunImportBundle(sqlB, {
    actorId: B.owner,
    bundleDir: bundleA,
  });
  expect(plan.projectAction).toBe("create");
  expect(plan.projectId).toBe(A.project);
  expect(plan.counts).toEqual({
    new: 3,
    identical: 0,
    divergent: 0,
    missing_dependency: 0,
    unsupported: 0,
  });
  expect(plan.links).toEqual({ inBundle: 1, importable: 1 });
  expect(plan.attachments).toEqual({
    count: 1,
    totalBytes: attachmentBytes.byteLength,
  });
  expect(plan.unresolvedOmissions).toBe(true);
  expect(plan.reviewClaims).toMatchObject({ reviews: 1, adopted: 0 });
  expect(plan.roleTransfer).toEqual({
    memberships: 0,
    agentGrants: 0,
    localAccounts: 0,
    sessions: 0,
    invitations: 0,
    approvals: 0,
  });
  expect(plan.revisions.map(toImportOutcome).map((o) => o.status)).toEqual([
    "new",
    "new",
    "new",
  ]);
  // A dry run writes nothing.
  const [before] = await sqlB<{ revisions: number }[]>`
    select count(*)::int as revisions from record_revisions`;
  expect(before?.revisions).toBe(0);
});

test("imports twice without duplicating records, revisions, links, or files", async () => {
  const afterCommit: PostImportedBundle[] = [];
  const first = await importProjectBundle(sqlB, storeB, {
    actorId: B.owner,
    operationId: randomUUID(),
    bundleDir: bundleA,
    onAfterCommit: async (context) => {
      afterCommit.push(context);
    },
  });
  expect(first.projectCreated).toBe(true);
  expect(first.imported).toHaveLength(3);
  expect(first.divergent).toEqual([]);
  expect(first.missingDependency).toEqual([]);
  expect(first.linksImported).toBe(1);
  expect(afterCommit).toHaveLength(1);
  expect(afterCommit[0]?.projectId).toBe(A.project);
  expect(afterCommit[0]?.importedRevisions).toHaveLength(3);

  const rowsAfterFirst = await countRows(sqlB, A.project);
  expect(rowsAfterFirst).toEqual({
    revisions: 3,
    links: 1,
    assets: 1,
    reviews: 0,
    conclusions: 0,
    memberships: 1,
    accounts: 0,
    sessions: 0,
    invitations: 0,
    grants: 0,
    credentials: 0,
  });

  const second = await importProjectBundle(sqlB, storeB, {
    actorId: B.owner,
    operationId: randomUUID(),
    bundleDir: bundleA,
  });
  expect(second.replayed).toBe(false);
  expect(second.imported).toEqual([]);
  expect(second.skipped).toHaveLength(3);
  expect(await countRows(sqlB, A.project)).toEqual(rowsAfterFirst);

  const [totals] = await sqlB<
    { records: number; revisions: number; links: number; assets: number }[]
  >`select
    (select count(*)::int from records) as records,
    (select count(*)::int from record_revisions) as revisions,
    (select count(*)::int from revision_links) as links,
    (select count(*)::int from assets) as assets`;
  expect(totals).toEqual({ records: 3, revisions: 3, links: 1, assets: 1 });

  const [actorCount] = await sqlB<{ actors: number }[]>`
    select count(*)::int as actors from actors`;
  expect(actorCount?.actors).toBe(1);
  const [imported] = await sqlB<{ originId: string; title: string }[]>`
    select origin_id as "originId", title from projects where id = ${A.project}`;
  expect(imported).toEqual({
    originId: A.installation,
    title: "Exportable Project",
  });

  const stored = await storeB.stat(attachmentDigest);
  expect(stored?.byteLength).toBe(attachmentBytes.byteLength);
  const chunks: Uint8Array[] = [];
  for await (const chunk of await storeB.read(attachmentDigest))
    chunks.push(chunk);
  expect(
    Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
  ).toBe(Buffer.from(attachmentBytes).toString("utf8"));
});

test("keeps the origin's claims without adopting any review", async () => {
  const [source] = await sqlB<{ document: RecordRevision }[]>`
    select document from record_revisions
    where origin_id = ${evidence.ref.originId} and id = ${evidence.ref.revisionId}`;
  const revision = source?.document;
  expect(revision?.ref).toEqual(evidence.ref);
  expect(revision?.contributors[0]?.actor).toEqual({
    originId: A.installation,
    actorId: A.owner,
  });
  expect(revision?.provenance.sources[0]?.citation).toBe(
    "Original field notes",
  );

  const [head] = await sqlB<{ headId: string }[]>`
    select current_revision_id as "headId" from records
    where origin_id = ${question.ref.originId} and id = ${question.ref.recordId}`;
  expect(head?.headId).toBe(question.ref.revisionId);
  const [credential] = await sqlB<{ count: number }[]>`
    select count(*)::int as count from local_accounts`;
  expect(credential?.count).toBe(0);
});

test("adds a divergent branch without overwriting either history", async () => {
  await importProjectBundle(sqlB, storeB, {
    actorId: B.owner,
    operationId: randomUUID(),
    bundleDir: bundleV1,
  });
  const advanced = await importProjectBundle(sqlB, storeB, {
    actorId: B.owner,
    operationId: randomUUID(),
    bundleDir: bundleV2,
  });
  expect(advanced.imported).toHaveLength(1);
  expect(advanced.divergent).toEqual([]);
  expect(advanced.imported[0]).toEqual(branchNext?.revision.ref);
  const [afterV2] = await sqlB<{ headId: string }[]>`
    select current_revision_id as "headId" from records
    where origin_id = ${branchRoot.ref.originId} and id = ${branchRoot.ref.recordId}`;
  expect(afterV2?.headId).toBe(branchNext?.revision.ref.revisionId);

  const branched = await importProjectBundle(sqlB, storeB, {
    actorId: B.owner,
    operationId: randomUUID(),
    bundleDir: bundleAlt,
  });
  expect(branched.imported).toHaveLength(1);
  expect(branched.skipped).toHaveLength(2);
  expect(branched.divergent).toEqual([
    {
      originId: branchRoot.ref.originId,
      recordId: branchRoot.ref.recordId,
      localHeadId: branchNext?.revision.ref.revisionId,
      importedHeadId: branched.imported[0]?.revisionId,
    },
  ]);
  const [kept] = await sqlB<{ headId: string; revisions: number }[]>`
    select r.current_revision_id as "headId",
      (select count(*)::int from record_revisions d
        where d.origin_id = r.origin_id and d.record_id = r.id) as revisions
    from records r
    where r.origin_id = ${branchRoot.ref.originId}
      and r.id = ${branchRoot.ref.recordId}`;
  expect(kept?.revisions).toBe(3);
  expect(kept?.headId).toBe(branchNext?.revision.ref.revisionId);
});

test("extends the imported work with a local revision citing the original", async () => {
  const extended = await createRecord(sqlB, person(B.owner), {
    operationId: randomUUID(),
    projectId: B.project,
    content: {
      kind: "result",
      title: "Built on imported evidence",
      body: "Continues the imported line without copying its rights.",
    },
    visibility: "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: {
      sources: [
        {
          citation: "Original field notes",
          retrieval: {
            url: SOURCE_URL,
            retrievedAt: RETRIEVED_AT,
            sha256: attachmentDigest,
          },
        },
      ],
    },
    links: [{ relation: "depends_on", to: evidence.ref }],
  });
  expect(extended.revision.ref.originId).toBe(B.installation);
  expect(extended.links).toEqual([
    {
      from: extended.revision.ref,
      to: evidence.ref,
      relation: "depends_on",
    },
  ]);
  expect(extended.revision.provenance.sources[0]?.retrieval?.url).toBe(
    SOURCE_URL,
  );
  const [cited] = await sqlB<{ citation: string }[]>`
    select document #>> '{provenance,sources,0,citation}' as citation
    from record_revisions
    where origin_id = ${evidence.ref.originId} and id = ${evidence.ref.revisionId}`;
  expect(cited?.citation).toBe("Original field notes");
});
