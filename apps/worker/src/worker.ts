import { randomUUID } from "node:crypto";
import type { ClaimedJob, JobClaimRef } from "@furtherwork/db/jobs";

export const CLEANUP_KIND = "storage.cleanup",
  DERIVED_INVALIDATE_KIND = "derived.invalidate",
  MAX_ATTEMPTS = 3;
const POLL_MS = 2_000,
  ERROR_MS = 5_000;
export interface StepResult {
  outcome: "done" | "idle" | "ignored" | "failed" | "aborted";
  recorded: boolean;
}
export interface WorkerDeps {
  enqueueCleanup: (i: {
    id: string;
    dedupeKey: string;
  }) => Promise<{ id: string }>;
  claim: () => Promise<ClaimedJob | null>;
  complete: (c: JobClaimRef) => Promise<unknown>;
  fail: (c: JobClaimRef) => Promise<unknown>;
  cleanup: () => Promise<number>;
  handleDerivedInvalidate?: (claim: ClaimedJob) => Promise<unknown>;
  fanOutNotifications?: () => Promise<unknown>;
  syncSearchIndex?: () => Promise<unknown>;
  heartbeat: () => Promise<void>;
  verifyStart: () => Promise<void>;
  now?: () => Date;
  sleep?: (ms: number, s?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  log?: (e: Record<string, unknown>) => void;
  newId?: () => string;
  pollMs?: number;
}
type Log = NonNullable<WorkerDeps["log"]>;
const say = (log: Log, op: string, state: string, id?: string, err = false) =>
  log({
    level: err ? "error" : "info",
    operation: op,
    state,
    correlationId: id,
  });
function defaultSleep(ms: number, s?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (s?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      s?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    s?.addEventListener("abort", done, { once: true });
  });
}
export const cleanupHourKey = (d: Date) => d.toISOString().slice(0, 13);
const K = CLEANUP_KIND;
async function failIt(d: WorkerDeps, log: Log, c: ClaimedJob) {
  try {
    await d.fail(c);
    say(log, c.kind, "failed", c.id);
    return { outcome: "failed", recorded: true };
  } catch {
    say(log, c.kind, "retry_unrecorded", c.id, true);
    return { outcome: "failed", recorded: false };
  }
}
export async function runWorkerOnce(d: WorkerDeps, o?: { enqueue?: boolean }) {
  const log = d.log ?? ((e) => console.log(JSON.stringify(e)));
  const now = d.now ?? (() => new Date());
  const aborted = () => d.signal?.aborted === true;
  const fail = { outcome: "failed", recorded: false } as const;
  const stop = { outcome: "aborted", recorded: false } as const;
  if (aborted()) return stop;
  try {
    if (o?.enqueue !== false) {
      const id = (d.newId ?? randomUUID)();
      const j = await d.enqueueCleanup({
        id,
        dedupeKey: `${K}:${cleanupHourKey(now())}`,
      });
      say(log, K, "enqueued", j.id);
    }
  } catch {
    say(log, "enqueue", "failed", undefined, true);
    return fail;
  }
  if (aborted()) return stop;
  let claim: ClaimedJob | null;
  try {
    claim = await d.claim();
  } catch {
    say(log, "claim", "failed", undefined, true);
    return fail;
  }
  if (!claim) return { outcome: "idle", recorded: true };
  const isCleanup = claim.kind === CLEANUP_KIND;
  const isInvalidate =
    claim.kind === DERIVED_INVALIDATE_KIND &&
    d.handleDerivedInvalidate !== undefined;
  if (!isCleanup && !isInvalidate) {
    say(log, claim.kind, "ignored", claim.id);
    return { outcome: "ignored", recorded: true };
  }
  if (aborted()) return stop;
  try {
    if (isCleanup) await d.cleanup();
    else await d.handleDerivedInvalidate?.(claim);
  } catch {
    return failIt(d, log, claim);
  }
  if (aborted()) return stop;
  try {
    await d.complete(claim);
  } catch {
    return failIt(d, log, claim);
  }
  say(log, claim.kind, "done", claim.id);
  return { outcome: "done", recorded: true };
}
export async function runWorker(d: WorkerDeps): Promise<void> {
  const log = d.log ?? ((e) => console.log(JSON.stringify(e)));
  const sleep = d.sleep ?? defaultSleep;
  const signal = d.signal;
  await d.verifyStart();
  say(log, "worker", "ready");
  let lastHour: string | null = null;
  const beat = async () => {
    try {
      await d.heartbeat();
      return true;
    } catch {
      say(log, "heartbeat", "failed", undefined, true);
      return false;
    }
  };
  await beat();
  while (!signal?.aborted) {
    const hour = cleanupHourKey((d.now ?? (() => new Date()))());
    const r = await runWorkerOnce(d, { enqueue: hour !== lastHour });
    if (r.outcome === "aborted") break;
    if (r.outcome !== "failed" || r.recorded) lastHour = hour;
    if (!signal?.aborted && d.fanOutNotifications) {
      try {
        await d.fanOutNotifications();
      } catch {
        say(log, "notifications.fanout", "failed", undefined, true);
      }
    }
    if (!signal?.aborted && d.syncSearchIndex) {
      try {
        await d.syncSearchIndex();
      } catch {
        say(log, "search.sync", "failed", undefined, true);
      }
    }
    if (r.recorded && !(await beat())) {
      await sleep(ERROR_MS, signal);
      continue;
    }
    await sleep(r.recorded ? (d.pollMs ?? POLL_MS) : ERROR_MS, signal);
  }
}
