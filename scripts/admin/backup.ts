import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";

const execFileAsync = promisify(execFile);

/**
 * Full-installation backup. This is not a project bundle: a project bundle is a
 * portable, rights-preserving export a person can move between servers. This
 * artifact set is the whole server — database, files, identity, and secrets —
 * and only an operator restores it.
 */
export const BACKUP_TYPE = "full_installation_backup";
/** The other backup family, kept here so the two can never be confused. */
export const PROJECT_BUNDLE_TYPE = "project_bundle";

const MANIFEST_FILE = "backup-manifest.json";
const DATABASE_FILE = "database.json";
const SECRETS_FILE = "secrets.env";
const LOGICAL_DUMP_FILE = "postgres.dump";
const ATTACHMENT_DIR = "attachments";
const DIGEST_RE = /^[0-9a-f]{64}$/;
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

export interface BackupArtifact {
  /** Path relative to the backup directory. */
  path: string;
  sha256: string;
  bytes: number;
}

export interface BackupCounts {
  revisions: number;
  attachments: number;
  actors: number;
  activeMemberships: number;
  pendingTasks: number;
  sessions: number;
  agentGrants: number;
}

export interface BackupManifest {
  backupType: typeof BACKUP_TYPE;
  createdAt: string;
  installationId: string;
  schemaVersion: number;
  /** Set when a logical dump from the host `pg_dump` is included. */
  hostDumpIncluded: boolean;
  secretsIncluded: boolean;
  counts: BackupCounts;
  artifacts: BackupArtifact[];
  notes: string[];
}

export interface InstallationBackupOptions {
  databaseUrl: string;
  fileRoot: string;
  outDir: string;
  /** Copied to `secrets.env` with mode 0600 so recovery never depends on memory. */
  envFilePath?: string | undefined;
  /** Also run the host `pg_dump` when the binary exists. */
  includeLogicalDump?: boolean | undefined;
}

export interface InstallationBackupResult extends BackupManifest {
  backupDir: string;
}

interface TableSnapshot {
  table: string;
  columns: string[];
  rows: unknown[];
}

export interface DatabaseSnapshot {
  backupType: typeof BACKUP_TYPE;
  createdAt: string;
  installationId: string;
  schemaVersion: number;
  tables: TableSnapshot[];
}

const quoteIdentifier = (name: string): string => {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Refusing unsafe identifier ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
};

export const sha256Of = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

async function hashFile(
  path: string,
): Promise<{ sha256: string; bytes: number }> {
  const data = await readFile(path);
  return { sha256: sha256Of(data), bytes: data.byteLength };
}

/** Every table in the current schema, with its writable columns. */
async function tableColumns(
  tx: postgres.TransactionSql,
): Promise<Map<string, string[]>> {
  const rows = await tx<{ table_name: string; column_name: string }[]>`
    select c.table_name, c.column_name
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = current_schema() and c.is_generated = 'NEVER'
      and t.table_type = 'BASE TABLE' and c.table_name <> 'schema_migrations'
    order by c.table_name, c.ordinal_position`;
  const tables = new Map<string, string[]>();
  for (const row of rows) {
    const columns = tables.get(row.table_name) ?? [];
    columns.push(row.column_name);
    tables.set(row.table_name, columns);
  }
  return tables;
}

/** Reads every row of every table in one repeatable-read, read-only snapshot. */
async function snapshotDatabase(
  tx: postgres.TransactionSql,
  createdAt: string,
): Promise<DatabaseSnapshot> {
  const tables = await tableColumns(tx);
  const [identity] = await tx<{ id: string | null }[]>`
    select id::text as id from installation`;
  const [ledger] = await tx<{ version: number | null }[]>`
    select max(version) as version from schema_migrations`;
  const snapshot: TableSnapshot[] = [];
  for (const [table, columns] of [...tables].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const listed = columns.map(quoteIdentifier).join(", ");
    const rows = await tx.unsafe(
      `select coalesce(json_agg(t), '[]'::json) as rows
        from (select ${listed} from ${quoteIdentifier(table)}) t`,
    );
    snapshot.push({
      table,
      columns,
      rows: Array.isArray(rows[0]?.rows) ? rows[0].rows : [],
    });
  }
  return {
    backupType: BACKUP_TYPE,
    createdAt,
    installationId: String(identity?.id ?? ""),
    schemaVersion: Number(ledger?.version ?? 0),
    tables: snapshot,
  };
}

/** Content-addressed object files under `<fileRoot>/objects`. */
async function listObjectFiles(fileRoot: string): Promise<string[]> {
  const objects = join(fileRoot, "objects");
  let shards: string[];
  try {
    shards = await readdir(objects);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const shard of shards) {
    const shardPath = join(objects, shard);
    const info = await stat(shardPath).catch(() => null);
    if (!info?.isDirectory()) continue;
    for (const name of await readdir(shardPath)) {
      if (!DIGEST_RE.test(name)) continue;
      files.push(join(shardPath, name));
    }
  }
  return files;
}

async function copyAttachments(
  fileRoot: string,
  backupDir: string,
  notes: string[],
): Promise<string[]> {
  const target = join(backupDir, ATTACHMENT_DIR);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const copied: string[] = [];
  for (const source of await listObjectFiles(fileRoot)) {
    const digest = source.slice(source.lastIndexOf("/") + 1);
    const destination = join(target, digest);
    await copyFile(source, destination).catch(() => {
      notes.push(`missing attachment ${digest}`);
    });
    if (!DIGEST_RE.test(digest)) continue;
    copied.push(destination);
  }
  return copied;
}

