import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadMigrations,
  type Migration,
  migrate,
  readDatabaseUrl,
} from "@furtherwork/db";
import {
  assertRuntimeReady,
  ensureInstallationId,
  writeWorkerHeartbeat,
} from "@furtherwork/db/runtime";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";

type SqlClient = ReturnType<typeof postgres>;
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const clients: SqlClient[] = [];
const schemas: string[] = [];
const dirs: string[] = [];
let migrations: Migration[] = [];

async function schemaClient(): Promise<SqlClient> {
  const name = `ready_test_${randomBytes(6).toString("hex")}`;
  await admin.unsafe(`create schema "${name}"`);
  schemas.push(name);
  const sql = postgres(databaseUrl, {
    max: 2,
    onnotice: () => {},
    connection: { search_path: name },
  });
  clients.push(sql);
  return sql;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ready-root-"));
  dirs.push(dir);
  return dir;
}

const installationIds = async (sql: SqlClient) =>
  [...(await sql`select id::text as id from installation`)].map((r) => r.id);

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
  await Promise.all(
    dirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => {})),
  );
});

test("repeated init yields one identity, then readiness passes once a worker beats", async () => {
  const sql = await schemaClient();
  const fileRoot = await tempDir();
  await migrate(sql, migrations);

  await expect(assertRuntimeReady(sql, fileRoot, migrations)).rejects.toThrow(
    /installation identity/,
  );

  const first = await ensureInstallationId(sql);
  expect(first).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  await expect(ensureInstallationId(sql)).resolves.toBe(first);
  const concurrent = await Promise.all([
    ensureInstallationId(sql),
    ensureInstallationId(sql),
  ]);
  expect(concurrent).toEqual([first, first]);
  expect(await installationIds(sql)).toEqual([first]);
  await expect(migrate(sql, migrations)).resolves.toEqual([]);

  await expect(assertRuntimeReady(sql, fileRoot, migrations)).rejects.toThrow(
    /heartbeat/,
  );

  await writeWorkerHeartbeat(sql, "worker-1");
  await writeWorkerHeartbeat(sql, "worker-1");
  const [row] = await sql`select count(*)::int as n from worker_heartbeats`;
  expect(row?.n).toBe(1);

  await expect(
    assertRuntimeReady(sql, fileRoot, migrations),
  ).resolves.toBeUndefined();
  expect(await readdir(fileRoot)).toEqual([]);
});

test("a stale heartbeat fails readiness until the worker beats again", async () => {
  const sql = await schemaClient();
  const fileRoot = await tempDir();
  await migrate(sql, migrations);
  await ensureInstallationId(sql);
  await writeWorkerHeartbeat(sql, randomUUID());
  await expect(
    assertRuntimeReady(sql, fileRoot, migrations),
  ).resolves.toBeUndefined();

  await sql`update worker_heartbeats
    set heartbeat_at = now() - interval '1 minute'`;
  await expect(assertRuntimeReady(sql, fileRoot, migrations)).rejects.toThrow(
    /heartbeat/,
  );

  await writeWorkerHeartbeat(sql, "worker-1");
  await expect(
    assertRuntimeReady(sql, fileRoot, migrations),
  ).resolves.toBeUndefined();
});

test("unusable storage fails readiness without leaking paths", async () => {
  const sql = await schemaClient();
  const fileRoot = await tempDir();
  await migrate(sql, migrations);
  await ensureInstallationId(sql);
  await writeWorkerHeartbeat(sql, "worker-1");

  const notAStorage = join(fileRoot, "a-file");
  await writeFile(notAStorage, "x");
  const failure = await assertRuntimeReady(sql, notAStorage, migrations).catch(
    (e: unknown) => e,
  );
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toMatch(/not writable/);
  expect((failure as Error).message).not.toContain(fileRoot);

  await expect(
    assertRuntimeReady(sql, join(fileRoot, "missing"), migrations),
  ).rejects.toThrow(/not writable/);
});
