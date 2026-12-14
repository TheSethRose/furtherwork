import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";

/**
 * Operator view of failed worker jobs. Payloads are private by contract, so the
 * CLI reports payload key names only and never a value.
 */
export interface JobMetadata {
  id: string;
  kind: string;
  state: "failed" | "pending";
  attempts: number;
  /** The claim bound the worker applies; the jobs table stores no bound. */
  maxAttempts: number;
  availableAt: string;
  createdAt: string;
  /** Latest of created, available, and completed; the table has no update column. */
  updatedAt: string;
  /** Key names only, sorted. Never a payload value. */
  payloadKeys: string[];
}

export type FailedJobSummary = JobMetadata;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** claimJob's default attempt bound, shown so operators know when it failed. */
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 200;

interface JobRow {
  id: string;
  kind: string;
  attempt_count: number;
  available_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
  payload_keys: string[];
}

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value ?? "");

function assertJobId(id: string): string {
  if (!UUID_RE.test(id.trim())) throw new Error("jobId must be a UUID");
  return id.trim().toLowerCase();
}

function toMetadata(
  row: JobRow,
  state: JobMetadata["state"] = "failed",
): JobMetadata {
  return {
    id: row.id,
    kind: row.kind,
    state,
    attempts: Number(row.attempt_count),
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    availableAt: iso(row.available_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    payloadKeys: [...row.payload_keys].sort(),
  };
}

const SELECT_COLUMNS = `id, kind, attempt_count, available_at, created_at,
  greatest(created_at, available_at, coalesce(completed_at, created_at))
    as updated_at,
  coalesce((select array_agg(k order by k) from jsonb_object_keys(payload) k),
    '{}'::text[]) as payload_keys`;

const asRows = (rows: unknown): JobRow[] => rows as JobRow[];

/** Failed jobs, oldest first. Never reads payload values. */
export async function listFailedJobs(
  sql: postgres.Sql,
  limit: number = DEFAULT_LIST_LIMIT,
): Promise<FailedJobSummary[]> {
  const bounded = Number.isFinite(limit)
    ? Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEFAULT_LIST_LIMIT;
  const rows = await sql.unsafe(
    `select ${SELECT_COLUMNS} from jobs where state = 'failed'
      order by created_at asc, id asc limit ${bounded}`,
  );
  return asRows(rows).map((row) => toMetadata(row));
}

/** One failed job's safe metadata, or null. Payload values are never selected. */
export async function inspectFailedJob(
  sql: postgres.Sql,
  jobId: string,
): Promise<FailedJobSummary | null> {
  const id = assertJobId(jobId);
  const rows = await sql.unsafe(
    `select ${SELECT_COLUMNS} from jobs where state = 'failed' and id = $1`,
    [id],
  );
  const [row] = asRows(rows);
  return row ? toMetadata(row) : null;
}

/** Returns a failed job to the queue with a clean attempt count. */
export async function retryFailedJob(
  sql: postgres.Sql,
  jobId: string,
): Promise<JobMetadata> {
  const id = assertJobId(jobId);
  const updated = await sql`
    update jobs set state = 'pending', attempt_count = 0, claim_token = null,
      claim_expires_at = null, completed_at = null, available_at = now()
    where id = ${id} and state = 'failed'
    returning id`;
  if (updated.length === 0) throw new Error("No failed job with that ID");
  const [row] = asRows(
    await sql.unsafe(
      `select ${SELECT_COLUMNS} from jobs
    where id = $1`,
      [id],
    ),
  );
  if (!row) throw new Error("No job with that ID");
  return toMetadata(row, "pending");
}

export interface JobCliResult {
  list?: FailedJobSummary[];
  inspect?: FailedJobSummary | null;
  retry?: JobMetadata;
}

/** `list [limit]`, `inspect <id>`, `retry <id>`. */
export async function run(
  sql: postgres.Sql,
  argv: readonly string[],
): Promise<JobCliResult> {
  const [command, arg] = argv;
  if (command === "list") {
    const limit = arg === undefined ? DEFAULT_LIST_LIMIT : Number(arg);
    return { list: await listFailedJobs(sql, limit) };
  }
  if (command === "inspect" && arg !== undefined) {
    return { inspect: await inspectFailedJob(sql, arg) };
  }
  if (command === "retry" && arg !== undefined) {
    return { retry: await retryFailedJob(sql, arg) };
  }
  throw new Error("Usage: jobs.ts list [limit] | inspect <id> | retry <id>");
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<JobCliResult> {
  const sql = postgres(readDatabaseUrl(env), { max: 1, onnotice: () => {} });
  try {
    return await run(sql, argv);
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
      console.error(error instanceof Error ? error.message : "Jobs failed");
      process.exit(1);
    });
}
