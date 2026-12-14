import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import { createRecord } from "@furtherwork/db/revisions";
import { writeWorkerHeartbeat } from "@furtherwork/db/runtime";
import postgresClient from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  bootstrapFirstAdmin,
  signIn,
} from "../../packages/core/src/access/accounts";
import {
  issueAgentGrant,
  registerAgent,
} from "../../packages/core/src/agents/service";
import { LocalAttachmentStore } from "../../packages/core/src/storage/local";
import { createTask } from "../../packages/core/src/work";
import { createInstallationBackup } from "../../scripts/admin/backup";
import { collectDiagnostics } from "../../scripts/admin/diagnostics";
import {
  inspectFailedJob,
  listFailedJobs,
  retryFailedJob,
} from "../../scripts/admin/jobs";
import {
  BackupIntegrityError,
  restoreInstallationBackup,
} from "../../scripts/admin/restore";
import {
  executeUpgrade,
  runUpgradePreflight,
  UpgradeError,
} from "../../scripts/admin/upgrade";
import {
  seedDisposableTestSchema,
  TEST_INSTALLATION_ID,
  TEST_OWNER_ID,
  TEST_PROJECT_ID,
  TEST_RECORD_ID,
  TEST_REVISION_ID,
} from "../db/support/seed";

type SqlClient = ReturnType<typeof postgresClient>;

const databaseUrl = readDatabaseUrl(process.env);
const admin = postgresClient(databaseUrl, { max: 1, onnotice: () => {} });
const clients: SqlClient[] = [];
const schemas: string[] = [];
const roots: string[] = [];
let migrations: Awaited<ReturnType<typeof loadMigrations>>;
const migrationsDir = fileURLToPath(
  new URL("../../packages/db/migrations", import.meta.url),
);

/** A disposable schema with the real migration history applied. */
async function freshSchema(
  migrationCount = Number.MAX_SAFE_INTEGER,
): Promise<{ schema: string; sql: SqlClient }> {
  const schema = `drill_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create schema "${schema}"`);
  schemas.push(schema);
  const sql = postgresClient(databaseUrl, {
    max: 4,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  clients.push(sql);
  await migrate(sql, migrations.slice(0, migrationCount));
  return { schema, sql };
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `furtherwork-${prefix}-`));
  roots.push(dir);
  return dir;
}

