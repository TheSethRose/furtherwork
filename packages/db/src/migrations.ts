import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type postgres from "postgres";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

type AppliedMigration = { version: number; name: string; checksum: string };

type Queryable = postgres.ISql;
const FILENAME_RE = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const CHECKSUM_RE = /^[0-9a-f]{64}$/;
const LEDGER_CHECK =
  "select 1 as present from information_schema.tables where table_schema = current_schema() and table_name = 'schema_migrations'";
const LEDGER_SELECT =
  "select version, name, checksum from schema_migrations order by version";

/** SHA-256 (hex) of a migration's exact SQL text. */
export function migrationChecksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

function parseFilename(filename: string): { version: number; name: string } {
  const match = FILENAME_RE.exec(filename);
  if (!match?.[1] || !match[2]) {
    throw new Error(
      `Invalid migration filename ${filename}: expected NNNN_name.sql`,
    );
  }
  return { version: Number(match[1]), name: match[2] };
}

/** Validates a migration set: non-empty, checksum-true, gap-free from version 1. */
function validateMigrations(migrations: readonly Migration[]): Migration[] {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw new Error("Invalid migration set: migrations must not be empty");
  }
  for (const m of migrations) {
    const parsed = parseFilename(m.filename);
    const expected = String(m.version).padStart(4, "0");
    if (
      !Number.isInteger(m.version) ||
      m.filename.slice(0, 4) !== expected ||
      parsed.version !== m.version ||
      parsed.name !== m.name
    ) {
      throw new Error(`Invalid migration ${m.filename}: version/name mismatch`);
    }
    if (m.sql.trim().length === 0) {
      throw new Error(`Invalid migration ${m.filename}: SQL is empty`);
    }
    if (
      !CHECKSUM_RE.test(m.checksum) ||
      m.checksum !== migrationChecksum(m.sql)
    ) {
      throw new Error(`Invalid migration ${m.filename}: checksum mismatch`);
    }
  }
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 0; i < ordered.length; i++) {
    const expected = i + 1;
    const actual = ordered[i]?.version;
    if (actual === expected) continue;
    if (ordered.some((m, j) => j < i && m.version === actual)) {
      throw new Error(`Invalid migration set: duplicate version ${actual}`);
    }
    throw new Error(
      `Migration set: expected version ${expected}, found ${actual}`,
    );
  }
  return ordered;
}

/** Loads `<NNNN>_<name>.sql` files lexically with SHA-256 checksums; defaults to `packages/db/migrations/`. */
export async function loadMigrations(
  dir: string | URL = resolve(import.meta.dirname, "../migrations"),
): Promise<Migration[]> {
  const path = dir instanceof URL ? fileURLToPath(dir) : dir;
  const entries = await readdir(path, { withFileTypes: true });
  const filenames = entries
    .filter((e) => e.isFile() && e.name.endsWith(".sql"))
    .map((e) => e.name)
    .sort();
  if (filenames.length === 0) {
    throw new Error(`Invalid migration set: no .sql files in ${path}`);
  }
  const migrations: Migration[] = [];
  for (const filename of filenames) {
    const { version, name } = parseFilename(filename);
    const sql = await readFile(resolve(path, filename), "utf8");
    if (sql.trim().length === 0) {
      throw new Error(`Invalid migration ${filename}: SQL is empty`);
    }
    migrations.push({
      version,
      name,
      filename,
      sql,
      checksum: migrationChecksum(sql),
    });
  }
  return validateMigrations(migrations);
}

async function readApplied(q: Queryable): Promise<AppliedMigration[] | null> {
  const [ledger] = await q.unsafe(LEDGER_CHECK);
  if (!ledger) return null;
  const rows = await q.unsafe(LEDGER_SELECT);
  return rows.map((r) => ({
    version: Number(r.version),
    name: String(r.name),
    checksum: String(r.checksum),
  }));
}

/** The applied rows must be an exact, unchanged prefix of the known migrations. */
function assertAppliedCompatible(
  applied: AppliedMigration[],
  migrations: readonly Migration[],
  exact: boolean,
): void {
  const shared = Math.min(applied.length, migrations.length);
  for (let i = 0; i < shared; i++) {
    const row = applied[i];
    const known = migrations[i];
    if (!row || !known) continue;
    if (row.version !== known.version) {
      throw new Error(
        `Incompatible schema: migration history has a gap at version ${known.version} (found ${row.version})`,
      );
    }
    if (row.name !== known.name || row.checksum !== known.checksum) {
      throw new Error(
        `Incompatible schema: applied migration ${known.filename} differs from the known migration (changed history)`,
      );
    }
  }
  if (applied.length > migrations.length) {
    throw new Error(
      `Incompatible schema: database is newer than this code (applied ${applied.length} migrations, only ${migrations.length} known)`,
    );
  }
  if (exact && applied.length < migrations.length) {
    throw new Error(
      `Incompatible schema: database is missing migrations (applied ${applied.length} of ${migrations.length}); run migrations first`,
    );
  }
}

/** Applies pending migrations in one advisory-locked transaction (all-or-nothing); SQL sent whole. Returns new versions. */
export async function migrate(
  sql: postgres.Sql,
  migrations: readonly Migration[],
): Promise<number[]> {
  const ordered = validateMigrations(migrations);
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('furtherwork.schema_migrations'))`;
    await tx.unsafe(
      "create table if not exists schema_migrations (" +
        "version integer primary key, name text not null, " +
        "checksum text not null, applied_at timestamptz not null default now())",
    );
    const applied = (await readApplied(tx)) ?? [];
    assertAppliedCompatible(applied, ordered, false);
    const fresh: number[] = [];
    for (const m of ordered.slice(applied.length)) {
      await tx.unsafe(m.sql);
      await tx`insert into schema_migrations (version, name, checksum) values (${m.version}, ${m.name}, ${m.checksum})`;
      fresh.push(m.version);
    }
    return fresh;
  });
}

/** Startup check, read-only: ledger must record exactly the known migrations, unchanged. */
export async function assertSchemaCompatible(
  sql: postgres.Sql,
  migrations: readonly Migration[],
): Promise<void> {
  const ordered = validateMigrations(migrations);
  const applied = await readApplied(sql);
  if (applied === null) {
    throw new Error(
      "Incompatible schema: schema_migrations ledger is missing; run migrations first",
    );
  }
  assertAppliedCompatible(applied, ordered, true);
}
