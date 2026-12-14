import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSchemaCompatible,
  loadMigrations,
  type Migration,
  migrate,
  readDatabaseUrl,
} from "@furtherwork/db";
import postgres from "postgres";
import { createInstallationBackup } from "./backup";

/** Below this, an upgrade may not have room to write its backup and files. */
export const MIN_FREE_BYTES = 64 * 1024 * 1024;
/** One named session lock, so two upgrades can never interleave. */
export const UPGRADE_LOCK_KEY = "furtherwork.upgrade";

export interface UpgradePreflightReport {
  currentVersion: number | null;
  targetVersion: number;
  pendingMigrations: number[];
  /** The database is behind this build; migrations are needed. */
  earlierSchema: boolean;
  /** The database has migrations this build does not know. */
  databaseNewerThanCode: boolean;
  /** Applied history is an exact, unchanged prefix of the known migrations. */
  schemaCompatible: boolean;
  storageWritable: boolean;
  freeSpaceBytes: number | null;
  issues: string[];
}

export interface UpgradeOptions {
  fileRoot: string;
  migrationsDir?: string | undefined;
  targetVersion: number;
}

export interface ExecuteUpgradeOptions extends UpgradeOptions {
  backupDir: string;
  databaseUrl: string;
  /** Copied into the pre-upgrade backup; never printed. */
  envFilePath?: string | undefined;
}

export interface UpgradeResult {
  status: "upgraded" | "up_to_date";
  fromVersion: number | null;
  toVersion: number;
  appliedMigrations: number[];
  backupDir: string;
  readinessVerified: boolean;
  preflight: UpgradePreflightReport;
}

/** Carries the recovery path so a failed upgrade never leaves a silent server. */
export class UpgradeError extends Error {
  override readonly name = "UpgradeError";
  constructor(
    message: string,
    readonly issues: readonly string[] = [],
    readonly restoreFromBackup: string | null = null,
  ) {
    super(message);
  }
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

async function readApplied(q: postgres.ISql): Promise<AppliedRow[] | null> {
  const [ledger] = await q<{ present: boolean }[]>`
    select to_regclass('schema_migrations') is not null as present`;
  if (!ledger?.present) return null;
  const rows = await q<AppliedRow[]>`
    select version, name, checksum from schema_migrations order by version`;
  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
  }));
}

