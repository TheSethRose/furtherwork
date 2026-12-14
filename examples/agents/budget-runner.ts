/**
 * 14.07: a local agent runner that cannot pass its budget.
 *
 * Every call, and every retry of it, reserves its largest possible cost before
 * it is sent. The reservation is made in one synchronous step, so calls running
 * side by side can never reserve the same units twice. When the next call might
 * not fit, the runner stops before sending it.
 *
 * A budget unit is whatever you count: tokens, cents, or one per request. The
 * ceiling must be real, so pass `maxUnits` to your model as its output limit.
 *
 * Run the demo, which reads open tasks and makes no model calls:
 *
 *   FURTHERWORK_URL=... FURTHERWORK_TOKEN=... FURTHERWORK_PROJECT_ID=... \
 *   MAX_REQUESTS=10 bun examples/agents/budget-runner.ts
 */

import {
  type FetchLike,
  FurtherworkClient,
  FurtherworkClientError,
} from "@furtherwork/client";
import type { Id } from "@furtherwork/contracts";

export interface BudgetLimits {
  maxBudgetUnits: number;
  /** Counts every attempt, retries included. */
  maxRequests: number;
}

export interface Usage {
  units: number;
  tokens?: number;
}

export interface BudgetSnapshot extends BudgetLimits {
  spentUnits: number;
  /** Held for calls still running. */
  reservedUnits: number;
  requests: number;
  tokens: number;
}

export class BudgetExceededError extends Error {
  override readonly name = "BudgetExceededError";
  constructor(
    readonly limit: "units" | "requests" | "overrun",
    readonly snapshot: BudgetSnapshot,
  ) {
    super(
      limit === "overrun"
        ? "A call used more than its reserved ceiling, so no more calls are allowed"
        : `The next call could exceed the ${limit} budget, so it was not sent`,
    );
  }
}

export interface Reservation {
  readonly maxUnits: number;
  /** Records real usage and frees the rest. Without usage, all of it is spent. */
  settle(usage?: Usage): void;
}

function requireAmount(value: number, name: string): number {
  if (Number.isFinite(value) && value >= 0) return value;
  throw new RangeError(`${name} must be a finite number, zero or more`);
}

export class BudgetLedger {
  readonly limits: BudgetLimits;
  private spentUnits = 0;
  private reservedUnits = 0;
  private requests = 0;
  private tokens = 0;
  private overrun = false;

  constructor({ maxBudgetUnits, maxRequests }: BudgetLimits) {
    this.limits = {
      maxBudgetUnits: requireAmount(maxBudgetUnits, "maxBudgetUnits"),
      maxRequests: requireAmount(maxRequests, "maxRequests"),
    };
  }

  snapshot(): BudgetSnapshot {
    const { spentUnits, reservedUnits, requests, tokens } = this;
    return { ...this.limits, spentUnits, reservedUnits, requests, tokens };
  }

  /** Checks and holds in one synchronous step. Call it once per attempt. */
  reserve(maxUnits: number): Reservation {
    requireAmount(maxUnits, "maxUnits");
    const { maxBudgetUnits, maxRequests } = this.limits;
    if (this.overrun) throw new BudgetExceededError("overrun", this.snapshot());
    if (this.requests + 1 > maxRequests) {
      throw new BudgetExceededError("requests", this.snapshot());
    }
    if (this.spentUnits + this.reservedUnits + maxUnits > maxBudgetUnits) {
      throw new BudgetExceededError("units", this.snapshot());
    }
    this.requests += 1;
    this.reservedUnits += maxUnits;
    let open = true;
    return {
      maxUnits,
      settle: (usage) => {
        if (!open) return;
        const units = requireAmount(usage?.units ?? maxUnits, "usage.units");
        const tokens = requireAmount(usage?.tokens ?? 0, "usage.tokens");
        open = false;
        this.reservedUnits -= maxUnits;
        this.spentUnits += units;
        this.tokens += tokens;
        if (units > maxUnits) this.overrun = true;
      },
    };
  }
}

/**
 * Charges each HTTP request, including the ones `FurtherworkClient` retries on
 * its own. The client wraps what this throws; see `findBudgetError`.
 */
export const budgetedFetch =
  (
    ledger: BudgetLedger,
    fetchImpl: FetchLike = (input, init) => fetch(input, init),
    unitsPerRequest = 1,
  ): FetchLike =>
  async (input, init) => {
    const reservation = ledger.reserve(unitsPerRequest);
    try {
      return await fetchImpl(input, init);
    } finally {
      reservation.settle();
    }
  };

export function findBudgetError(error: unknown): BudgetExceededError | null {
  for (let each = error; each instanceof Error; each = each.cause) {
    if (each instanceof BudgetExceededError) return each;
  }
  return null;
}

/** Throw this from `run` to retry, with the usage of the failed attempt. */
export class RetryableCallError extends Error {
  override readonly name = "RetryableCallError";
  constructor(
    message: string,
    readonly usage?: Usage,
  ) {
    super(message);
  }
}

export interface BudgetedCall<Result> {
  id: string;
  /** The most one attempt can cost. */
  maxUnits: number;
  run(attempt: {
    attempt: number;
    maxUnits: number;
    signal: AbortSignal | undefined;
  }): Promise<{ value: Result; usage?: Usage }>;
}

