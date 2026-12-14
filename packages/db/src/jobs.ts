import { randomUUID } from "node:crypto";
import postgres from "postgres";

export type JobState = "pending" | "processing" | "done" | "failed";

const messages = {
  invalid_input: "Job input is invalid",
  stale_claim: "Job claim is stale, expired, or no longer owned",
  not_found: "Job does not exist",
  invalid_state: "Job is not in a state that allows this change",
  conflict: "Job conflicts with an existing job",
};
export type JobErrorCode = keyof typeof messages;

/** Never carries payload, tokens, SQL, or parameters. */
export class JobError extends Error {
  override readonly name = "JobError";
  constructor(readonly code: JobErrorCode) {
    super(messages[code]);
  }
}

export interface EnqueuedJob {
  id: string;
  kind: string;
  dedupeKey: string | null;
  payload: Record<string, unknown>;
  state: JobState;
  attemptCount: number;
  availableAt: Date;
  createdAt: Date;
  completedAt: Date | null;
}
export interface ClaimedJob extends EnqueuedJob {
  state: "processing";
  claimToken: string;
  claimExpiresAt: Date;
}
/** Safe inspection shape: no payload, dedupe key, or claim token. */
export interface JobInspection {
  id: string;
  kind: string;
  state: JobState;
  attemptCount: number;
  availableAt: Date;
  createdAt: Date;
  completedAt: Date | null;
}
export interface EnqueueJobInput {
  id?: string;
  kind: string;
  dedupeKey?: string | null;
  /** Object of pointers only; callers must not put secrets in it. */
  payload?: Record<string, unknown>;
  availableInSeconds?: number;
}
export interface ClaimJobOptions {
  /** Explicitly supported kinds; other kinds are never claimed. */
  kinds: readonly string[];
  leaseSeconds?: number;
  /** Claims allowed before a crashed job is failed. Default 3. */
  maxAttempts?: number;
}
export interface FailJobOptions {
  maxAttempts?: number;
  backoffBaseSeconds?: number;
  backoffMaxSeconds?: number;
}
export type JobClaimRef = Pick<ClaimedJob, "id" | "claimToken">;
/** Runs inside the completion transaction; throwing rolls back its writes. */
export type JobEffect = (
  tx: postgres.TransactionSql,
  job: ClaimedJob,
) => Promise<void>;

const KIND_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLS =
  "id, kind, dedupe_key, payload, state, attempt_count, claim_token," +
  " claim_expires_at, available_at, completed_at, created_at";

interface JobRow {
  id: string;
  kind: string;
  dedupe_key: string | null;
  payload: Record<string, unknown>;
  state: JobState;
  attempt_count: number;
  claim_token: string | null;
  claim_expires_at: Date | null;
  available_at: Date;
  completed_at: Date | null;
  created_at: Date;
}

function assertKind(kind: string): void {
  if (!KIND_RE.test(kind)) throw new JobError("invalid_input");
}
function assertUuid(value: string): string {
  if (!UUID_RE.test(value)) throw new JobError("invalid_input");
  return value.toLowerCase();
}
function assertCount(value: number): number {
  if (!Number.isInteger(value) || value < 1)
    throw new JobError("invalid_input");
  return value;
}
function assertSecs(value: number, allowZero = false): number {
  if (!Number.isFinite(value) || value < (allowZero ? 0 : 1)) {
    throw new JobError("invalid_input");
  }
  return value;
}
/** PostgreSQL text and jsonb reject NUL and lone surrogates. */
function hasBadText(value: unknown): boolean {
  if (typeof value === "string")
    return !value.isWellFormed() || value.includes("\0");
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([k, v]) => hasBadText(k) || hasBadText(v));
}
function assertPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const proto = Object.getPrototypeOf(payload) as unknown;
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    (proto !== Object.prototype && proto !== null) ||
    hasBadText(payload)
  ) {
    throw new JobError("invalid_input");
  }
  try {
    if (JSON.stringify(payload) === undefined)
      throw new JobError("invalid_input");
  } catch (e) {
    if (e instanceof JobError) throw e;
    throw new JobError("invalid_input");
  }
  return payload;
}
const toJob = (r: JobRow): EnqueuedJob => ({
  id: r.id,
  kind: r.kind,
  dedupeKey: r.dedupe_key,
  payload: r.payload,
  state: r.state,
  attemptCount: r.attempt_count,
  availableAt: r.available_at,
  createdAt: r.created_at,
  completedAt: r.completed_at,
});
const toInspection = (r: JobRow): JobInspection => ({
  id: r.id,
  kind: r.kind,
  state: r.state,
  attemptCount: r.attempt_count,
  availableAt: r.available_at,
  createdAt: r.created_at,
  completedAt: r.completed_at,
});
function toClaimed(r: JobRow): ClaimedJob {
  if (
    r.state !== "processing" ||
    r.claim_token === null ||
    r.claim_expires_at === null
  ) {
    throw new JobError("invalid_state");
  }
  return {
    ...toJob(r),
    state: "processing",
    claimToken: r.claim_token,
    claimExpiresAt: r.claim_expires_at,
  };
}
const claimRef = (c: JobClaimRef) => ({
  id: assertUuid(c.id),
  token: assertUuid(c.claimToken),
});

