import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type postgres from "postgres";
import { assertSchemaCompatible, type Migration } from "./migrations";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEARTBEAT_FRESH_MS = 30_000;

function notReady(reason: string): Error {
  return new Error(`Runtime not ready: ${reason}`);
}

function toEpochMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value);
  if (typeof value === "number") return value;
  return Number.NaN;
}

/** Creates the single installation identity if absent; returns it. Safe to repeat, including concurrently. */
export async function ensureInstallationId(sql: postgres.Sql): Promise<string> {
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('furtherwork.installation'))`;
    await tx`insert into installation (id, singleton)
      values (gen_random_uuid(), true) on conflict (singleton) do nothing`;
    const rows = await tx`select id::text as id from installation`;
    const id = rows.length === 1 ? String(rows[0]?.id ?? "") : "";
    if (!UUID_RE.test(id)) {
      throw notReady("installation identity is missing");
    }
    return id;
  });
}

/** Records a worker heartbeat stamped by the database clock. */
export async function writeWorkerHeartbeat(
  sql: postgres.Sql,
  workerId: string,
): Promise<void> {
  const id = workerId.trim();
  if (!id || id.length > 128) {
    throw new Error("workerId must be 1 to 128 non-blank characters");
  }
  await sql`insert into worker_heartbeats (worker_id, heartbeat_at)
    values (${id}, now())
    on conflict (worker_id) do update set heartbeat_at = excluded.heartbeat_at`;
}

/** Startup gate: exact schema, one installation identity, a fresh worker heartbeat, writable file storage. */
export async function assertRuntimeReady(
  sql: postgres.Sql,
  fileRoot: string,
  migrations: readonly Migration[],
): Promise<void> {
  await assertSchemaCompatible(sql, migrations);

  const installations = await sql`select id::text as id from installation`;
  const id =
    installations.length === 1 ? String(installations[0]?.id ?? "") : "";
  if (!UUID_RE.test(id)) {
    throw notReady("installation identity is missing");
  }

  const [heartbeat] =
    await sql`select max(heartbeat_at) as latest, now() as db_now
      from worker_heartbeats`;
  const latestMs = toEpochMs(heartbeat?.latest);
  const dbNowMs = toEpochMs(heartbeat?.db_now);
  if (
    !Number.isFinite(latestMs) ||
    !Number.isFinite(dbNowMs) ||
    latestMs > dbNowMs ||
    dbNowMs - latestMs >= HEARTBEAT_FRESH_MS
  ) {
    throw notReady("no fresh worker heartbeat");
  }

  if (!fileRoot.trim()) {
    throw notReady("file storage is not writable");
  }
  const probe = join(fileRoot, `.ready-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
    await rm(probe, { force: true });
  } catch {
    throw notReady("file storage is not writable");
  }
}
