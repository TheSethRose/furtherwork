import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import {
  BACKUP_TYPE,
  type BackupManifest,
  type DatabaseSnapshot,
} from "./backup";

const MANIFEST_FILE = "backup-manifest.json";
const DATABASE_FILE = "database.json";
const ATTACHMENT_DIR = "attachments";
const DIGEST_RE = /^[0-9a-f]{64}$/;
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

export type RestoreMode = "replace_primary" | "isolated_clone";

export interface RestoreOptions {
  backupDir: string;
  fileRoot: string;
  /** `replace_primary` recovers the original; `isolated_clone` opens a copy. */
  mode: RestoreMode;
  /** Revokes sessions and agent grants even for `replace_primary`. */
  rotateCredentials?: boolean | undefined;
}

export interface RestoreVerificationReport {
  verified: boolean;
  durationMs: number;
  mode: RestoreMode;
  revisionCount: number;
  attachmentCount: number;
  activeMemberships: number;
  /** Tasks still open, plus queued jobs — work a worker will pick up next. */
  pendingTasks: number;
  credentialsRotated: { sessions: number; agentGrants: number };
  installationIdChanged: boolean;
  installationId: string;
  tablesRestored: number;
  issues: string[];
}

/** Thrown before any write when an artifact fails its checksum. */
export class BackupIntegrityError extends Error {
  override readonly name = "BackupIntegrityError";
  constructor(readonly issues: readonly string[]) {
    super("Backup artifacts failed verification; nothing was written");
  }
}

const quoteIdentifier = (name: string): string => {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Refusing unsafe identifier ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
};

const sha256Of = (data: Buffer): string =>
  createHash("sha256").update(data).digest("hex");

export async function readManifest(
  backupDir: string,
): Promise<{ manifest: BackupManifest; snapshot: DatabaseSnapshot }> {
  const raw = await readFile(join(backupDir, MANIFEST_FILE), "utf8");
  const manifest = JSON.parse(raw) as BackupManifest;
  if (manifest.backupType !== BACKUP_TYPE) {
    throw new Error("Not a full installation backup");
  }
  const snapshot = JSON.parse(
    await readFile(join(backupDir, DATABASE_FILE), "utf8"),
  ) as DatabaseSnapshot;
  return { manifest, snapshot };
}

/** Verifies every artifact checksum before the first write. */
async function verifyArtifacts(
  backupDir: string,
  manifest: BackupManifest,
): Promise<string[]> {
  const issues: string[] = [];
  for (const artifact of manifest.artifacts) {
    const path = join(backupDir, artifact.path);
    try {
      const data = await readFile(path);
      if (data.byteLength !== artifact.bytes) {
        issues.push(`size mismatch: ${artifact.path}`);
      } else if (sha256Of(data) !== artifact.sha256) {
        issues.push(`checksum mismatch: ${artifact.path}`);
      }
    } catch {
      issues.push(`missing artifact: ${artifact.path}`);
    }
  }
  return issues;
}