async function loadOwned(
  tx: postgres.TransactionSql,
  ref: { id: string; token: string },
): Promise<JobRow> {
  const [row] = await tx<(JobRow & { live: boolean })[]>`
    select ${tx.unsafe(COLS)},
      claim_expires_at is not null and claim_expires_at > clock_timestamp() as live
    from jobs where id = ${ref.id} for update`;
  if (
    row?.state !== "processing" ||
    row.claim_token?.toLowerCase() !== ref.token ||
    !row.live
  ) {
    throw new JobError("stale_claim");
  }
  return row;
}

/** Enqueues deduped by (kind, dedupeKey); a replay returns the existing job. */
export async function enqueueJob(
  sql: postgres.Sql,
  input: EnqueueJobInput,
): Promise<{ job: EnqueuedJob; created: boolean }> {
  assertKind(input.kind);
  const id = input.id === undefined ? randomUUID() : assertUuid(input.id);
  const dedupeKey = input.dedupeKey ?? null;
  if (dedupeKey !== null && (!/\S/.test(dedupeKey) || hasBadText(dedupeKey))) {
    throw new JobError("invalid_input");
  }
  const payload = assertPayload(input.payload ?? {});
  const delay = assertSecs(input.availableInSeconds ?? 0, true);
  let inserted: JobRow[];
  try {
    inserted = await sql<JobRow[]>`
      insert into jobs (id, kind, dedupe_key, payload, available_at)
      values (${id}, ${input.kind}, ${dedupeKey},
        ${sql.json(payload as postgres.JSONValue)},
        now() + make_interval(secs => ${delay}))
      on conflict (kind, dedupe_key) do nothing
      returning ${sql.unsafe(COLS)}`;
  } catch (e) {
    if (e instanceof postgres.PostgresError && e.code === "23505")
      throw new JobError("conflict");
    throw e;
  }
  const [row] = inserted;
  if (row) return { job: toJob(row), created: true };
  if (dedupeKey === null) throw new JobError("conflict");
  const [existing] = await sql<JobRow[]>`
    select ${sql.unsafe(COLS)} from jobs
    where kind = ${input.kind} and dedupe_key = ${dedupeKey}`;
  if (!existing) throw new JobError("conflict");
  return { job: toJob(existing), created: false };
}

/**
 * Claims one eligible job for the given kinds: pending and due, or processing
 * with an expired lease (database clock), locked `skip locked` so concurrent
 * claimers cannot take the same job. An expired job at its attempt bound is
 * failed instead of claimed again. Returns null when nothing is eligible.
 */
export async function claimJob(
  sql: postgres.Sql,
  options: ClaimJobOptions,
): Promise<ClaimedJob | null> {
  if (options.kinds.length === 0) throw new JobError("invalid_input");
  for (const kind of options.kinds) assertKind(kind);
  const lease = assertSecs(options.leaseSeconds ?? 60);
  const maxAttempts = assertCount(options.maxAttempts ?? 3);
  const kinds = [...options.kinds];
  return sql.begin(async (tx) => {
    for (;;) {
      const [row] = await tx<JobRow[]>`
        select ${tx.unsafe(COLS)} from jobs
        where kind = any(${kinds})
          and ((state = 'pending' and available_at <= now())
            or (state = 'processing' and claim_expires_at <= now()))
        order by available_at asc, created_at asc
        limit 1 for update skip locked`;
      if (!row) return null;
      if (row.attempt_count >= maxAttempts) {
        await tx`update jobs set state = 'failed', claim_token = null,
          claim_expires_at = null
          where id = ${row.id} and state in ('pending', 'processing')`;
        continue;
      }
      const token = randomUUID();
      const [updated] = await tx<JobRow[]>`
        update jobs set state = 'processing', attempt_count = attempt_count + 1,
          claim_token = ${token},
          claim_expires_at = now() + make_interval(secs => ${lease})
        where id = ${row.id} returning ${tx.unsafe(COLS)}`;
      if (updated) return toClaimed(updated);
    }
  });
}

