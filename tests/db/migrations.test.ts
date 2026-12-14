import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, expect, test } from "vitest";
import {
  assertSchemaCompatible,
  loadMigrations,
  type Migration,
  migrate,
  migrationChecksum,
} from "../../packages/db/src/migrations";

type SqlClient = ReturnType<typeof postgres>;
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const clients: SqlClient[] = [];
const schemas: string[] = [];

const makeMigration = (
  version: number,
  name: string,
  sql: string,
): Migration => ({
  version,
  name,
  filename: `${String(version).padStart(4, "0")}_${name}.sql`,
  sql,
  checksum: migrationChecksum(sql),
});
const widgets = makeMigration(
  1,
  "widgets",
  "create table widgets (id integer primary key, label text not null);" +
    " insert into widgets values (1, 'one');",
);
const gadgets = makeMigration(
  2,
  "gadgets",
  "create table gadgets (id integer primary key);",
);

function clientFor(name: string, max = 2): SqlClient {
  const sql = postgres(databaseUrl, {
    max,
    onnotice: () => {},
    connection: { search_path: name },
  });
  clients.push(sql);
  return sql;
}

async function schemaClient(): Promise<{ name: string; sql: SqlClient }> {
  const name = `mig_test_${randomBytes(6).toString("hex")}`;
  await admin.unsafe(`create schema "${name}"`);
  schemas.push(name);
  return { name, sql: clientFor(name) };
}

const ledger = async (sql: SqlClient) => [
  ...(await sql`select version from schema_migrations order by version`),
];

const hasLedger = async (sql: SqlClient) => {
  const [row] = await sql`select 1 as present from information_schema.tables
      where table_schema = current_schema() and table_name = 'schema_migrations'`;
  return row !== undefined;
};

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => {})));
  for (const name of schemas)
    await admin
      .unsafe(`drop schema if exists "${name}" cascade`)
      .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

test("loadMigrations sorts lexically, checksums content, and rejects bad sets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mig-loader-"));
  try {
    const first = "create table a (id integer);";
    const second = "create table b (id integer);";
    await writeFile(join(dir, "0002_second.sql"), second);
    await writeFile(join(dir, "0001_first.sql"), first);
    const loaded = await loadMigrations(dir);
    expect(loaded.map((m) => m.version)).toEqual([1, 2]);
    expect(loaded[0]).toMatchObject({
      name: "first",
      filename: "0001_first.sql",
      sql: first,
      checksum: migrationChecksum(first),
    });

    const writeAll = async (files: Record<string, string>) => {
      for (const [n, body] of Object.entries(files))
        await writeFile(join(dir, n), body);
    };
    const clear = async (names: string[]) => {
      for (const n of names) await rm(join(dir, n), { force: true });
    };
    await clear(["0001_first.sql", "0002_second.sql"]);
    await writeAll({ "0001_only.sql": first, "0003_gap.sql": second });
    await expect(loadMigrations(dir)).rejects.toThrow(/expected version 2/);
    await clear(["0003_gap.sql"]);
    await writeAll({ "0001_other.sql": second });
    await expect(loadMigrations(dir)).rejects.toThrow(/duplicate version 1/);
    await clear(["0001_only.sql", "0001_other.sql"]);
    await expect(loadMigrations(dir)).rejects.toThrow(/no .sql files/);
    await writeAll({ "not-a-migration.sql": first });
    await expect(loadMigrations(dir)).rejects.toThrow(
      /Invalid migration filename/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrate is repeatable and startup check passes at the latest version", async () => {
  const { sql } = await schemaClient();
  await expect(migrate(sql, [widgets, gadgets])).resolves.toEqual([1, 2]);
  await expect(migrate(sql, [widgets, gadgets])).resolves.toEqual([]);
  expect(await ledger(sql)).toHaveLength(2);
  expect([...(await sql`select label from widgets`)]).toEqual([
    { label: "one" },
  ]);
  await expect(
    assertSchemaCompatible(sql, [widgets, gadgets]),
  ).resolves.toBeUndefined();
});

test("concurrent migrate calls serialize on the advisory lock", async () => {
  const { name } = await schemaClient();
  const a = clientFor(name, 1);
  const b = clientFor(name, 1);
  const results = await Promise.all([
    migrate(a, [widgets, gadgets]),
    migrate(b, [widgets, gadgets]),
  ]);
  expect(results.map((r) => [...r].sort()).sort()).toEqual([[], [1, 2]]);
  expect(await ledger(a)).toHaveLength(2);
  expect([...(await a`select count(*)::int as n from widgets`)]).toEqual([
    { n: 1 },
  ]);
});

test("a failed migration rolls back all DDL and the ledger together", async () => {
  const { sql } = await schemaClient();
  const broken = makeMigration(
    2,
    "gadgets",
    "create table gadgets (id integer primary key); insert into table_that_does_not_exist values (1);",
  );
  await expect(migrate(sql, [widgets, broken])).rejects.toThrow(
    /table_that_does_not_exist/,
  );
  expect(await hasLedger(sql)).toBe(false);
  const [t] = await sql`select 1 as present from information_schema.tables
      where table_schema = current_schema() and table_name = 'widgets'`;
  expect(t).toBeUndefined();
  await expect(migrate(sql, [widgets, gadgets])).resolves.toEqual([1, 2]);
  await expect(
    assertSchemaCompatible(sql, [widgets, gadgets]),
  ).resolves.toBeUndefined();
});

test("startup check is read-only and rejects missing, partial, newer, and changed schemas", async () => {
  const { sql } = await schemaClient();
  await expect(assertSchemaCompatible(sql, [widgets])).rejects.toThrow(
    /ledger is missing/,
  );
  expect(await hasLedger(sql)).toBe(false);

  await migrate(sql, [widgets]);
  await expect(assertSchemaCompatible(sql, [widgets, gadgets])).rejects.toThrow(
    /missing migrations/,
  );

  await migrate(sql, [widgets, gadgets]);
  await expect(assertSchemaCompatible(sql, [widgets])).rejects.toThrow(
    /newer than this code/,
  );

  await sql`update schema_migrations set checksum = ${"0".repeat(64)} where version = 1`;
  await expect(assertSchemaCompatible(sql, [widgets, gadgets])).rejects.toThrow(
    /changed history/,
  );
  await expect(migrate(sql, [widgets, gadgets])).rejects.toThrow(
    /changed history/,
  );
  expect(await ledger(sql)).toEqual([{ version: 1 }, { version: 2 }]);

  const fresh = await schemaClient();
  const tampered: Migration = { ...widgets, checksum: "0".repeat(64) };
  await expect(migrate(fresh.sql, [tampered])).rejects.toThrow(
    /checksum mismatch/,
  );
  await expect(assertSchemaCompatible(fresh.sql, [])).rejects.toThrow(
    /must not be empty/,
  );
  expect(await hasLedger(fresh.sql)).toBe(false);
});