async function maybeHostDump(
  databaseUrl: string,
  backupDir: string,
  include: boolean,
  notes: string[],
): Promise<string | null> {
  if (!include) {
    notes.push("host pg_dump not requested; portable JSON snapshot only");
    return null;
  }
  const path = join(backupDir, LOGICAL_DUMP_FILE);
  try {
    // The URL travels in the environment, never on the command line.
    await execFileAsync("pg_dump", ["--format=custom", `--file=${path}`], {
      env: { ...process.env, PGDATABASE: databaseUrl },
      timeout: 600_000,
    });
    return path;
  } catch {
    notes.push("host pg_dump unavailable; portable JSON snapshot only");
    return null;
  }
}

const tableCount = (snapshot: DatabaseSnapshot, table: string): number =>
  snapshot.tables.find((entry) => entry.table === table)?.rows.length ?? 0;

/** Counts come from the same snapshot the backup holds, so they always agree. */
function countsFrom(snapshot: DatabaseSnapshot): BackupCounts {
  return {
    revisions: tableCount(snapshot, "record_revisions"),
    attachments: tableCount(snapshot, "revision_assets"),
    actors: tableCount(snapshot, "actors"),
    activeMemberships: tableCount(snapshot, "memberships"),
    pendingTasks: tableCount(snapshot, "tasks"),
    sessions: tableCount(snapshot, "sessions"),
    agentGrants: tableCount(snapshot, "agent_grants"),
  };
}

/** Writes a new backup directory. It must not already exist. */
export async function createInstallationBackup(
  sql: postgres.Sql,
  opts: InstallationBackupOptions,
): Promise<InstallationBackupResult> {
  if (!opts.databaseUrl.trim()) throw new Error("databaseUrl is required");
  if (!opts.fileRoot.trim()) throw new Error("fileRoot is required");
  const backupDir = resolve(opts.outDir);
  try {
    await mkdir(backupDir, { mode: 0o700 });
  } catch {
    throw new Error("Backup directory already exists; pick a new one");
  }
  const createdAt = new Date().toISOString();
  const notes: string[] = [];

  const database = await sql.begin(
    "isolation level repeatable read read only",
    (tx) => snapshotDatabase(tx, createdAt),
  );
  const databasePath = join(backupDir, DATABASE_FILE);
  await writeFile(databasePath, JSON.stringify(database), { mode: 0o600 });

  const attachments = await copyAttachments(opts.fileRoot, backupDir, notes);

  let secretsIncluded = false;
  if (opts.envFilePath) {
    const secretsPath = join(backupDir, SECRETS_FILE);
    await copyFile(resolve(opts.envFilePath), secretsPath);
    await chmod(secretsPath, 0o600);
    secretsIncluded = true;
    notes.push("secrets.env copied with mode 0600; store it in a key vault");
  }

  const dump = await maybeHostDump(
    opts.databaseUrl,
    backupDir,
    opts.includeLogicalDump === true,
    notes,
  );

  const artifacts: BackupArtifact[] = [];
  const record = async (path: string, name: string) => {
    const { sha256, bytes } = await hashFile(path);
    artifacts.push({ path: name, sha256, bytes });
  };
  await record(databasePath, DATABASE_FILE);
  for (const file of attachments) {
    await record(
      file,
      `${ATTACHMENT_DIR}/${file.slice(file.lastIndexOf("/") + 1)}`,
    );
  }
  if (secretsIncluded)
    await record(join(backupDir, SECRETS_FILE), SECRETS_FILE);
  if (dump) await record(dump, LOGICAL_DUMP_FILE);

  const counts = countsFrom(database);
  const manifest: BackupManifest = {
    backupType: BACKUP_TYPE,
    createdAt,
    installationId: database.installationId,
    schemaVersion: database.schemaVersion,
    hostDumpIncluded: dump !== null,
    secretsIncluded,
    counts,
    artifacts: artifacts.sort((a, b) => (a.path < b.path ? -1 : 1)),
    notes,
  };
  await writeFile(
    join(backupDir, MANIFEST_FILE),
    JSON.stringify(manifest, null, 2),
    {
      mode: 0o600,
    },
  );
  return { ...manifest, backupDir };
}

/** Resolves backup defaults from the operator environment. */
export function backupOptions(
  env: Record<string, string | undefined>,
): InstallationBackupOptions {
  const databaseUrl = readDatabaseUrl(env);
  const fileRoot = env.FILE_ROOT?.trim() ?? "";
  if (!fileRoot) throw new Error("FILE_ROOT must be set to an absolute path");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    databaseUrl,
    fileRoot,
    outDir: env.BACKUP_OUT_DIR?.trim() || `backups/full-${stamp}`,
    envFilePath: env.ENV_FILE?.trim() || undefined,
    includeLogicalDump: env.INCLUDE_PG_DUMP === "1",
  };
}

export async function main(
  env: Record<string, string | undefined> = process.env,
): Promise<InstallationBackupResult> {
  const opts = backupOptions(env);
  const sql = postgres(opts.databaseUrl, { max: 1, onnotice: () => {} });
  try {
    return await createInstallationBackup(sql, opts);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : "Backup failed");
      process.exit(1);
    });
}
