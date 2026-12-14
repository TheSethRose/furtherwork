import { getWebSql } from "../../../server/db";
import { getVersionInfo } from "../../../server/maintenance";
import { withRequestLog } from "../../../server/request-log";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SCHEMA_TIMEOUT_MS = 2_000;

/** The newest applied migration, or null when the database cannot answer. */
async function readSchemaVersion(): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SCHEMA_TIMEOUT_MS);
  });
  const read = (async (): Promise<number | null> => {
    try {
      const [row] = await getWebSql()<{ version: number | null }[]>`
        select max(version) as version from schema_migrations`;
      const version = row?.version;
      return typeof version === "number" && version > 0 ? version : null;
    } catch {
      // A missing ledger, an unreachable database, or bad config all mean unknown.
      return null;
    }
  })();
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Public build and schema identity. Never names a host, path, or secret. */
async function version(): Promise<Response> {
  const schemaVersion = await readSchemaVersion();
  return Response.json(
    { ...getVersionInfo(process.env), schemaVersion },
    { headers: { "cache-control": "no-store" } },
  );
}

export const GET = withRequestLog("version", version);
