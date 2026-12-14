import { randomBytes as cryptoRandomBytes } from "node:crypto";
import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * First-run installer for a self-hosted release (TODO 17.03, 17.04).
 *
 *   bun scripts/install/init.ts [--dir <path>] [--force] [--public-url <url>]
 *
 * Writes one `.env` with random local secrets (0600, never overwritten unless
 * --force), refuses configurations that would be unsafe on a public host, and
 * prints the exact one-time administrator command. There is no registration
 * window: the first administrator is created by that command, once.
 */
type Env = Record<string, string | undefined>;
type RandomBytes = (size: number) => Buffer;

export const RELEASE_ENV_FILENAME = ".env";
const SECRET_BYTES = 32;
const MIN_SESSION_SECRET_BYTES = 32;
const MIN_PASSWORD_LENGTH = 16;
const DEFAULT_PUBLIC_URL = "http://localhost:3000";
const DEFAULT_FILE_ROOT = "/data/attachments";
const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const DEFAULT_PORT = 3000;
const DEFAULT_VERSION = "0.1.0";
const DEFAULT_DATABASE_USER = "furtherwork";
const DEFAULT_DATABASE_NAME = "furtherwork";
const DEFAULT_DATABASE_HOST = "db";
const DEFAULT_DATABASE_PORT = 5432;