async function storageWritable(fileRoot: string): Promise<boolean> {
  const probe = join(fileRoot, `.upgrade-${randomUUID()}`);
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

/** Read-only check before anything is written. Errors are issue strings. */
export async function runUpgradePreflight(
  sql: postgres.Sql,
  opts: UpgradeOptions,
  migrations?: readonly Migration[],
): Promise<UpgradePreflightReport> {
  if (!opts.fileRoot.trim()) throw new Error("fileRoot is required");
  const known = migrations ?? (await loadMigrations(opts.migrationsDir));
  const knownMax = known.length === 0 ? 0 : (known.at(-1)?.version ?? 0);
  const applied = (await readApplied(sql)) ?? [];
  const currentVersion =
    applied.length === 0
      ? null
      : (applied[applied.length - 1]?.version ?? null);
  const appliedVersions = new Set(applied.map((row) => row.version));
  const pendingMigrations = known
    .map((migration) => migration.version)
    .filter((version) => !appliedVersions.has(version));
  const databaseNewerThanCode = applied.length > known.length;
  const schemaCompatible = applied.every((row, index) => {
    const match = known[index];
    return (
      match !== undefined &&
      match.version === row.version &&
      match.name === row.name &&
      match.checksum === row.checksum
    );
  });
  const writable = await storageWritable(opts.fileRoot);
  const free = freeSpaceBytes(opts.fileRoot);
  const issues: string[] = [];
  if (!Number.isInteger(opts.targetVersion) || opts.targetVersion < 1) {
    issues.push("target version must be a positive migration number");
  }
  if (opts.targetVersion > knownMax) {
    issues.push("target version is newer than this build");
  }
  if (currentVersion !== null && opts.targetVersion < currentVersion) {
    issues.push("downgrade requires a full restore, not an upgrade");
  }
  if (databaseNewerThanCode) {
    issues.push("database is newer than this build");
  }
  if (!schemaCompatible) {
    issues.push("applied migration history does not match this build");
  }
  if (!writable) issues.push("file storage is not writable");
  if (free !== null && free < MIN_FREE_BYTES) {
    issues.push("free space is below the upgrade minimum");
  }
  return {
    currentVersion,
    targetVersion: opts.targetVersion,
    pendingMigrations,
    earlierSchema:
      currentVersion !== null &&
      knownMax > currentVersion &&
      schemaCompatible &&
      !databaseNewerThanCode,
    databaseNewerThanCode,
    schemaCompatible,
    storageWritable: writable,
    freeSpaceBytes: free,
    issues,
  };
}

async function tryLock(conn: postgres.ReservedSql): Promise<boolean> {
  const [row] = await conn<{ locked: boolean }[]>`
    select pg_try_advisory_lock(hashtext(${UPGRADE_LOCK_KEY})) as locked`;
  return row?.locked === true;
}

/**
 * Backup, migrate, and prove readiness while holding an advisory lock. A
 * failure leaves the pre-upgrade backup in place and refuses to serve.
 */
export async function executeUpgrade(
  sql: postgres.Sql,
  opts: ExecuteUpgradeOptions,
  migrations?: readonly Migration[],
): Promise<UpgradeResult> {
  if (!opts.databaseUrl.trim()) throw new Error("databaseUrl is required");
  const known = migrations ?? (await loadMigrations(opts.migrationsDir));
  const conn = await sql.reserve();
  let backupDir: string | null = null;
  let locked = false;
  try {
    locked = await tryLock(conn);
    if (!locked) {
      throw new UpgradeError("Another upgrade is already running");
    }
    const preflight = await runUpgradePreflight(sql, opts, known);
    if (preflight.issues.length > 0) {
      throw new UpgradeError("Upgrade preflight failed", preflight.issues);
    }
    if (
      preflight.pendingMigrations.length === 0 &&
      preflight.currentVersion === opts.targetVersion
    ) {
      return {
        status: "up_to_date",
        fromVersion: preflight.currentVersion,
        toVersion: opts.targetVersion,
        appliedMigrations: [],
        backupDir: opts.backupDir,
        readinessVerified: true,
        preflight,
      };
    }

    const backup = await createInstallationBackup(sql, {
      databaseUrl: opts.databaseUrl,
      fileRoot: opts.fileRoot,
      outDir: opts.backupDir,
      envFilePath: opts.envFilePath,
    });
    backupDir = backup.backupDir;

    let appliedMigrations: number[] = [];
    try {
      // migrate() takes a pooled client; the reserved connection is the same
      // database and the advisory lock below is what serializes upgrades.
      appliedMigrations = await migrate(sql, known);
      await assertSchemaCompatible(sql, known);
    } catch {
      throw new UpgradeError(
        "Migration failed; restore from the pre-upgrade backup before serving",
        [],
        backupDir,
      );
    }
    const after = await runUpgradePreflight(sql, opts, known);
    if (after.pendingMigrations.length > 0 || !after.schemaCompatible) {
      throw new UpgradeError(
        "Post-upgrade readiness check failed; restore from the pre-upgrade backup",
        after.issues,
        backupDir,
      );
    }
    const toVersion = after.currentVersion ?? preflight.targetVersion;
    return {
      status: "upgraded",
      fromVersion: preflight.currentVersion,
      toVersion,
      appliedMigrations,
      backupDir,
      readinessVerified: true,
      preflight,
    };
  } finally {
    if (locked) {
      await conn`select pg_advisory_unlock(hashtext(${UPGRADE_LOCK_KEY}))`.catch(
        () => undefined,
      );
    }
    conn.release();
  }
}

export function upgradeOptions(
  env: Record<string, string | undefined>,
): ExecuteUpgradeOptions {
  const fileRoot = env.FILE_ROOT?.trim() ?? "";
  if (!fileRoot) throw new Error("FILE_ROOT must be set to an absolute path");
  const target = Number(env.TARGET_VERSION ?? "");
  if (!Number.isInteger(target) || target < 1) {
    throw new Error("TARGET_VERSION must be a positive migration number");
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    fileRoot,
    migrationsDir: env.MIGRATIONS_DIR,
    targetVersion: target,
    backupDir: env.BACKUP_OUT_DIR?.trim() || `backups/pre-upgrade-${stamp}`,
    databaseUrl: readDatabaseUrl(env),
    envFilePath: env.ENV_FILE?.trim() || undefined,
  };
}

export async function main(
  env: Record<string, string | undefined> = process.env,
): Promise<UpgradeResult> {
  const opts = upgradeOptions(env);
  const sql = postgres(opts.databaseUrl, { max: 2, onnotice: () => {} });
  try {
    return await executeUpgrade(sql, opts);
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
      console.error(error instanceof Error ? error.message : "Upgrade failed");
      process.exit(1);
    });
}