/** A failed job carrying text that must never leave the database. */
async function failedJob(sql: SqlClient, kind: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into jobs (id, kind, payload, state, attempt_count)
    values (${randomUUID()}, ${kind},
      ${sql.json({ privateNote: "secret-body-xyz", revisionId: TEST_REVISION_ID })},
      'failed', 3)
    returning id`;
  if (!row) throw new Error("failed to insert job");
  return row.id;
}

beforeAll(async () => {
  migrations = await loadMigrations();
});

afterAll(async () => {
  for (const sql of clients) await sql.end({ timeout: 5 }).catch(() => {});
  for (const schema of schemas) {
    await admin
      .unsafe(`drop schema if exists "${schema}" cascade`)
      .catch(() => undefined);
  }
  await admin.end({ timeout: 5 }).catch(() => undefined);
});

test("diagnostics report counts, worker lag, and never a private value", async () => {
  const { sql } = await freshSchema();
  const fileRoot = await tempDir("diagnostics-root");
  await writeWorkerHeartbeat(sql, "drill-worker");
  await failedJob(sql, "search.index");
  await failedJob(sql, "notification.fanout");
  const [revision] = await sql<
    { count: string }[]
  >`select count(*)::text as count from reviews
    where state in ('requested', 'in-progress')`;

  const report = await collectDiagnostics(
    sql,
    { fileRoot, version: "drill-build" },
    migrations,
  );
  expect(report.buildVersion).toBe("drill-build");
  expect(report.schemaVersion).toBe(migrations.at(-1)?.version);
  expect(report.pendingMigrationsCount).toBe(0);
  expect(report.workerActive).toBe(true);
  expect(report.workerLagSeconds).toBeLessThan(30);
  expect(report.failedJobsCount).toBe(2);
  expect(report.queuedJobsCount).toBe(0);
  expect(report.reviewBacklogCount).toBe(Number(revision?.count));
  expect(report.searchIndexLag).not.toBeNull();
  expect(report.storageWritable).toBe(true);
  expect(report.freeSpaceBytes).toBeGreaterThan(0);
  expect(report.latestBackupAgeSeconds).toBeNull();
  const serialized = JSON.stringify(report);
  expect(serialized).not.toContain("secret-body-xyz");
  expect(serialized).not.toContain("token");
});

test("failed jobs list, inspect without payload values, and retry", async () => {
  const { sql } = await freshSchema();
  const jobId = await failedJob(sql, "record.reindex");

  const listed = await listFailedJobs(sql);
  expect(listed.map((job) => job.id)).toContain(jobId);
  expect(JSON.stringify(listed)).not.toContain("secret-body-xyz");

  const inspected = await inspectFailedJob(sql, jobId);
  expect(inspected).toMatchObject({
    id: jobId,
    kind: "record.reindex",
    state: "failed",
    attempts: 3,
  });
  expect(inspected?.payloadKeys).toEqual(["privateNote", "revisionId"]);
  expect(JSON.stringify(inspected)).not.toContain("secret-body-xyz");
  expect(JSON.stringify(inspected)).not.toContain(TEST_REVISION_ID);

  const retried = await retryFailedJob(sql, jobId);
  expect(retried.state).toBe("pending");
  expect(retried.attempts).toBe(0);
  expect(await listFailedJobs(sql)).not.toContainEqual(
    expect.objectContaining({ id: jobId }),
  );
  await expect(retryFailedJob(sql, jobId)).rejects.toThrow(
    "No failed job with that ID",
  );
});

test("earlier schema and a failed upgrade abort with a pre-upgrade backup", async () => {
  const { sql } = await freshSchema(6);
  const fileRoot = await tempDir("upgrade-root");
  const backupDir = join(fileRoot, "pre-upgrade");
  const brokenDir = await tempDir("broken-migrations");
  for (const name of await readdir(migrationsDir)) {
    if (name.endsWith(".sql") && Number(name.slice(0, 4)) < 7) {
      await copyFile(join(migrationsDir, name), join(brokenDir, name));
    }
  }
  await writeFile(
    join(brokenDir, "0007_broken.sql"),
    "create table half_applied (id integer); select 1 / 0;\n",
  );
  const before = await runUpgradePreflight(sql, {
    fileRoot,
    targetVersion: 7,
  });
  expect(before.currentVersion).toBe(6);
  expect(before.earlierSchema).toBe(true);
  expect(before.pendingMigrations).toEqual([7, 8]);
  expect(before.issues).toEqual([]);

  const options = {
    fileRoot,
    migrationsDir: brokenDir,
    targetVersion: 7,
    backupDir,
    databaseUrl,
  };
  const lockHolder = postgresClient(databaseUrl, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: "public" },
  });
  try {
    await lockHolder`select pg_advisory_lock(hashtext('furtherwork.upgrade'))`;
    await expect(executeUpgrade(sql, options)).rejects.toThrow(
      "Another upgrade is already running",
    );
  } finally {
    await lockHolder.end({ timeout: 5 }).catch(() => undefined);
  }

  const error = await executeUpgrade(sql, options).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UpgradeError);
  const failure = error as UpgradeError;
  expect(failure.restoreFromBackup).toBe(backupDir);
  const manifest = JSON.parse(
    await readFile(join(backupDir, "backup-manifest.json"), "utf8"),
  ) as { backupType: string };
  expect(manifest.backupType).toBe("full_installation_backup");
  const [ledger] = await sql<
    { version: number }[]
  >`select max(version) as version from schema_migrations`;
  expect(ledger?.version).toBe(6);
});

test("disaster recovery restores revisions, files, rights, and pending work", async () => {
  const { sql } = await freshSchema();
  const fileRoot = await tempDir("drill-live-root");
  await seedDisposableTestSchema(sql);
  const store = new LocalAttachmentStore({ rootDir: fileRoot });
  const object = await store.put([Buffer.from("drill attachment body")]);
  const context = {
    identity: { type: "person", actorId: TEST_OWNER_ID } as const,
    authorize: async () => true,
  };
  const written = await createRecord(sql, context, {
    operationId: randomUUID(),
    projectId: TEST_PROJECT_ID,
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: {
      kind: "question",
      title: "Attachment drill record",
      body: "Body that must survive a full restore.",
    },
    attachments: [
      {
        name: "drill.txt",
        sha256: object.digest,
        sizeBytes: object.byteLength,
        mediaType: "text/plain",
      },
    ],
  });
  await createTask(sql, {
    actorId: TEST_OWNER_ID,
    operationId: randomUUID(),
    projectId: TEST_PROJECT_ID,
    title: "Pending drill task",
    baseRevisionRef: {
      originId: TEST_INSTALLATION_ID,
      recordId: TEST_RECORD_ID,
      revisionId: TEST_REVISION_ID,
    },
  });
  const { account } = await bootstrapFirstAdmin(sql, {
    username: "drill.admin",
    displayName: "Drill Admin",
    password: "correct horse battery",
  });
  await sql`insert into memberships (project_id, actor_id, role)
    values (${TEST_PROJECT_ID}, ${account.actorId}, 'owner')`;
  await signIn(sql, {
    username: account.username,
    password: "correct horse battery",
  });
  const agent = await registerAgent(sql, {
    ownerActorId: account.actorId,
    displayName: "Drill Agent",
  });
  await issueAgentGrant(sql, {
    ownerActorId: account.actorId,
    agentId: agent.agentId,
    projectId: TEST_PROJECT_ID,
    actions: ["record.read"],
    expiresAt: new Date(Date.now() + 86_400_000),
  });

  const envFile = join(fileRoot, "recovery.env");
  await writeFile(envFile, "SESSION_SECRET=drill-secret-value-not-real\n", {
    mode: 0o600,
  });
  const backupDir = join(fileRoot, "backup");
  const backup = await createInstallationBackup(sql, {
    databaseUrl,
    fileRoot,
    outDir: backupDir,
    envFilePath: envFile,
  });
  expect(backup.backupType).toBe("full_installation_backup");
  expect(backup.counts.revisions).toBeGreaterThanOrEqual(2);
  expect(backup.counts.attachments).toBe(1);
  expect(backup.counts.sessions).toBeGreaterThanOrEqual(1);
  expect(backup.counts.agentGrants).toBe(1);
  expect(backup.secretsIncluded).toBe(true);
  const secretsMode = (await stat(join(backupDir, "secrets.env"))).mode & 0o777;
  expect(secretsMode).toBe(0o600);
  expect(written.revision.ref.revisionId).toBeTruthy();

  // Total loss: a clean schema and a file store with no objects at all.
  const target = await freshSchema();
  const cleanRoot = await tempDir("drill-clean-root");
  const report = await restoreInstallationBackup(target.sql, {
    backupDir,
    fileRoot: cleanRoot,
    mode: "isolated_clone",
  });

  expect(report.verified).toBe(true);
  expect(report.revisionCount).toBe(backup.counts.revisions);
  expect(report.attachmentCount).toBe(1);
  expect(report.activeMemberships).toBe(backup.counts.activeMemberships);
  expect(report.pendingTasks).toBeGreaterThanOrEqual(1);
  expect(report.installationIdChanged).toBe(true);
  expect(report.installationId).not.toBe(TEST_INSTALLATION_ID);
  expect(report.credentialsRotated.sessions).toBeGreaterThanOrEqual(1);
  expect(report.credentialsRotated.agentGrants).toBe(1);
  expect(report.durationMs).toBeGreaterThan(0);

  const [live] = await target.sql<
    { sessions: number; grants: number; revision: string }[]
  >`select
      (select count(*)::int from sessions where revoked_at is null) as sessions,
      (select count(*)::int from agent_grants where revoked_at is null) as grants,
      (select current_revision_id::text from records
        where origin_id = ${TEST_INSTALLATION_ID} and id = ${TEST_RECORD_ID})
        as revision`;
  expect(live?.sessions).toBe(0);
  expect(live?.grants).toBe(0);
  expect(live?.revision).toBe(TEST_REVISION_ID);

  const restoredFile = join(
    cleanRoot,
    "objects",
    object.digest.slice(0, 2),
    object.digest,
  );
  expect(await readFile(restoredFile, "utf8")).toBe("drill attachment body");

  // RPO: nothing committed before the backup was lost.
  expect(backup.counts.revisions - report.revisionCount).toBe(0);

  // A restore never overwrites a populated installation.
  await expect(
    restoreInstallationBackup(target.sql, {
      backupDir,
      fileRoot: cleanRoot,
      mode: "replace_primary",
    }),
  ).rejects.toThrow("Target database is not empty");
});

test("a corrupted backup is refused before any write", async () => {
  const { sql } = await freshSchema();
  const fileRoot = await tempDir("corrupt-root");
  await mkdir(fileRoot, { recursive: true });
  const backupDir = join(fileRoot, "backup");
  await createInstallationBackup(sql, {
    databaseUrl,
    fileRoot,
    outDir: backupDir,
  });
  await writeFile(join(backupDir, "database.json"), '{"tampered":true}');
  const target = await freshSchema();
  const error = await restoreInstallationBackup(target.sql, {
    backupDir,
    fileRoot: await tempDir("corrupt-target"),
    mode: "replace_primary",
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BackupIntegrityError);
  const [row] = await target.sql<{ count: number }[]>`
    select count(*)::int as count from actors`;
  expect(row?.count).toBe(0);
});