/** Values that are never an acceptable secret, however they are cased. */
const WEAK_SECRETS = new Set([
  "admin",
  "changeme",
  "change-me",
  "changeit",
  "default",
  "dev",
  "development",
  "example",
  "furtherwork",
  "password",
  "placeholder",
  "postgres",
  "replace-with-a-generated-64-character-hex-value",
  "secret",
  "test",
  "test-secret",
  "your-secret-here",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const SAFE_VALUE = /^[A-Za-z0-9._:@/?&=+%~-]+$/;

export interface ReleaseSecrets {
  sessionSecret: string;
  postgresPassword: string;
  adminBootstrapToken: string;
}

export interface ValidationResult {
  valid: boolean;
  /** Field names only: a message never repeats a secret or a URL. */
  errors: string[];
}

export interface ReleaseEnvInput {
  secrets: ReleaseSecrets;
  publicUrl?: string;
  allowedOrigins?: string;
  fileRoot?: string;
  maxUploadBytes?: number;
  port?: number;
  version?: string;
  maintenanceMode?: boolean;
  trustProxy?: boolean;
  postgresUser?: string;
  postgresDb?: string;
  databaseHost?: string;
  databasePort?: number;
}

export interface InstallOptions {
  env?: Env;
  targetDir?: string;
  force?: boolean;
  randomBytes?: RandomBytes;
  bootstrapAdmin?: boolean;
  publicUrl?: string;
}

export interface InstallResult {
  status: "created" | "exists" | "overwritten";
  path: string;
  validation: ValidationResult;
  adminCommand: string;
}

/** Three independent 32-byte secrets, so no two purposes share one value. */
export function generateLocalSecrets(
  randomBytes: RandomBytes = cryptoRandomBytes,
): ReleaseSecrets {
  const make = () => randomBytes(SECRET_BYTES).toString("hex");
  const sessionSecret = make();
  const postgresPassword = make();
  const adminBootstrapToken = make();
  if (
    !sessionSecret ||
    !postgresPassword ||
    !adminBootstrapToken ||
    new Set([sessionSecret, postgresPassword, adminBootstrapToken]).size !== 3
  ) {
    throw new Error("Could not generate distinct install secrets");
  }
  return { sessionSecret, postgresPassword, adminBootstrapToken };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

/** One explicit origin: no path, credentials, query, wildcard, or whitespace. */
function originError(raw: string, field: string): string | null {
  const value = raw.trim();
  if (!value || /\s/.test(value) || value.includes("*")) {
    return `${field} must be an explicit http(s) origin`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${field} must be an explicit http(s) origin`;
  }
  if (
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname
  ) {
    return `${field} must be an explicit http(s) origin`;
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return null;
  return `${field} must be https, or http on localhost`;
}

function isWeakSecret(value: string, minBytes: number): boolean {
  const lower = value.trim().toLowerCase();
  return (
    WEAK_SECRETS.has(lower) ||
    lower.includes("changeme") ||
    lower.includes("placeholder") ||
    lower.includes("replace-with") ||
    new TextEncoder().encode(value).length < minBytes ||
    /^(\S)\1*$/.test(value)
  );
}

/** Reads the password out of a postgres URL without ever reporting the URL. */
function databasePassword(databaseUrl: string): string | null {
  try {
    const url = new URL(databaseUrl);
    return url.password === "" ? null : decodeURIComponent(url.password);
  } catch {
    return null;
  }
}

/**
 * Pre-startup gate for the release `.env`. Field-named errors only: a message
 * never contains a secret, a URL, or a path.
 */
export function validateReleaseConfig(env: Env): ValidationResult {
  const errors: string[] = [];

  const publicUrl = env.PUBLIC_URL?.trim() ?? "";
  if (!publicUrl) {
    errors.push("PUBLIC_URL must be set");
  } else {
    const problem = originError(publicUrl, "PUBLIC_URL");
    if (problem !== null) errors.push(problem);
  }

  const allowedOrigins = env.ALLOWED_ORIGINS?.trim() ?? "";
  if (allowedOrigins !== "") {
    for (const part of allowedOrigins.split(",")) {
      const problem = originError(part, "ALLOWED_ORIGINS");
      if (problem !== null) {
        errors.push(problem);
        break;
      }
    }
  }

  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) {
    errors.push("DATABASE_URL must be set");
  } else if (!URL.canParse(databaseUrl)) {
    errors.push("DATABASE_URL must be a postgres:// URL");
  } else {
    const url = new URL(databaseUrl);
    if (
      (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
      !url.hostname ||
      !url.username ||
      url.pathname.length <= 1
    ) {
      errors.push("DATABASE_URL must be a postgres:// URL");
    } else {
      const password = databasePassword(databaseUrl);
      if (password === null) {
        errors.push("DATABASE_URL must include a database password");
      } else if (isWeakSecret(password, MIN_PASSWORD_LENGTH)) {
        errors.push("DATABASE_URL must not use a weak database password");
      }
    }
  }

  const sessionSecret = env.SESSION_SECRET?.trim() ?? "";
  if (!sessionSecret) {
    errors.push("SESSION_SECRET must be set");
  } else if (isWeakSecret(sessionSecret, MIN_SESSION_SECRET_BYTES)) {
    errors.push(
      "SESSION_SECRET must be at least 32 bytes and not a known secret",
    );
  }

  const postgresPassword = env.POSTGRES_PASSWORD?.trim() ?? "";
  if (!postgresPassword) {
    errors.push("POSTGRES_PASSWORD must be set");
  } else if (isWeakSecret(postgresPassword, MIN_PASSWORD_LENGTH)) {
    errors.push(
      "POSTGRES_PASSWORD must be at least 16 bytes and not a known secret",
    );
  }

  if (
    sessionSecret !== "" &&
    postgresPassword !== "" &&
    sessionSecret === postgresPassword
  ) {
    errors.push("SESSION_SECRET must differ from POSTGRES_PASSWORD");
  }

  const fileRoot = env.FILE_ROOT?.trim() ?? "";
  if (!fileRoot) {
    errors.push("FILE_ROOT must be set");
  } else if (!ABSOLUTE_PATH.test(fileRoot) || fileRoot.includes("\0")) {
    errors.push("FILE_ROOT must be an absolute path");
  }

  const maxUploadBytes = env.MAX_UPLOAD_BYTES?.trim() ?? "";
  if (maxUploadBytes !== "" && !/^[1-9]\d{0,15}$/.test(maxUploadBytes)) {
    errors.push("MAX_UPLOAD_BYTES must be a positive integer");
  }

  const port = env.PORT?.trim() ?? "";
  if (port !== "") {
    const parsed = Number(port);
    if (!/^\d{1,5}$/.test(port) || parsed < 1 || parsed > 65535) {
      errors.push("PORT must be a TCP port between 1 and 65535");
    }
  }

  for (const flag of ["MAINTENANCE_MODE", "TRUST_PROXY"] as const) {
    const value = env[flag]?.trim().toLowerCase() ?? "";
    if (value !== "" && !["true", "false", "1", "0"].includes(value)) {
      errors.push(`${flag} must be true or false`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Refuses anything that would change the meaning of one unquoted `.env` line. */
function assertSafeValue(field: string, value: string): string {
  if (!SAFE_VALUE.test(value)) {
    throw new Error(`${field} contains an unsupported character`);
  }
  return value;
}

function readPort(value: number, field: string): string {
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error(`${field} must be between 1 and 65535`);
  return String(value);
}

/** Every release setting, in file order, from local-only defaults. */
function releaseEnvValues(input: ReleaseEnvInput): [string, string][] {
  const { secrets } = input;
  const publicUrl = assertSafeValue(
    "PUBLIC_URL",
    input.publicUrl?.trim() || DEFAULT_PUBLIC_URL,
  );
  const requestedOrigins = input.allowedOrigins?.trim() ?? "";
  const allowedOrigins =
    requestedOrigins === ""
      ? publicUrl
      : assertSafeValue("ALLOWED_ORIGINS", requestedOrigins);
  const user = assertSafeValue(
    "POSTGRES_USER",
    input.postgresUser?.trim() || DEFAULT_DATABASE_USER,
  );
  const database = assertSafeValue(
    "POSTGRES_DB",
    input.postgresDb?.trim() || DEFAULT_DATABASE_NAME,
  );
  const host = assertSafeValue(
    "database host",
    input.databaseHost?.trim() || DEFAULT_DATABASE_HOST,
  );
  const databasePort = readPort(
    input.databasePort ?? DEFAULT_DATABASE_PORT,
    "database port",
  );
  const port = readPort(input.port ?? DEFAULT_PORT, "PORT");
  const maxUploadBytes = input.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes <= 0)
    throw new Error("MAX_UPLOAD_BYTES must be a positive integer");
  const fileRoot = assertSafeValue(
    "FILE_ROOT",
    input.fileRoot?.trim() || DEFAULT_FILE_ROOT,
  );
  const databaseUrl = `postgres://${user}:${secrets.postgresPassword}@${host}:${databasePort}/${database}`;
  const version = assertSafeValue(
    "FURTHERWORK_VERSION",
    input.version?.trim() || DEFAULT_VERSION,
  );
  return [
    ["PUBLIC_URL", publicUrl],
    ["ALLOWED_ORIGINS", allowedOrigins],
    ["POSTGRES_USER", user],
    ["POSTGRES_DB", database],
    [
      "POSTGRES_PASSWORD",
      assertSafeValue("POSTGRES_PASSWORD", secrets.postgresPassword),
    ],
    ["DATABASE_URL", assertSafeValue("DATABASE_URL", databaseUrl)],
    [
      "SESSION_SECRET",
      assertSafeValue("SESSION_SECRET", secrets.sessionSecret),
    ],
    [
      "ADMIN_BOOTSTRAP_TOKEN",
      assertSafeValue("ADMIN_BOOTSTRAP_TOKEN", secrets.adminBootstrapToken),
    ],
    ["FILE_ROOT", fileRoot],
    ["MAX_UPLOAD_BYTES", String(maxUploadBytes)],
    ["PORT", port],
    ["FURTHERWORK_VERSION", version],
    ["MAINTENANCE_MODE", input.maintenanceMode === true ? "true" : "false"],
    ["TRUST_PROXY", input.trustProxy === true ? "true" : "false"],
  ];
}

/** The same values as an env map, for the pre-startup validation gate. */
export function releaseEnvMap(input: ReleaseEnvInput): Record<string, string> {
  return Object.fromEntries(releaseEnvValues(input));
}

/** The release `.env`, with local-only defaults and no third-party service. */
export function renderReleaseEnv(input: ReleaseEnvInput): string {
  const header = [
    "# Furtherwork release environment. Contains local secrets: keep it 0600",
    "# and out of version control. Generated by scripts/install/init.ts.",
  ];
  const body = releaseEnvValues(input).map(([key, value]) => `${key}=${value}`);
  return `${[...header, ...body].join("\n")}\n`;
}

/** The one-time enrollment command. It is printed, never run for the operator. */
export function renderAdminCommand(): string {
  return [
    "set -a; . ./.env; set +a",
    "printf '%s' \"$ADMIN_BOOTSTRAP_TOKEN\" | docker compose run --rm -T --no-deps \\",
    '  -e ADMIN_USERNAME=admin -e ADMIN_DISPLAY_NAME="Your Name" \\',
    "  migrate bootstrap-admin",
  ].join("\n");
}

/**
 * Writes the release `.env` once: atomic, 0600, and never replaced unless
 * `force` is set. Concurrent writers leave one file; the rest report `exists`.
 */
export async function installReleaseEnv(
  options: InstallOptions = {},
): Promise<InstallResult> {
  const targetDir = options.targetDir ?? process.cwd();
  const targetPath = join(targetDir, RELEASE_ENV_FILENAME);
  const env = options.env ?? process.env;
  const secrets = generateLocalSecrets(
    options.randomBytes ?? cryptoRandomBytes,
  );
  const publicUrl = options.publicUrl?.trim() || env.PUBLIC_URL?.trim() || "";
  const allowedOrigins = env.ALLOWED_ORIGINS?.trim() ?? "";
  const positive = (raw: string | undefined): number | undefined => {
    const value = raw?.trim() ?? "";
    return /^\d{1,9}$/.test(value) ? Number(value) : undefined;
  };
  const maxUploadBytes = positive(env.MAX_UPLOAD_BYTES);
  const port = positive(env.PORT);
  const input: ReleaseEnvInput = {
    secrets,
    ...(publicUrl !== "" && { publicUrl }),
    ...(allowedOrigins !== "" && { allowedOrigins }),
    ...(env.FILE_ROOT?.trim() && { fileRoot: env.FILE_ROOT.trim() }),
    ...(maxUploadBytes !== undefined && { maxUploadBytes }),
    ...(port !== undefined && { port }),
    ...(env.MAINTENANCE_MODE?.trim().toLowerCase() === "true" && {
      maintenanceMode: true,
    }),
    ...(env.TRUST_PROXY?.trim().toLowerCase() === "true" && {
      trustProxy: true,
    }),
  };
  const validation = validateReleaseConfig(releaseEnvMap(input));
  if (!validation.valid) {
    throw new Error(validation.errors.join("; "));
  }
  const content = renderReleaseEnv(input);
  const adminCommand = renderAdminCommand();

  await mkdir(targetDir, { recursive: true, mode: 0o700 }).catch(() => {
    throw new Error("Could not create the install directory");
  });
  const tempPath = join(
    targetDir,
    `${RELEASE_ENV_FILENAME}.tmp-${process.pid}-${cryptoRandomBytes(8).toString("hex")}`,
  );
  try {
    const handle = await open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.force) {
      // Replace only when asked: an existing .env may hold live secrets.
      await rename(tempPath, targetPath).catch(() => {
        throw new Error("Could not replace the release environment file");
      });
      return {
        status: "overwritten",
        path: targetPath,
        validation,
        adminCommand,
      };
    }
    try {
      await link(tempPath, targetPath);
    } catch (error) {
      if ((error as { code?: unknown })?.code === "EEXIST") {
        return { status: "exists", path: targetPath, validation, adminCommand };
      }
      throw new Error("Could not publish the release environment file");
    }
    return { status: "created", path: targetPath, validation, adminCommand };
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

export async function main(
  args: string[] = process.argv.slice(2),
): Promise<number> {
  let values: {
    dir?: string | undefined;
    force?: boolean | undefined;
    "public-url"?: string | undefined;
    "bootstrap-admin"?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        dir: { type: "string" },
        force: { type: "boolean" },
        "public-url": { type: "string" },
        "bootstrap-admin": { type: "boolean" },
      },
    }));
  } catch {
    console.error(
      "Usage: bun scripts/install/init.ts [--dir <path>] [--force] [--public-url <url>] [--bootstrap-admin]",
    );
    return 64;
  }
  const result = await installReleaseEnv({
    targetDir: values.dir === undefined ? process.cwd() : resolve(values.dir),
    force: values.force === true,
    ...(values["public-url"] !== undefined && {
      publicUrl: values["public-url"],
    }),
  });
  if (result.status === "exists") {
    console.log(`Keeping the existing environment file: ${result.path}`);
    console.log("Run again with --force to replace it, or edit it by hand.");
  } else {
    console.log(
      result.status === "created"
        ? `Wrote ${result.path} (mode 0600) with generated local secrets.`
        : `Replaced ${result.path} (mode 0600) with generated local secrets.`,
    );
  }
  console.log("Next: docker compose build && docker compose up -d");
  console.log("Create the first administrator once (no public registration):");
  console.log(result.adminCommand);
  if (values["bootstrap-admin"] === true) {
    console.log(
      "Run the command above yourself; it reads ADMIN_BOOTSTRAP_TOKEN from .env.",
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : "Install failed");
      process.exit(1);
    });
}
