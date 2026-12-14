import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readRuntimeConfig } from "@furtherwork/core/config";
import {
  fanOutPendingNotifications,
  rebuildDerivedConclusionStatuses,
} from "@furtherwork/core/corrections";
import { syncSearchIndexFromChanges } from "@furtherwork/core/search";
import { LocalAttachmentStore as Store } from "@furtherwork/core/storage/local";
import { assertSchemaCompatible, loadMigrations } from "@furtherwork/db";
import * as jobs from "@furtherwork/db/jobs";
import { writeWorkerHeartbeat } from "@furtherwork/db/runtime";
import postgres from "postgres";
import {
  CLEANUP_KIND,
  DERIVED_INVALIDATE_KIND,
  MAX_ATTEMPTS,
  runWorker,
} from "./worker";

async function main(): Promise<void> {
  const c = readRuntimeConfig(process.env);
  const opts = {
    max: 4,
    idle_timeout: 20,
    connect_timeout: 5,
    max_lifetime: 1800,
  };
  const sql = postgres(c.databaseUrl, opts);
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const workerId = `worker-${randomUUID()}`;
  const store = new Store({ rootDir: c.fileRoot, maxBytes: c.maxUploadBytes });
  try {
    await runWorker({
      signal: ac.signal,
      verifyStart: async () => {
        await assertSchemaCompatible(
          sql,
          await loadMigrations(process.env.MIGRATIONS_DIR),
        );
        const probe = join(c.fileRoot, `.worker-${randomUUID()}`);
        try {
          await mkdir(c.fileRoot, { recursive: true, mode: 0o700 });
          await writeFile(probe, "", { flag: "wx" });
          await rm(probe, { force: true });
        } catch {
          throw new Error("file storage is not writable");
        }
      },
      heartbeat: () => writeWorkerHeartbeat(sql, workerId),
      enqueueCleanup: ({ id, dedupeKey }) =>
        jobs
          .enqueueJob(sql, { id, kind: CLEANUP_KIND, dedupeKey, payload: {} })
          .then((r) => ({ id: r.job.id })),
      claim: () =>
        jobs.claimJob(sql, {
          kinds: [CLEANUP_KIND, DERIVED_INVALIDATE_KIND],
          leaseSeconds: 60,
          maxAttempts: MAX_ATTEMPTS,
        }),
      complete: (claim) =>
        jobs.completeJobWithEffect(sql, claim, async () => undefined),
      fail: (claim) => jobs.failJob(sql, claim, { maxAttempts: MAX_ATTEMPTS }),
      cleanup: () => store.cleanupStale(),
      handleDerivedInvalidate: () => rebuildDerivedConclusionStatuses(sql),
      fanOutNotifications: () => fanOutPendingNotifications(sql),
      syncSearchIndex: () => syncSearchIndexFromChanges(sql),
    });
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}
if (import.meta.main) {
  await main().catch(() => {
    console.error(
      JSON.stringify({ level: "error", operation: "worker", state: "failed" }),
    );
    process.exitCode = 1;
  });
}
