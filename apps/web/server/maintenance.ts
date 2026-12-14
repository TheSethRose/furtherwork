/**
 * Read-only maintenance mode and version reporting for a self-hosted release.
 * Pure: reads only the env it is given, so it is safe on the edge and in tests.
 */
type Env = Record<string, string | undefined>;
export type Envelope = "browser" | "v1";

export const PROTOCOL_VERSION = "1";
export const DEFAULT_VERSION = "0.1.1";
export const RETRY_AFTER_SECONDS = 60;

/** Writes are refused here; reads stay available while an operator works. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

const MAINTENANCE_MESSAGE =
  "The installation is in read-only maintenance mode. Try again later.";

/** `true` and `1` enable maintenance mode. Anything else, including unset, is off. */
export function isMaintenanceMode(env: Env = process.env): boolean {
  const value = env.MAINTENANCE_MODE?.trim().toLowerCase();
  return value === "true" || value === "1";
}

function isMutating(request: Request): boolean {
  return !READ_METHODS.has(request.method.toUpperCase());
}

/**
 * A 503 answer for a write during maintenance, or null to continue. Callers
 * return the response as-is, so the Retry-After hint is never overwritten.
 */
export function assertWritable(
  request: Request,
  requestId: string,
  env: Env = process.env,
  envelope: Envelope = "v1",
): Response | null {
  if (!isMaintenanceMode(env) || !isMutating(request)) return null;
  const error = {
    code: "service_unavailable",
    message: MAINTENANCE_MESSAGE,
    requestId,
    retryable: true,
  };
  return Response.json(envelope === "v1" ? error : { error }, {
    status: 503,
    headers: {
      "cache-control": "no-store",
      "retry-after": String(RETRY_AFTER_SECONDS),
    },
  });
}

export interface VersionInfo {
  name: "furtherwork";
  version: string;
  protocolVersion: string;
  supportedProtocolVersions: string[];
  maintenanceMode: boolean;
  /** No outbound telemetry exists in this build. Reported so clients can see it. */
  telemetryEnabled: false;
}

/** Untrusted env, so anything that is not a version string falls back to the default. */
function readVersion(env: Env): string {
  const value = env.FURTHERWORK_VERSION?.trim();
  return value !== undefined && VERSION_PATTERN.test(value)
    ? value
    : DEFAULT_VERSION;
}

export function getVersionInfo(env: Env = process.env): VersionInfo {
  return {
    name: "furtherwork",
    version: readVersion(env),
    protocolVersion: PROTOCOL_VERSION,
    supportedProtocolVersions: [PROTOCOL_VERSION],
    maintenanceMode: isMaintenanceMode(env),
    telemetryEnabled: false,
  };
}