/**
 * Completes a job and runs the required effect in one transaction. A stale
 * or expired owner is rejected before the effect runs; if the effect throws,
 * everything rolls back and the job keeps its claim.
 */
export async function completeJobWithEffect(
  sql: postgres.Sql,
  claim: JobClaimRef,
  effect: JobEffect,
): Promise<JobInspection> {
  if (typeof effect !== "function") throw new JobError("invalid_input");
  const ref = claimRef(claim);
  return sql.begin(async (tx) => {
    const owned = await loadOwned(tx, ref);
    await effect(tx, toClaimed(owned));
    const [updated] = await tx<JobRow[]>`
      update jobs set state = 'done', claim_token = null,
        claim_expires_at = null, completed_at = clock_timestamp()
      where id = ${ref.id} and state = 'processing'
        and claim_token = ${ref.token} and claim_expires_at > clock_timestamp()
      returning ${tx.unsafe(COLS)}`;
    if (!updated) throw new JobError("stale_claim");
    return toInspection(updated);
  });
}

/**
 * Fails a job under its live token: below the attempt bound it returns to
 * pending with exponential backoff (database clock), otherwise it is failed.
 */
export async function failJob(
  sql: postgres.Sql,
  claim: JobClaimRef,
  options: FailJobOptions = {},
): Promise<JobInspection> {
  const ref = claimRef(claim);
  const maxAttempts = assertCount(options.maxAttempts ?? 3);
  const base = assertSecs(options.backoffBaseSeconds ?? 30, true);
  const cap = assertSecs(options.backoffMaxSeconds ?? 3600, true);
  return sql.begin(async (tx) => {
    const owned = await loadOwned(tx, ref);
    const backoff = Math.min(
      cap,
      base * 2 ** Math.max(0, owned.attempt_count - 1),
    );
    const [updated] =
      owned.attempt_count >= maxAttempts
        ? await tx<JobRow[]>`
          update jobs set state = 'failed', claim_token = null, claim_expires_at = null
          where id = ${ref.id} and state = 'processing' and claim_token = ${ref.token}
            and claim_expires_at > clock_timestamp()
          returning ${tx.unsafe(COLS)}`
        : await tx<JobRow[]>`
          update jobs set state = 'pending', claim_token = null, claim_expires_at = null,
            available_at = clock_timestamp() + make_interval(secs => ${backoff})
          where id = ${ref.id} and state = 'processing' and claim_token = ${ref.token}
            and claim_expires_at > clock_timestamp()
          returning ${tx.unsafe(COLS)}`;
    if (!updated) throw new JobError("stale_claim");
    return toInspection(updated);
  });
}

/** Failed-job metadata only; null when missing or not failed. */
export async function inspectFailedJob(
  sql: postgres.Sql,
  id: string,
): Promise<JobInspection | null> {
  const [row] = await sql<JobRow[]>`
    select ${sql.unsafe(COLS)} from jobs where id = ${assertUuid(id)} and state = 'failed'`;
  return row ? toInspection(row) : null;
}

/** Manually retries a failed job: pending again, attempts reset. */
export async function retryFailedJob(
  sql: postgres.Sql,
  id: string,
): Promise<JobInspection> {
  const jobId = assertUuid(id);
  return sql.begin(async (tx) => {
    const [row] = await tx<JobRow[]>`
      select ${tx.unsafe(COLS)} from jobs where id = ${jobId} for update`;
    if (!row) throw new JobError("not_found");
    if (row.state !== "failed") throw new JobError("invalid_state");
    const [updated] = await tx<JobRow[]>`
      update jobs set state = 'pending', attempt_count = 0, claim_token = null,
        claim_expires_at = null, available_at = now(), completed_at = null
      where id = ${jobId} and state = 'failed' returning ${tx.unsafe(COLS)}`;
    if (!updated) throw new JobError("invalid_state");
    return toInspection(updated);
  });
}
