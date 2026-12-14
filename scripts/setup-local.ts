import { randomBytes as cryptoRandomBytes } from "node:crypto";
import { link, mkdir, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  readRuntimeConfig,
} from "../packages/core/src/config";

type Env = Record<string, string | undefined>;
type RandomBytes = (size: number) => Buffer;
export const LOCAL_CONFIG_FILENAME = ".env.services.json";
const SECRET_BYTES = 32;

export interface SetupLocalOptions {
  env?: Env;
  targetDir?: string;
  randomBytes?: RandomBytes;
}
export interface SetupLocalResult {
  status: "created" | "exists";
  path: string;
}

/** Each Compose service's environment, holding only what that service reads. */
export type LocalServices = Record<
  "db" | "migrate" | "web" | "worker",
  Record<string, string>
>;

const databaseUrl = (role: string, password: string) =>
  `postgres://${role}:${password}@db:5432/furtherwork`;

/** Per-service values with separate random secrets, validated before anything is written. */
export function buildLocalServices(
  env: Env = process.env,
  randomBytes: RandomBytes = cryptoRandomBytes,
): LocalServices {
  const secret = () => randomBytes(SECRET_BYTES).toString("hex");
  const sessionSecret = secret();
  const adminPassword = secret();
  const ownerPassword = secret();
  const appPassword = secret();
  if (
    new Set([sessionSecret, adminPassword, ownerPassword, appPassword]).size < 4
  )
    throw new Error("Could not generate distinct local secrets");
  const publicUrl = env.PUBLIC_URL?.trim() || "http://localhost:3000";
  const app = {
    PUBLIC_URL: publicUrl,
    ALLOWED_ORIGINS: env.ALLOWED_ORIGINS?.trim() || publicUrl,
    DATABASE_URL: databaseUrl("furtherwork_app", appPassword),
    FILE_ROOT: env.FILE_ROOT?.trim() || "/data/attachments",
    SESSION_SECRET: sessionSecret,
    MAX_UPLOAD_BYTES:
      env.MAX_UPLOAD_BYTES?.trim() || String(DEFAULT_MAX_UPLOAD_BYTES),
  };
  readRuntimeConfig(app);
  return {
    db: {
      POSTGRES_PASSWORD: adminPassword,
      OWNER_PASSWORD: ownerPassword,
      APP_PASSWORD: appPassword,
    },
    migrate: { DATABASE_URL: databaseUrl("furtherwork_owner", ownerPassword) },
    web: app,
    // The worker shares web's startup validation, which requires every field.
    worker: { ...app },
  };
}

/** A Compose file (JSON is valid YAML) that compose.yaml extends service by service. */
export function renderLocalConfig(services: LocalServices): string {
  for (const environment of Object.values(services)) {
    for (const [key, value] of Object.entries(environment)) {
      if (!/^[A-Z_]+$/.test(key) || /[\r\n$#'"]/.test(value)) {
        throw new Error("Unsafe character in local configuration");
      }
    }
  }
  const entries = Object.entries(services).map(([name, environment]) => [
    name,
    { environment },
  ]);
  return `${JSON.stringify({ services: Object.fromEntries(entries) }, null, 2)}\n`;
}

/** One-time deploy/local/.env.services.json generation: atomic link(2) publish (0600, same dir), never replaces. Concurrent writers: one created, rest exist. */
export async function setupLocal(
  options: SetupLocalOptions = {},
): Promise<SetupLocalResult> {
  const targetDir =
    options.targetDir ??
    join(fileURLToPath(new URL("..", import.meta.url)), "deploy", "local");
  const targetPath = join(targetDir, LOCAL_CONFIG_FILENAME);
  const content = renderLocalConfig(
    buildLocalServices(
      options.env ?? process.env,
      options.randomBytes ?? cryptoRandomBytes,
    ),
  );
  await mkdir(targetDir, { recursive: true, mode: 0o700 }).catch(() => {
    throw new Error("Could not create the local deploy directory");
  });
  const tempPath = join(
    targetDir,
    `${LOCAL_CONFIG_FILENAME}.tmp-${process.pid}-${cryptoRandomBytes(8).toString("hex")}`,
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
    try {
      await link(tempPath, targetPath);
    } catch (e) {
      if ((e as { code?: unknown })?.code === "EEXIST")
        return { status: "exists", path: targetPath };
      throw new Error("Could not publish the local config file");
    }
    return { status: "created", path: targetPath };
  } catch (e) {
    if (
      e instanceof Error &&
      e.message === "Could not publish the local config file"
    )
      throw e;
    throw new Error("Could not write the local config file");
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

export async function main(env: Env = process.env): Promise<number> {
  const r = await setupLocal({ env });
  console.log(
    r.status === "created"
      ? `Created ${r.path}`
      : `Local config already exists, leaving it unchanged: ${r.path}`,
  );
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(e instanceof Error ? e.message : "setup-local failed");
      process.exit(1);
    });
}
