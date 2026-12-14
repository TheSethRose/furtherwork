import { readRuntimeConfig } from "@furtherwork/core/config";
import { loadMigrations, type Migration } from "@furtherwork/db";
import { assertRuntimeReady } from "@furtherwork/db/runtime";
import postgres from "postgres";
import { withRequestLog } from "../../../server/request-log";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const READY_TIMEOUT_MS = 5_000;

let pool: ReturnType<typeof postgres> | undefined;
let migrationsPromise: Promise<Migration[]> | undefined;

function getPool(databaseUrl: string): ReturnType<typeof postgres> {
  pool ??= postgres(databaseUrl, {
    max: 4,
    idle_timeout: 20,
    connect_timeout: 5,
    onnotice: () => {},
  });
  return pool;
}

function getMigrations(): Promise<Migration[]> {
  migrationsPromise ??= loadMigrations(process.env.MIGRATIONS_DIR).catch(
    (error: unknown) => {
      migrationsPromise = undefined;
      throw error;
    },
  );
  return migrationsPromise;
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("readiness check timed out")),
      READY_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Readiness only: minimal status, nothing about the database or the failure. */
async function ready(): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    const config = readRuntimeConfig(process.env);
    const migrations = await getMigrations();
    await withTimeout(
      assertRuntimeReady(
        getPool(config.databaseUrl),
        config.fileRoot,
        migrations,
      ),
    );
    return new Response(null, { status: 200, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export const GET = withRequestLog("ready", ready);
