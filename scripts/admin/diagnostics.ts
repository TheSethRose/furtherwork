import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  measureSearchIndexLag,
  type SearchIndexLag,
} from "@furtherwork/core/search";
import {
  loadMigrations,
  type Migration,
  readDatabaseUrl,
} from "@furtherwork/db";
import postgres from "postgres";

/**
 * Operator-only diagnostics. Every field is a count, a version, or a duration;
 * no record body, payload value, token, or secret is read.
 */
export interface DiagnosticsReport {
  buildVersion: string | null;
  schemaVersion: number | null;
  pendingMigrationsCount: number;
  workerLagSeconds: number | null;
  workerActive: boolean;
  failedJobsCount: number;
  queuedJobsCount: number;
  freeSpaceBytes: number | null;
  reviewBacklogCount: number;
  searchIndexLag: SearchIndexLag | null;
  latestBackupAgeSeconds: number | null;
  storageWritable: boolean;
}

export interface DiagnosticsOptions {
  fileRoot: string;
  migrationsDir?: string | undefined;
  backupDir?: string | undefined;
  version?: string | undefined;
}

/** A worker is active when its latest heartbeat is younger than this. */
export const HEARTBEAT_FRESH_MS = 30_000;

async function appliedVersions(sql: postgres.Sql): Promise<number[]> {
  const [ledger] = await sql<{ present: boolean }[]>`
    select to_regclass('schema_migrations') is not null as present`;
  if (!ledger?.present) return [];
  const rows = await sql<{ version: number }[]>`
    select version from schema_migrations order by version`;
  return rows.map((row) => Number(row.version));
}

async function workerState(
  sql: postgres.Sql,
): Promise<{ lagSeconds: number | null; active: boolean }> {
  const [row] = await sql<{ lag: string | null }[]>`
    select extract(epoch from (now() - max(heartbeat_at)))::text as lag
    from worker_heartbeats`;
  const lag =
    row?.lag === null || row?.lag === undefined ? null : Number(row.lag);
  if (lag === null || !Number.isFinite(lag)) {
    return { lagSeconds: null, active: false };
  }
  const lagSeconds = Math.max(0, Math.round(lag * 1000) / 1000);
  return { lagSeconds, active: lag * 1000 < HEARTBEAT_FRESH_MS };
}

async function latestBackupAge(
  backupDir: string | undefined,
  nowMs: number,
): Promise<number | null> {
  if (!backupDir) return null;
  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch {
    return null;
  }
  let newest: number | null = null;
  for (const name of names) {
    try {
      const raw = await readFile(
        join(backupDir, name, "backup-manifest.json"),
        "utf8",
      );
      const parsed: unknown = JSON.parse(raw);
      const createdAt =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { createdAt?: unknown }).createdAt
          : undefined;
      const stamp =
        typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
      if (!Number.isFinite(stamp)) continue;
      if (newest === null || stamp > newest) newest = stamp;
    } catch {
      // Not a backup directory.
    }
  }
  if (newest === null) return null;
  return Math.max(0, Math.round((nowMs - newest) / 1000));
}

async function storageWritable(fileRoot: string): Promise<boolean> {
  const probe = join(fileRoot, `.diagnostics-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
    await rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function freeSpaceBytes(fileRoot: string): number | null {
  try {
    const stats = statfsSync(fileRoot);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

async function searchLag(sql: postgres.Sql): Promise<SearchIndexLag | null> {
  const [table] = await sql<{ present: boolean }[]>`
    select to_regclass('search_documents') is not null as present`;
  if (!table?.present) return null;
  try {
    return await measureSearchIndexLag(sql);
  } catch {
    return null;
  }
}

/**
 * Collects the operator report. Optional schema objects (search index,
 * migration ledger) report null instead of failing the whole diagnosis.
 */
export async function collectDiagnostics(
  sql: postgres.Sql,
  opts: DiagnosticsOptions,
  migrations?: readonly Migration[],
): Promise<DiagnosticsReport> {
  if (!opts.fileRoot.trim()) throw new Error("fileRoot is required");
  const known = migrations ?? (await loadMigrations(opts.migrationsDir));
  const applied = await appliedVersions(sql);
  const knownVersions = new Set(known.map((m) => m.version));
  const pendingMigrationsCount = [...knownVersions].filter(
    (version) => !applied.includes(version),
  ).length;
  const schemaVersion = applied.length === 0 ? null : Math.max(...applied);

  const [jobs] = await sql<{ failed: string; queued: string }[]>`
    select
      count(*) filter (where state = 'failed')::text as failed,
      count(*) filter (where state = 'pending')::text as queued
    from jobs`;
  const [reviews] = await sql<{ count: string }[]>`
    select count(*)::text as count from reviews
    where state in ('requested', 'in-progress')`;
  const worker = await workerState(sql);

  return {
    buildVersion: opts.version ?? null,
    schemaVersion,
    pendingMigrationsCount,
    workerLagSeconds: worker.lagSeconds,
    workerActive: worker.active,
    failedJobsCount: Number(jobs?.failed ?? 0),
    queuedJobsCount: Number(jobs?.queued ?? 0),
    freeSpaceBytes: freeSpaceBytes(opts.fileRoot),
    reviewBacklogCount: Number(reviews?.count ?? 0),
    searchIndexLag: await searchLag(sql),
    latestBackupAgeSeconds: await latestBackupAge(opts.backupDir, Date.now()),
    storageWritable: await storageWritable(opts.fileRoot),
  };
}

/** Reads BACKUP_DIR for backup age; absent means backup age is unavailable. */
export function diagnosticsOptions(
  env: Record<string, string | undefined>,
): DiagnosticsOptions {
  const fileRoot = env.FILE_ROOT?.trim() ?? "";
  if (!fileRoot) throw new Error("FILE_ROOT must be set to an absolute path");
  return {
    fileRoot,
    migrationsDir: env.MIGRATIONS_DIR,
    backupDir: env.BACKUP_DIR?.trim() || undefined,
    version: env.BUILD_VERSION?.trim() || undefined,
  };
}

export async function main(
  env: Record<string, string | undefined> = process.env,
): Promise<DiagnosticsReport> {
  const sql = postgres(readDatabaseUrl(env), { max: 1, onnotice: () => {} });
  try {
    return await collectDiagnostics(sql, diagnosticsOptions(env));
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
      process.exit(0);
    })
    .catch(() => {
      console.error("Diagnostics failed");
      process.exit(1);
    });
}
