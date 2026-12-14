import { randomUUID } from "node:crypto";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const schema = `delivery_${randomUUID().replaceAll("-", "")}`;
const admin = postgres(readDatabaseUrl(process.env), {
  max: 1,
  onnotice: () => {},
});
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
type Tx = postgres.TransactionSql;

const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const agent = randomUUID();
const project = randomUUID();
const SHA = "a".repeat(64);
let applied: number[] = [];

const FOREIGN_KEY = { code: "23503" };
const UNIQUE = { code: "23505" };
const CHECK = { code: "23514" };
const FROZEN = { code: "23001" };

/** Runs work inside one ledgered operation, as a command will. */
function write<T>(work: (tx: Tx, op: string) => Promise<T>, op = randomUUID()) {
  return sql.begin(async (tx) => {
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${op}, ${SHA})`;
    const result = await work(tx, op);
    await tx`update operations set completed_at = now(), response_status = 201
      where actor_id = ${alice} and id = ${op}`;
    return result;
  });
}

const addChange = (tx: Tx, op: string) =>
  tx<{ seq: string }[]>`
    insert into project_changes
      (project_id, type, write_actor_id, write_operation_id)
    values (${project}, 'record.created', ${alice}, ${op})
    returning seq`;

const change = () =>
  write(async (tx, op) => {
    const [row] = await addChange(tx, op);
    return { seq: Number(row?.seq), op };
  });

const pendingCount = async () =>
  (
    await sql<{ n: number }[]>`
      select count(*)::int as n from pending_notifications
      where project_id = ${project}`
  )[0]?.n;

beforeAll(async () => {
  await admin.unsafe(`create schema "${schema}"`);
  // Only the required prefix, whatever later migrations exist on disk.
  const prefix = (await loadMigrations()).filter((m) => m.version <= 2);
  expect(prefix.map((m) => m.filename)).toEqual([
    "0001_research.sql",
    "0002_delivery.sql",
  ]);
  applied = await migrate(sql, prefix);
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${agent}, 'agent', 'Alice agent', ${alice})`;
  await write(async (tx, op) => {
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${project}, ${LOCAL}, 'Project', 'public', ${alice}, ${op})`;
  });
});

afterAll(async () => {
  await sql.end({ timeout: 5 }).catch(() => {});
  await admin
    .unsafe(`drop schema if exists "${schema}" cascade`)
    .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

test("applies 0001-0002 once and builds the delivery indexes", async () => {
  expect(applied).toEqual([1, 2]);
  const name = (
    await sql<{ name: string }[]>`
      select indexname as name from pg_indexes
      where schemaname = current_schema()`
  ).map((row) => row.name);
  for (const index of [
    "pending_notifications_due",
    "pending_notifications_lease_expiry",
    "jobs_due",
    "jobs_kind_due",
    "jobs_lease_expiry",
  ])
    expect(name).toContain(index);
  const prefix = (await loadMigrations()).filter((m) => m.version <= 2);
  await expect(migrate(sql, prefix)).resolves.toEqual([]);
});

describe("pending_notifications outbox", () => {
  test("rolls back the change and its pending row together", async () => {
    let seq = 0;
    await expect(
      sql.begin(async (tx) => {
        const op = randomUUID();
        await tx`insert into operations (actor_id, id, request_sha256)
          values (${alice}, ${op}, ${SHA})`;
        const [row] = await addChange(tx, op);
        seq = Number(row?.seq);
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(seq).toBeGreaterThan(0);
    expect(await pendingCount()).toBe(0);
    expect(
      await sql`select from project_changes
        where project_id = ${project} and seq = ${seq}`,
    ).toHaveLength(0);
  });

  test("creates one pointer-only pending row per change in the same transaction", async () => {
    const seen = await write(async (tx, op) => {
      const [row] = await addChange(tx, op);
      const seq = Number(row?.seq);
      const rows =
        await tx`select state, attempt_count, claim_token, claim_expires_at
          from pending_notifications
          where project_id = ${project} and change_seq = ${seq}`;
      return { seq, row: rows[0] };
    });
    expect(seen.row).toMatchObject({
      state: "pending",
      attempt_count: 0,
      claim_token: null,
      claim_expires_at: null,
    });
    expect(await pendingCount()).toBe(1);
    const columns = await sql<{ name: string }[]>`
      select column_name as name from information_schema.columns
      where table_schema = current_schema()
        and table_name in ('pending_notifications', 'audit_events')
        and column_name in ('payload', 'body', 'document', 'data', 'detail')`;
    expect(columns).toHaveLength(0);
  });

  test("rejects duplicates, unknown changes, and invalid lease shapes", async () => {
    const [changeRow] = await sql<{ seq: string }[]>`
        select seq from project_changes where project_id = ${project}`;
    const seq = Number(changeRow?.seq);
    await expect(
      sql`insert into pending_notifications (project_id, change_seq)
        values (${project}, ${seq})`,
    ).rejects.toMatchObject(UNIQUE);
    await expect(
      sql`insert into pending_notifications (project_id, change_seq)
        values (${project}, ${9999})`,
    ).rejects.toMatchObject(FOREIGN_KEY);
    const token = randomUUID();
    for (const statement of [
      "update pending_notifications set state = 'bogus'",
      "update pending_notifications set state = 'processing'",
      `update pending_notifications set claim_token = '${token}'`,
      "update pending_notifications set claim_expires_at = now()",
      "update pending_notifications set attempt_count = -1",
    ])
      await expect(sql.unsafe(statement), statement).rejects.toMatchObject(
        CHECK,
      );
    expect(
      await sql`select state, attempt_count, claim_token
        from pending_notifications where change_seq = ${seq}`,
    ).toEqual([{ state: "pending", attempt_count: 0, claim_token: null }]);
  });

  test("claims, defers, and completes a pending row", async () => {
    const token = randomUUID();
    await sql`update pending_notifications
      set state = 'processing', claim_token = ${token},
        claim_expires_at = now() + interval '1 minute', attempt_count = 1`;
    await sql`update pending_notifications
      set state = 'pending', claim_token = null, claim_expires_at = null,
        next_attempt_at = now() + interval '1 minute'`;
    const retry = randomUUID();
    await sql`update pending_notifications
      set state = 'processing', claim_token = ${retry},
        claim_expires_at = now() + interval '1 minute', attempt_count = 2`;
    await sql`update pending_notifications
      set state = 'done', claim_token = null, claim_expires_at = null`;
    expect(
      await sql`select state, attempt_count, claim_token
        from pending_notifications`,
    ).toEqual([{ state: "done", attempt_count: 2, claim_token: null }]);
  });
});

describe("notifications and audit_events", () => {
  test("dedupes recipient notifications per actor and change", async () => {
    const { seq } = await change();
    const insert = (recipient: string, atSeq = seq) =>
      sql`insert into notifications (recipient_actor_id, project_id, change_seq)
        values (${recipient}, ${project}, ${atSeq})`;
    await insert(bob);
    await expect(insert(bob)).rejects.toMatchObject(UNIQUE);
    await insert(alice);
    await expect(insert(agent)).rejects.toMatchObject(FOREIGN_KEY);
    await expect(insert(bob, 9999)).rejects.toMatchObject(FOREIGN_KEY);
    await sql`update notifications set read_at = now()
      where recipient_actor_id = ${bob} and change_seq = ${seq}`;
    expect(
      await sql`select count(*)::int as n from notifications
        where change_seq = ${seq}`,
    ).toEqual([{ n: 2 }]);
  });

  test("pins audit events to an operation and freezes them", async () => {
    const { op } = await change();
    const id = randomUUID();
    await sql`insert into audit_events (id, actor_id, operation_id, project_id, action)
      values (${id}, ${alice}, ${op}, ${project}, 'record.created')`;
    await expect(
      sql`insert into audit_events (id, actor_id, operation_id, action)
        values (${randomUUID()}, ${bob}, ${op}, 'record.created')`,
    ).rejects.toMatchObject(FOREIGN_KEY);
    await expect(
      sql`insert into audit_events (id, actor_id, operation_id, action)
        values (${randomUUID()}, ${alice}, ${op}, 'nodots')`,
    ).rejects.toMatchObject(CHECK);
    for (const statement of [
      "update audit_events set action = 'record.edited'",
      "delete from audit_events",
      "truncate audit_events",
    ])
      await expect(sql.unsafe(statement), statement).rejects.toMatchObject(
        FROZEN,
      );
    expect(await sql`select id from audit_events`).toEqual([{ id }]);
  });
});

describe("jobs", () => {
  test("dedupes per kind and leaves null keys alone", async () => {
    const job = (kind: string, key: string | null) =>
      sql`insert into jobs (id, kind, dedupe_key)
        values (${randomUUID()}, ${kind}, ${key})`;
    await job("notification.fanout", "change-1");
    await expect(job("notification.fanout", "change-1")).rejects.toMatchObject(
      UNIQUE,
    );
    await job("search.rebuild", "change-1");
    await job("cleanup", null);
    await job("cleanup", null);
    expect(
      await sql`select count(*)::int as n from jobs where kind = 'cleanup'`,
    ).toEqual([{ n: 2 }]);
  });

  test("rejects invalid kinds and lease shapes, then runs a lifecycle", async () => {
    const bad = (columns: string, values: string) =>
      sql.unsafe(
        `insert into jobs (id, ${columns}) values ('${randomUUID()}', ${values})`,
      );
    const cases: Array<[string, string]> = [
      ["kind, state", "'Bad Kind!', 'pending'"],
      ["kind, state", "'cleanup', 'bogus'"],
      ["kind, state", "'cleanup', 'processing'"],
      ["kind, claim_token", `'cleanup', '${randomUUID()}'`],
      ["kind, claim_expires_at", "'cleanup', now()"],
      ["kind, attempt_count", "'cleanup', -1"],
      ["kind, completed_at", "'cleanup', now()"],
    ];
    for (const [columns, values] of cases)
      await expect(bad(columns, values), values).rejects.toMatchObject(CHECK);
    await expect(
      sql.unsafe(
        "insert into jobs (id, kind, payload) values ($1, 'cleanup', '[]'::jsonb)",
        [randomUUID()],
      ),
    ).rejects.toMatchObject(CHECK);
    const id = randomUUID();
    const token = randomUUID();
    await sql`insert into jobs (id, kind, available_at)
      values (${id}, 'cleanup', now() + interval '1 minute')`;
    await sql`update jobs set state = 'processing', claim_token = ${token},
        claim_expires_at = now() + interval '1 minute', attempt_count = 1
      where id = ${id}`;
    await sql`update jobs set state = 'done', claim_token = null,
        claim_expires_at = null, completed_at = now()
      where id = ${id}`;
    expect(
      await sql`select state, claim_token, completed_at is not null as done
        from jobs where id = ${id}`,
    ).toEqual([{ state: "done", claim_token: null, done: true }]);
  });
});