async function assertTargetIsEmpty(
  tx: postgres.TransactionSql,
  snapshot: DatabaseSnapshot,
): Promise<void> {
  const present = await tx<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = current_schema() and table_type = 'BASE TABLE'`;
  const existing = new Set(present.map((row) => row.table_name));
  for (const table of snapshot.tables) {
    if (!existing.has(table.table)) {
      throw new Error(`Target database is missing table ${table.table}`);
    }
    const [row] = await tx.unsafe(
      `select count(*)::int as count from ${quoteIdentifier(table.table)}`,
    );
    if (Number(row?.count ?? 0) > 0) {
      throw new Error(
        "Target database is not empty; restore into a clean installation",
      );
    }
  }
}

/**
 * Inserts every table's rows in one transaction with history guards disabled,
 * so immutable history and append-only ledgers restore exactly as written.
 */
async function restoreRows(
  tx: postgres.TransactionSql,
  snapshot: DatabaseSnapshot,
): Promise<number> {
  await tx`set local session_replication_role = replica`;
  let restored = 0;
  for (const table of snapshot.tables) {
    if (table.rows.length === 0) continue;
    const columns = table.columns.map(quoteIdentifier).join(", ");
    const payload = tx.json(table.rows as postgres.JSONValue);
    await tx.unsafe(
      `insert into ${quoteIdentifier(table.table)} (${columns})
        select ${columns} from jsonb_populate_recordset(
          null::${quoteIdentifier(table.table)}, $1)`,
      [payload],
    );
    restored += table.rows.length;
  }
  return restored;
}

async function revokeCredentials(
  tx: postgres.TransactionSql,
): Promise<{ sessions: number; agentGrants: number }> {
  const [sessions] = await tx<{ count: number }[]>`
    with revoked as (
      update sessions set revoked_at = clock_timestamp()
      where revoked_at is null returning id)
    select count(*)::int as count from revoked`;
  const [grants] = await tx<{ count: number }[]>`
    with revoked as (
      update agent_grants set revoked_at = clock_timestamp()
      where revoked_at is null returning id)
    select count(*)::int as count from revoked`;
  await tx`update agent_credentials set revoked_at = clock_timestamp()
    where revoked_at is null`;
  return {
    sessions: Number(sessions?.count ?? 0),
    agentGrants: Number(grants?.count ?? 0),
  };
}

interface RestoreCounts {
  revisions: number;
  attachments: number;
  memberships: number;
  tasks: number;
  openTasks: number;
  queuedJobs: number;
  integrity: number;
}

async function readCounts(tx: postgres.TransactionSql): Promise<RestoreCounts> {
  const [row] = await tx<RestoreCounts[]>`
    select
      (select count(*)::int from record_revisions) as revisions,
      (select count(*)::int from revision_assets) as attachments,
      (select count(*)::int from memberships) as memberships,
      (select count(*)::int from tasks) as tasks,
      (select count(*)::int from tasks
        where state <> 'completed') as "openTasks",
      (select count(*)::int from jobs
        where state in ('pending', 'processing')) as "queuedJobs",
      ((select count(*)::int from records r
        where not exists (select 1 from record_revisions v
          where v.origin_id = r.origin_id and v.id = r.current_revision_id))
        + (select count(*)::int from revision_assets a
        where not exists (select 1 from assets s where s.sha256 = a.sha256)))
        as integrity`;
  if (!row) throw new Error("Restore count query returned no row");
  return row;
}

/** Copies content-addressed files back and proves each digest after the write. */
async function restoreAttachments(
  backupDir: string,
  fileRoot: string,
): Promise<{ count: number; issues: string[] }> {
  const issues: string[] = [];
  const source = join(backupDir, ATTACHMENT_DIR);
  let names: string[];
  try {
    names = await readdir(source);
  } catch {
    return { count: 0, issues };
  }
  let count = 0;
  for (const name of names) {
    if (!DIGEST_RE.test(name)) continue;
    const target = join(fileRoot, "objects", name.slice(0, 2), name);
    await mkdir(join(fileRoot, "objects", name.slice(0, 2)), {
      recursive: true,
      mode: 0o700,
    });
    await copyFile(join(source, name), target);
    const digest = sha256Of(await readFile(target));
    if (digest !== name) {
      issues.push(`attachment checksum mismatch: ${name}`);
      continue;
    }
    count++;
  }
  return { count, issues };
}

/**
 * Restores a clean installation from a full backup, then proves it before
 * handing control back. Nothing is written until every checksum passes.
 */
export async function restoreInstallationBackup(
  sql: postgres.Sql,
  opts: RestoreOptions,
): Promise<RestoreVerificationReport> {
  const startedAt = Date.now();
  if (!opts.fileRoot.trim()) throw new Error("fileRoot is required");
  const backupDir = resolve(opts.backupDir);
  const { manifest, snapshot } = await readManifest(backupDir);
  const artifactIssues = await verifyArtifacts(backupDir, manifest);
  if (artifactIssues.length > 0) throw new BackupIntegrityError(artifactIssues);
  if (manifest.installationId !== snapshot.installationId) {
    throw new BackupIntegrityError(["installation identity mismatch"]);
  }
  const [ledger] = await sql<{ version: number | null }[]>`
    select max(version) as version from schema_migrations`;
  if (Number(ledger?.version ?? 0) !== snapshot.schemaVersion) {
    throw new BackupIntegrityError([
      "target schema version differs from the backup; run migrations first",
    ]);
  }

  const installationId = randomUUID();
  const installationIdChanged = opts.mode === "isolated_clone";
  let credentialsRotated = { sessions: 0, agentGrants: 0 };
  let restoredRows = 0;
  const outcome: { counts: RestoreCounts | null } = { counts: null };

  await sql.begin(async (tx) => {
    await assertTargetIsEmpty(tx, snapshot);
    restoredRows = await restoreRows(tx, snapshot);
    if (installationIdChanged) {
      await tx`update installation set id = ${installationId}`;
    }
    if (installationIdChanged || opts.rotateCredentials === true) {
      credentialsRotated = await revokeCredentials(tx);
    }
    outcome.counts = await readCounts(tx);
  });

  const restored = await restoreAttachments(backupDir, opts.fileRoot);
  const [identity] = await sql<{ id: string }[]>`
    select id::text as id from installation`;
  const finalCounts = outcome.counts;
  const issues = [...restored.issues];
  if (finalCounts === null) issues.push("restore transaction did not complete");
  if (finalCounts?.revisions !== manifest.counts.revisions) {
    issues.push("revision count does not match the backup");
  }
  if (restored.count !== manifest.counts.attachments) {
    issues.push("attachment count does not match the backup");
  }
  if (finalCounts?.attachments !== manifest.counts.attachments) {
    issues.push("attachment rows do not match the backup");
  }
  if (finalCounts?.memberships !== manifest.counts.activeMemberships) {
    issues.push("active memberships do not match the backup");
  }
  if (finalCounts?.tasks !== manifest.counts.pendingTasks) {
    issues.push("task rows do not match the backup");
  }
  if ((finalCounts?.integrity ?? 1) !== 0) {
    issues.push("restored attachments reference missing assets");
  }
  if (restoredRows <= 0) issues.push("no rows were restored");

  return {
    verified: issues.length === 0,
    durationMs: Date.now() - startedAt,
    mode: opts.mode,
    revisionCount: finalCounts?.revisions ?? 0,
    attachmentCount: restored.count,
    activeMemberships: finalCounts?.memberships ?? 0,
    pendingTasks:
      (finalCounts?.openTasks ?? 0) + (finalCounts?.queuedJobs ?? 0),
    credentialsRotated,
    installationIdChanged,
    installationId: String(identity?.id ?? ""),
    tablesRestored: snapshot.tables.length,
    issues,
  };
}

export function restoreOptions(
  env: Record<string, string | undefined>,
  backupDir: string,
): RestoreOptions {
  const fileRoot = env.FILE_ROOT?.trim() ?? "";
  if (!fileRoot) throw new Error("FILE_ROOT must be set to an absolute path");
  const mode =
    env.RESTORE_MODE === "isolated_clone"
      ? "isolated_clone"
      : "replace_primary";
  return {
    backupDir,
    fileRoot,
    mode,
    rotateCredentials: env.ROTATE_CREDENTIALS === "1",
  };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<RestoreVerificationReport> {
  const [backupDir] = argv;
  if (!backupDir) throw new Error("Usage: restore.ts <backupDir>");
  const opts = restoreOptions(env, backupDir);
  const sql = postgres(readDatabaseUrl(env), { max: 1, onnotice: () => {} });
  try {
    return await restoreInstallationBackup(sql, opts);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.verified ? 0 : 1);
    })
    .catch((error: unknown) => {
      const message =
        error instanceof BackupIntegrityError
          ? `${error.message}: ${error.issues.join(", ")}`
          : error instanceof Error
            ? error.message
            : "Restore failed";
      console.error(message);
      process.exit(1);
    });
}
