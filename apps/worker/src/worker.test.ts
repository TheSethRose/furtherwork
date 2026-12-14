import type { ClaimedJob as CJ } from "@furtherwork/db/jobs";
import { describe, expect, it, vi } from "vitest";
import {
  CLEANUP_KIND,
  runWorker,
  runWorkerOnce,
  type WorkerDeps,
} from "./worker";

const SECRET = "tok-secret-DO-NOT-LOG";
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const DONE = { outcome: "done", recorded: true };
const FAILED = { outcome: "failed", recorded: true };
const IGNORED = { outcome: "ignored", recorded: true };
const ABORTED = { outcome: "aborted", recorded: false };
const base = { id: ID, kind: CLEANUP_KIND, claimToken: SECRET };
const job = (p: Partial<CJ> = {}) => ({ ...base, ...p }) as unknown as CJ;
const sleeper = (ac: AbortController, n = 2) => {
  let c = 0;
  return vi.fn(async () => {
    if (++c >= n) ac.abort();
  });
};
function fake(over: Partial<WorkerDeps> = {}) {
  const logs: Array<Record<string, unknown>> = [];
  const deps: WorkerDeps = {
    enqueueCleanup: vi.fn(async ({ id }: { id: string }) => ({ id })),
    claim: vi.fn(async () => job()),
    complete: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    cleanup: vi.fn(async () => 0),
    heartbeat: vi.fn(async () => undefined),
    verifyStart: vi.fn(async () => undefined),
    log: (e) => logs.push(e),
    now: () => new Date("2026-12-13T05:42:00Z"),
    newId: () => ID2,
    ...over,
  };
  return { deps, logs };
}
const noLeak = (logs: Array<Record<string, unknown>>) => {
  const t = JSON.stringify(logs);
  for (const s of [SECRET, "/data/private", "postgres://", "boom", "db down"])
    expect(t).not.toContain(s);
  return t;
};
describe("runWorkerOnce", () => {
  it("enqueues per UTC hour, cleans up, then completes", async () => {
    const { deps, logs } = fake();
    expect(await runWorkerOnce(deps)).toEqual(DONE);
    expect(deps.enqueueCleanup).toHaveBeenCalledWith({
      id: ID2,
      dedupeKey: "storage.cleanup:2026-12-13T05",
    });
    expect(deps.cleanup).toHaveBeenCalledTimes(1);
    expect(deps.complete).toHaveBeenCalledTimes(1);
    expect(deps.fail).not.toHaveBeenCalled();
    expect(noLeak(logs)).toContain(ID);
  });
  it("records retry on cleanup failure, then completes next time", async () => {
    const cleanup = vi
      .fn<WorkerDeps["cleanup"]>()
      .mockRejectedValueOnce(
        new Error(`boom ${SECRET} at /data/private postgres://u:p@db/x`),
      )
      .mockResolvedValue(3);
    const { deps, logs } = fake({ cleanup });
    expect(await runWorkerOnce(deps)).toEqual(FAILED);
    expect(deps.fail).toHaveBeenCalledTimes(1);
    expect(deps.complete).not.toHaveBeenCalled();
    expect(await runWorkerOnce(deps)).toEqual(DONE);
    expect(deps.complete).toHaveBeenCalledTimes(1);
    noLeak(logs);
  });
  it("never touches unknown kinds", async () => {
    const { deps, logs } = fake({
      claim: vi.fn(async () => job({ kind: "unknown.kind" })),
    });
    expect(await runWorkerOnce(deps)).toEqual(IGNORED);
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
    noLeak(logs);
  });
  it("does not complete when shutdown lands after cleanup", async () => {
    const ac = new AbortController();
    const cleanup = vi.fn(async () => {
      ac.abort();
      return 1;
    });
    const { deps } = fake({ cleanup, signal: ac.signal });
    expect(await runWorkerOnce(deps)).toEqual(ABORTED);
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
  });
});
describe("runWorker", () => {
  it("verifies before heartbeat, dedupes the hour, stops on abort", async () => {
    const order: string[] = [];
    const ac = new AbortController();
    const { deps } = fake({
      signal: ac.signal,
      verifyStart: vi.fn(async () => void order.push("verify")),
      heartbeat: vi.fn(async () => void order.push("heartbeat")),
      claim: vi.fn(async () => null),
      sleep: sleeper(ac),
    });
    await runWorker(deps);
    expect(order.slice(0, 2)).toEqual(["verify", "heartbeat"]);
    expect(deps.enqueueCleanup).toHaveBeenCalledTimes(1);
    expect(deps.heartbeat).toHaveBeenCalledTimes(3);
  });
  it("withholds heartbeat, leaks nothing, when loop cannot progress", async () => {
    const ac = new AbortController();
    const { deps, logs } = fake({
      signal: ac.signal,
      enqueueCleanup: vi.fn(async () => {
        throw new Error(`db down ${SECRET} /data/private`);
      }),
      sleep: sleeper(ac),
    });
    await runWorker(deps);
    expect(deps.heartbeat).toHaveBeenCalledTimes(1);
    expect(deps.claim).not.toHaveBeenCalled();
    noLeak(logs);
  });
});
