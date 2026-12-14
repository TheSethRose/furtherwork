import { randomUUID } from "node:crypto";
import { recordRevisionSchema } from "@furtherwork/contracts";
import {
  assertSchemaCompatible,
  loadMigrations,
  type Migration,
  migrate,
  readDatabaseUrl,
} from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  seedDisposableTestSchema,
  TEST_REVIEWER_ID,
  TEST_REVISION_ID,
} from "./support/seed";

type SqlClient = ReturnType<typeof postgres>;
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const clients: SqlClient[] = [];
const schemas: string[] = [];
let migrations: Migration[] = [];

function clientFor(name: string): SqlClient {
  const sql = postgres(databaseUrl, {
    max: 2,
    onnotice: () => {},
    connection: { search_path: name },
  });
  clients.push(sql);
  return sql;
}

async function emptySchema(
  prefix: string,
): Promise<{ name: string; sql: SqlClient }> {
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad schema ${name}`);
  await admin.unsafe(`create schema "${name}"`);
  schemas.push(name);
  return { name, sql: clientFor(name) };
}

const history = async (sql: SqlClient) => [
  ...(await sql`select version::int as version, name, checksum
    from schema_migrations order by version`),
];

const memberships = async (sql: SqlClient) => [
  ...(await sql`select project_id::text as project_id,
      actor_id::text as actor_id, role from memberships
    order by project_id, actor_id`),
];

async function snapshot(sql: SqlClient) {
  const [row] =
    await sql`select document from record_revisions where id = ${TEST_REVISION_ID}`;
  return {
    history: await history(sql),
    memberships: await memberships(sql),
    actors: [
      ...(await sql`select id::text as id, kind, display_name,
          owner_id::text as owner_id from actors order by id`),
    ],
    revision: recordRevisionSchema.parse(row?.document),
  };
}

beforeAll(async () => {
  migrations = await loadMigrations();
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => {})));
  for (const name of schemas)
    await admin
      .unsafe(`drop schema if exists "${name}" cascade`)
      .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

test("full migration directory migrates a blank schema twice, surviving reopen", async () => {
  expect(migrations.map((m) => m.version)).toEqual(
    migrations.map((_, i) => i + 1),
  );
  expect(migrations[0]?.filename).toBe("0001_research.sql");
  const expectedHistory = migrations.map((m) => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum,
  }));

  const { name, sql } = await emptySchema("install_a");
  await expect(assertSchemaCompatible(sql, migrations)).rejects.toThrow(
    /ledger is missing/,
  );
  await expect(migrate(sql, migrations)).resolves.toEqual(
    migrations.map((m) => m.version),
  );
  await expect(
    assertSchemaCompatible(sql, migrations),
  ).resolves.toBeUndefined();

  const seeded = await seedDisposableTestSchema(sql);
  expect(seeded.ref.revisionId).toBe(TEST_REVISION_ID);
  const beforeHistory = await history(sql);
  const beforeMemberships = await memberships(sql);
  expect(beforeHistory).toEqual(expectedHistory);
  expect(beforeMemberships.map((r) => r.role).sort()).toEqual([
    "owner",
    "owner",
    "reviewer",
  ]);

  await sql.end({ timeout: 5 });
  const reopened = clientFor(name);
  await expect(migrate(reopened, migrations)).resolves.toEqual([]);
  await expect(
    assertSchemaCompatible(reopened, migrations),
  ).resolves.toBeUndefined();
  expect(await history(reopened)).toEqual(beforeHistory);
  expect(await memberships(reopened)).toEqual(beforeMemberships);
  expect((await snapshot(reopened)).revision).toEqual(seeded);

  firstSnapshot = await snapshot(reopened);
  firstSchema = { name, sql: reopened };
});

let firstSnapshot: Awaited<ReturnType<typeof snapshot>>;
let firstSchema: { name: string; sql: SqlClient };

test("same helper seeds a second independent schema deterministically", async () => {
  const { name, sql } = await emptySchema("install_b");
  expect(name).not.toBe(firstSchema.name);
  await expect(migrate(sql, migrations)).resolves.toEqual(
    migrations.map((m) => m.version),
  );
  const seeded = await seedDisposableTestSchema(sql);
  await expect(
    assertSchemaCompatible(sql, migrations),
  ).resolves.toBeUndefined();

  const second = await snapshot(sql);
  expect(second).toEqual(firstSnapshot);
  expect(second.revision).toEqual(seeded);

  // Independence: a change in the second schema leaves the first untouched.
  await sql`update actors set suspended_at = now()
    where id = ${TEST_REVIEWER_ID}`;
  const [row] = await firstSchema.sql`select suspended_at from actors
      where id = ${TEST_REVIEWER_ID}`;
  expect(row?.suspended_at).toBeNull();
});