export interface BudgetedAgentOptions<Result> {
  ledger: BudgetLedger;
  calls: readonly BudgetedCall<Result>[];
  /** Default 1. */
  concurrency?: number;
  /** Retries per call. Default 2. */
  maxRetries?: number;
  /** Default: wait 100 ms, then twice as long each time. */
  retryDelayMs?: (attempt: number) => number;
  signal?: AbortSignal;
}

export interface BudgetedAgentResult<Result> {
  status: "completed" | "budget_exhausted" | "aborted";
  completed: { id: string; value: Result }[];
  failed: { id: string; error: unknown }[];
  /** Calls that never finished because the runner stopped. */
  notRun: string[];
  stoppedBy: BudgetExceededError | null;
  budget: BudgetSnapshot;
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the calls in order, a few at a time. At the budget it starts nothing
 * new, lets calls already sent finish, and reports what is left.
 */
export async function runBudgetedAgent<Result>({
  ledger,
  calls,
  concurrency = 1,
  maxRetries = 2,
  retryDelayMs = (attempt) => 100 * 2 ** (attempt - 1),
  signal,
}: BudgetedAgentOptions<Result>): Promise<BudgetedAgentResult<Result>> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a whole number, one or more");
  }
  const completed: BudgetedAgentResult<Result>["completed"] = [];
  const failed: BudgetedAgentResult<Result>["failed"] = [];
  const notRun: string[] = [];
  let stoppedBy: BudgetExceededError | null = null;
  const stopped = () => stoppedBy !== null || signal?.aborted === true;

  const runCall = async (call: BudgetedCall<Result>): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      if (stopped()) {
        notRun.push(call.id);
        return;
      }
      let reservation: Reservation;
      try {
        reservation = ledger.reserve(call.maxUnits);
      } catch (error) {
        if (!(error instanceof BudgetExceededError)) throw error;
        stoppedBy ??= error;
        notRun.push(call.id);
        return;
      }
      try {
        const { maxUnits } = reservation;
        const { value, usage } = await call.run({ attempt, maxUnits, signal });
        reservation.settle(usage);
        completed.push({ id: call.id, value });
        return;
      } catch (error) {
        const retryable = error instanceof RetryableCallError;
        // A failed call may still have been billed, so assume all of it was.
        reservation.settle(retryable ? error.usage : undefined);
        const nested = findBudgetError(error);
        if (nested) {
          stoppedBy ??= nested;
          notRun.push(call.id);
          return;
        }
        if (!retryable || attempt > maxRetries) {
          failed.push({ id: call.id, error });
          return;
        }
      }
      await pause(retryDelayMs(attempt));
    }
  };

  const queue = calls.values();
  const worker = async () => {
    for (const call of queue) await runCall(call);
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return {
    status: stoppedBy
      ? "budget_exhausted"
      : notRun.length > 0
        ? "aborted"
        : "completed",
    completed,
    failed,
    notRun,
    stoppedBy,
    budget: ledger.snapshot(),
  };
}

async function main(): Promise<void> {
  const { FURTHERWORK_URL, FURTHERWORK_TOKEN, FURTHERWORK_PROJECT_ID } =
    process.env;
  if (!FURTHERWORK_URL || !FURTHERWORK_PROJECT_ID) {
    throw new Error("Set FURTHERWORK_URL and FURTHERWORK_PROJECT_ID");
  }
  const maxRequests = Number(process.env.MAX_REQUESTS ?? 10);
  const ledger = new BudgetLedger({ maxBudgetUnits: maxRequests, maxRequests });
  // The runner owns retries here, so each one is reserved separately.
  const client = new FurtherworkClient({
    baseUrl: FURTHERWORK_URL,
    maxRetries: 0,
    ...(FURTHERWORK_TOKEN && { token: FURTHERWORK_TOKEN }),
  });
  const read = async <Value>(request: () => Promise<Value>) => {
    try {
      return { value: await request(), usage: { units: 1 } };
    } catch (error) {
      if (error instanceof FurtherworkClientError && error.retryable) {
        throw new RetryableCallError(error.message, { units: 1 });
      }
      throw error;
    }
  };
  const listed = await runBudgetedAgent({
    ledger,
    calls: [
      {
        id: "list tasks",
        maxUnits: 1,
        run: ({ signal }) =>
          read(() =>
            client.listTasks(
              FURTHERWORK_PROJECT_ID as Id,
              { availability: "claimable" },
              { signal },
            ),
          ),
      },
    ],
  });
  const [failure] = listed.failed;
  if (failure) throw failure.error;
  const tasks = listed.completed.flatMap(({ value }) => value.tasks);
  const result = await runBudgetedAgent({
    ledger,
    concurrency: 4,
    calls: tasks.map(({ taskId }) => ({
      id: taskId,
      maxUnits: 1,
      run: ({ signal }) => read(() => client.getTask(taskId, { signal })),
    })),
  });
  console.log(
    JSON.stringify(
      {
        status: listed.stoppedBy ? listed.status : result.status,
        read: result.completed.map(({ id }) => id),
        failed: result.failed.map(({ id }) => id),
        notRun: result.notRun,
        budget: result.budget,
      },
      null,
      2,
    ),
  );
}

if (import.meta.main) {
  await main();
}
