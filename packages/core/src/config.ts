/** Server-only runtime config. Pure: reads only the passed env, never at import. */
export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export interface RuntimeConfig {
  publicUrl: string;
  allowedOrigins: readonly string[];
  databaseUrl: string;
  fileRoot: string;
  sessionSecret: string;
  maxUploadBytes: number;
}
type Env = Record<string, string | undefined>;
const KNOWN_SECRETS = new Set([
  "changeme",
  "change-me",
  "secret",
  "password",
  "example",
  "placeholder",
  "test-secret",
  "dev-secret",
  "development-secret",
  "your-secret-here",
]);

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** One explicit origin (no path/query/credentials/wildcard), normalized. Errors name the field only. */
function parseOrigin(raw: string, field: string): string {
  const value = raw.trim();
  const bad = () => new Error(`${field} must be an explicit http(s) origin`);
  if (!value || /\s/.test(value) || value.includes("*")) throw bad();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw bad();
  }
  const pathless = url.pathname === "" || url.pathname === "/";
  if (
    !pathless ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname
  )
    throw bad();
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname))
    return url.origin;
  throw new Error(`${field} must be an https origin, or http on localhost`);
}

function readAllowedOrigins(
  raw: string | undefined,
  publicUrl: string,
): readonly string[] {
  if (raw === undefined || raw.trim() === "") return Object.freeze([publicUrl]);
  const origins = raw.split(",").map((part) => {
    if (part.trim() === "")
      throw new Error("ALLOWED_ORIGINS must contain only explicit origins");
    return parseOrigin(part, "ALLOWED_ORIGINS");
  });
  return Object.freeze([...new Set(origins)]);
}

/** Mirrors readDatabaseUrl's pattern (field-named errors, never the value) without depending on db. */
function readDatabaseUrl(raw: string | undefined): string {
  const fail = (): never => {
    throw new Error("DATABASE_URL must be set to a postgres:// URL");
  };
  const value = raw?.trim() ?? "";
  if (!value || !URL.canParse(value)) fail();
  const url = new URL(value);
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    !url.hostname ||
    !url.username ||
    url.pathname.length <= 1 ||
    url.searchParams.has("host") ||
    url.searchParams.has("port")
  )
    fail();
  return value;
}

function readFileRoot(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  const absolute =
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("\\\\");
  if (!value || !absolute || value.includes("\0"))
    throw new Error("FILE_ROOT must be set to an absolute path");
  return value;
}

function readSessionSecret(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  const lower = value.toLowerCase();
  const known =
    KNOWN_SECRETS.has(lower) ||
    lower.includes("changeme") ||
    lower.includes("placeholder") ||
    /^(\S)\1*$/.test(value);
  if (known || new TextEncoder().encode(value).length < 32)
    throw new Error(
      "SESSION_SECRET must be at least 32 bytes and not a known secret",
    );
  return value;
}

function readMaxUploadBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_UPLOAD_BYTES;
  const fail = () =>
    new Error("MAX_UPLOAD_BYTES must be a safe positive integer");
  if (!/^(0|[1-9]\d*)$/.test(raw.trim())) throw fail();
  const parsed = BigInt(raw.trim());
  if (parsed <= 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw fail();
  return Number(parsed);
}

/** Validates env for server use. Errors never include values (secrets, URLs, paths). */
export function readRuntimeConfig(env: Env): RuntimeConfig {
  if ("window" in globalThis)
    throw new Error("readRuntimeConfig is server-only");
  const publicRaw = env.PUBLIC_URL?.trim() ?? "";
  if (!publicRaw) throw new Error("PUBLIC_URL must be set");
  const publicUrl = parseOrigin(publicRaw, "PUBLIC_URL");
  return {
    publicUrl,
    allowedOrigins: readAllowedOrigins(env.ALLOWED_ORIGINS, publicUrl),
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
    fileRoot: readFileRoot(env.FILE_ROOT),
    sessionSecret: readSessionSecret(env.SESSION_SECRET),
    maxUploadBytes: readMaxUploadBytes(env.MAX_UPLOAD_BYTES),
  };
}
