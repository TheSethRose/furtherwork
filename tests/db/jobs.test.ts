import { randomUUID } from "node:crypto";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  claimJob,
  completeJobWithEffect,
  enqueueJob,
  failJob,
  inspectFailedJob,
  retryFailedJob,
} from "../../packages/db/src/jobs";

const schema = `jobs_${randomUUID().replaceAll("-", "")}`;
const url = readDatabaseUrl(process.env);
type SqlClient = ReturnType<typeof postgres>;
const client = (max: number) =>
  postgres(url, {
    max,
    onnotice: () => {},
    connection: { search_path: schema },
  });
const admin = postgres(url, { max: 1, onnotice: () => {} });
const sql = client(4);
const connA = client(1);
const connB = client(1);
const stale = { name: "JobError", code: "stale_claim" };

beforeAll(async () => {
  await admin.unsafe(`create schema "${schema}"`);
  const prefix = (await loadMigrations()).filter((m) => m.version <= 2);
  expect(prefix.map((m) => m.filename)).toEqual([
    "0001_research.sql",
    "0002_delivery.sql",
  ]);
  await migrate(sql, prefix);
  await sql`create table job_effects (job_id uuid primary key)`;
});
afterAll(async () => {
  for (const c of [connA, connB, sql])
    await c.end({ timeout: 5 }).catch(() => {});
  await admin
    .unsafe(`drop schema if exists "${schema}" cascade`)
    .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

const rawJob = async (id: string) =>
  (
    await sql`
  select state, attempt_count, claim_token, completed_at from jobs where id = ${id}`
  )[0];
const effectCount = async (id: string) =>
  (
    await sql`select count(*)::int as n from job_effects where job_id = ${id}`
  )[0]?.n;
/** Moves schedule/lease on the database clock; never sleeps. */
const fastForward = (id: string) =>
  sql`update jobs set available_at = now() - interval '1 second' where id = ${id}`;
const expireClaim = (id: string) =>
  sql`update jobs set claim_expires_at = now() - interval '1 second' where id = ${id}`;
const enqueue = (
  kind: string,
  key: string,
  payload?: Record<string, unknown>,
) => enqueueJob(sql, { kind, dedupeKey: key, ...(payload ? { payload } : {}) });
async function mustClaim(
  c: SqlClient,
  options: Parameters<typeof claimJob>[1],
) {
  const claimed = await claimJob(c, options);
  if (!claimed) throw new Error("expected a claim");
  return claimed;
}
const effectFor =
  (id: string, counter: { calls: number }) =>
  async (tx: postgres.TransactionSql) => {
    counter.calls++;
    await tx`insert into job_effects (job_id) values (${id})`;
  };

test("enqueue dedupes by kind and key; null keys never dedupe", async () => {
  const first = await enqueue("test.alpha", "dup-1", { ref: "one" });
  const replay = await enqueue("test.alpha", "dup-1", { ref: "two" });
  expect(first.created).toBe(true);
  expect(replay).toMatchObject({
    created: false,
    job: { id: first.job.id, payload: { ref: "one" } },
  });
  expect((await enqueue("test.other", "dup-1")).job.id).not.toBe(first.job.id);
  const a = await enqueueJob(sql, { kind: "test.alpha" });
  const b = await enqueueJob(sql, { kind: "test.alpha" });
  expect(a.job.id).not.toBe(b.job.id);
  await expect(enqueueJob(sql, { kind: "Bad Kind" })).rejects.toMatchObject({
    code: "invalid_input",
  });
});

test("claims only supported kinds, one job, with an expiring token", async () => {
  await enqueue("test.beta", "claim-1");
  await expect(
    claimJob(sql, { kinds: ["test.unsupported"] }),
  ).resolves.toBeNull();
  await expect(claimJob(sql, { kinds: [] })).rejects.toMatchObject({
    code: "invalid_input",
  });
  const claimed = await mustClaim(sql, {
    kinds: ["test.beta"],
    leaseSeconds: 60,
  });
  expect(claimed.attemptCount).toBe(1);
  expect(claimed.claimExpiresAt.getTime() - Date.now()).toBeGreaterThan(50_000);
  await expect(claimJob(sql, { kinds: ["test.beta"] })).resolves.toBeNull();
});

test("two connections race: exactly one claim wins", async () => {
  const { job } = await enqueue("test.gamma", "race-1");
  const results = await Promise.all([
    claimJob(connA, { kinds: ["test.gamma"] }),
    claimJob(connB, { kinds: ["test.gamma"] }),
  ]);
  const winners = results.filter((r) => r !== null);
  expect(winners).toHaveLength(1);
  expect(await rawJob(job.id)).toMatchObject({
    state: "processing",
    attempt_count: 1,
    claim_token: winners[0]?.claimToken,
  });
});

test("complete runs the effect once; a throwing effect rolls back keeping the claim", async () => {
  const { job } = await enqueue("test.delta", "complete-1");
  const claimed = await mustClaim(sql, { kinds: ["test.delta"] });
  const counter = { calls: 0 };
  const effect = effectFor(job.id, counter);
  await expect(
    completeJobWithEffect(sql, claimed, async (tx) => {
      await tx`insert into job_effects (job_id) values (${job.id})`;
      throw new Error("effect failed");
    }),
  ).rejects.toThrow("effect failed");
  expect(await effectCount(job.id)).toBe(0);
  expect(await rawJob(job.id)).toMatchObject({
    state: "processing",
    claim_token: claimed.claimToken,
  });
  const done = await completeJobWithEffect(sql, claimed, effect);
  expect(done).toMatchObject({ state: "done" });
  expect(done.completedAt).toBeInstanceOf(Date);
  await expect(
    completeJobWithEffect(sql, claimed, effect),
  ).rejects.toMatchObject(stale);
  expect(counter.calls).toBe(1);
  expect(await effectCount(job.id)).toBe(1);
  expect(await rawJob(job.id)).toMatchObject({
    state: "done",
    claim_token: null,
  });
});

test("lease expiring during effect rejects stale_claim and rolls back", async () => {
  const { job } = await enqueue("test.iota", "expire-during-effect-1");
  const claimed = await mustClaim(sql, { kinds: ["test.iota"] });
  await expect(
    completeJobWithEffect(sql, claimed, async (tx) => {
      await tx`insert into job_effects (job_id) values (${job.id})`;
      await tx`update jobs set claim_expires_at = clock_timestamp() where id = ${job.id}`;
    }),
  ).rejects.toMatchObject(stale);
  expect(await effectCount(job.id)).toBe(0);
  expect(await rawJob(job.id)).toMatchObject({
    state: "processing",
    claim_token: claimed.claimToken,
  });
});

test("expired claim is reused once; old owner cannot mutate or run its effect", async () => {
  const { job } = await enqueue("test.zeta", "crash-1");
  const first = await mustClaim(sql, { kinds: ["test.zeta"] });
  await expireClaim(job.id);
  const counter = { calls: 0 };
  const effect = effectFor(job.id, counter);
  await expect(completeJobWithEffect(sql, first, effect)).rejects.toMatchObject(
    stale,
  );
  const second = await mustClaim(sql, { kinds: ["test.zeta"] });
  expect(second).toMatchObject({ id: job.id, attemptCount: 2 });
  expect(second.claimToken).not.toBe(first.claimToken);
  await expect(completeJobWithEffect(sql, first, effect)).rejects.toMatchObject(
    stale,
  );
  await expect(failJob(sql, first)).rejects.toMatchObject(stale);
  expect(counter.calls).toBe(0);
  expect(await rawJob(job.id)).toMatchObject({
    state: "processing",
    claim_token: second.claimToken,
  });
  await completeJobWithEffect(sql, second, effect);
  expect(counter.calls).toBe(1);
  expect(await effectCount(job.id)).toBe(1);
});

test("repeated abandonment is bounded: exhausted crashes become failed", async () => {
  const { job } = await enqueue("test.theta", "crash-bound");
  const opts = { kinds: ["test.theta"], maxAttempts: 2 };
  await mustClaim(sql, opts);
  await expireClaim(job.id);
  const two = await mustClaim(sql, opts);
  expect(two.attemptCount).toBe(2);
  await expireClaim(job.id);
  await expect(claimJob(sql, opts)).resolves.toBeNull();
  expect(await rawJob(job.id)).toMatchObject({
    state: "failed",
    attempt_count: 2,
    claim_token: null,
  });
  expect(await inspectFailedJob(sql, job.id)).toMatchObject({
    id: job.id,
    state: "failed",
    attemptCount: 2,
  });
});

test("bounded retries with backoff, safe inspection, and manual retry", async () => {
  const { job } = await enqueue("test.eta", "retry-1", {
    ref: "r",
    secret: "do-not-leak",
  });
  expect(await inspectFailedJob(sql, job.id)).toBeNull();
  const failOpts = {
    maxAttempts: 3,
    backoffBaseSeconds: 10,
    backoffMaxSeconds: 100,
  };
  for (const [attempt, delayMs] of [
    [1, 10_000],
    [2, 20_000],
  ] as const) {
    const claimed = await mustClaim(sql, { kinds: ["test.eta"] });
    expect(claimed.attemptCount).toBe(attempt);
    const before = Date.now();
    const failed = await failJob(sql, claimed, failOpts);
    expect(failed.state).toBe("pending");
    const waitMs = failed.availableAt.getTime() - before;
    expect(waitMs).toBeGreaterThanOrEqual(delayMs - 1_000);
    expect(waitMs).toBeLessThan(delayMs + 5_000);
    await expect(claimJob(sql, { kinds: ["test.eta"] })).resolves.toBeNull();
    await fastForward(job.id);
  }
  const third = await mustClaim(sql, { kinds: ["test.eta"] });
  expect((await failJob(sql, third, failOpts)).state).toBe("failed");
  await expect(claimJob(sql, { kinds: ["test.eta"] })).resolves.toBeNull();
  const info = await inspectFailedJob(sql, job.id);
  expect(info).toMatchObject({
    id: job.id,
    kind: "test.eta",
    state: "failed",
    attemptCount: 3,
    completedAt: null,
  });
  expect(info).not.toHaveProperty("payload");
  expect(info).not.toHaveProperty("claimToken");
  expect(JSON.stringify(info)).not.toContain("do-not-leak");
  await expect(retryFailedJob(sql, randomUUID())).rejects.toMatchObject({
    code: "not_found",
  });
  expect(await retryFailedJob(sql, job.id)).toMatchObject({
    state: "pending",
    attemptCount: 0,
  });
  await expect(retryFailedJob(sql, job.id)).rejects.toMatchObject({
    code: "invalid_state",
  });
  const again = await mustClaim(sql, { kinds: ["test.eta"] });
  expect(again.attemptCount).toBe(1);
  await completeJobWithEffect(sql, again, effectFor(job.id, { calls: 0 }));
  expect(await rawJob(job.id)).toMatchObject({ state: "done" });
});
