import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type postgres from "postgres";

type SqlClient = ReturnType<typeof postgres>;
type Env = Record<string, string | undefined>;
const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LABEL = "years-together-test";
const DB_RE = /^years_together_test_[a-z0-9][a-z0-9_]*$/;
const CONTAINER_RE = /^years-together-test-[a-z0-9]+$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const hex = (n: number) => randomBytes(n).toString("hex");
export function assertLoopbackAdminUrl(raw: string): URL {
  if (!URL.canParse(raw))
    throw new Error("TEST_DATABASE_URL is not a valid URL");
  const url = new URL(raw);
  const bad =
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !LOOPBACK.has(url.hostname.toLowerCase()) ||
    url.searchParams.has("host") ||
    url.searchParams.has("port");
  if (bad)
    throw new Error("Refusing non-loopback or non-Postgres TEST_DATABASE_URL");
  return url;
}
export function resolveExternalAdminUrl(env: Env): URL | null {
  const raw = env.TEST_DATABASE_URL?.trim();
  return raw ? assertLoopbackAdminUrl(raw) : null;
}
function assertName(re: RegExp, name: string, kind: string): string {
  if (!re.test(name) || name.length > 63)
    throw new Error(`Refusing non-test ${kind} name: ${JSON.stringify(name)}`);
  return name;
}
export const assertDisposableDatabaseName = (n: string) =>
  assertName(DB_RE, n, "database");
export const assertDisposableContainerName = (n: string) =>
  assertName(CONTAINER_RE, n, "container");
export const generateTestDatabaseName = () =>
  assertDisposableDatabaseName(
    `years_together_test_${Date.now().toString(36)}_${hex(8)}`,
  );
export function buildScopedDatabaseUrl(admin: URL, dbName: string): URL {
  const scoped = new URL(assertLoopbackAdminUrl(admin.toString()).toString());
  scoped.pathname = `/${assertDisposableDatabaseName(dbName)}`;
  Object.assign(scoped, { search: "", hash: "" });
  return scoped;
}
export const safeTarget = (u: URL) =>
  `${u.protocol}//${u.hostname}:${u.port || "5432"}/${decodeURIComponent(u.pathname.slice(1)) || "(none)"}`;
export function buildSuiteEnv(base: Env, scoped: URL): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base))
    if (v !== undefined && k !== "TEST_DATABASE_URL") env[k] = v;
  env.DATABASE_URL = scoped.toString();
  return env;
}
export interface Deps {
  createDatabase(admin: URL, dbName: string): Promise<void>;
  dropDatabase(admin: URL, dbName: string): Promise<void>;
  runSuite(scoped: URL): Promise<number>;
}
export async function withDisposableDatabase(
  admin: URL,
  deps: Deps,
  dbName: string = generateTestDatabaseName(),
): Promise<number> {
  const scoped = buildScopedDatabaseUrl(
    admin,
    assertDisposableDatabaseName(dbName),
  );
  console.log("Using a disposable test database");
  await deps.createDatabase(admin, dbName);
  let code = 1;
  let suiteError: unknown;
  try {
    code = await deps.runSuite(scoped);
  } catch (e) {
    suiteError = e;
  }
  try {
    await deps.dropDatabase(admin, assertDisposableDatabaseName(dbName));
  } catch (cleanupError) {
    console.error(`Failed to drop disposable test database ${dbName}`);
    if (suiteError === undefined && code === 0) throw cleanupError;
  }
  if (suiteError !== undefined) throw suiteError;
  return code;
}
type DockerRun = (args: string[]) => Promise<{ stdout: string }>;
const runDocker: DockerRun = async (args) => ({
  stdout: (
    await execFileAsync("docker", args, { timeout: 60_000 })
  ).stdout.toString(),
});
export async function cleanupDockerContainer(
  name: string,
  run: DockerRun = runDocker,
): Promise<void> {
  assertDisposableContainerName(name);
  const { stdout } = await run(["inspect", name]);
  const labels: Record<string, string> =
    JSON.parse(stdout)?.[0]?.Config?.Labels ?? {};
  if (labels[LABEL] !== "true")
    throw new Error(`Refusing to remove unlabelled container ${name}`);
  await run(["rm", "-f", name]);
}
export async function startDockerPostgres(run: DockerRun = runDocker) {
  const containerName = assertDisposableContainerName(
    `years-together-test-${hex(6)}`,
  );
  const password = hex(24);
  try {
    const cmd = `run -d --rm --name ${containerName} --label ${LABEL}=true -e POSTGRES_PASSWORD=${password} -e POSTGRES_USER=postgres -e POSTGRES_DB=postgres -p 127.0.0.1::5432 postgres:17`;
    await run(cmd.split(" ")).catch(() => {
      // The default child-process error includes the full command and password.
      throw new Error("Could not start the disposable Postgres container");
    });
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        await run(
          `exec ${containerName} pg_isready -h 127.0.0.1 -U postgres -d postgres`.split(
            " ",
          ),
        );
        break;
      } catch {
        if (Date.now() > deadline)
          throw new Error("Disposable Postgres did not become ready");
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const { stdout } = await run(["port", containerName, "5432"]);
    const bound = stdout.trim().split("\n")[0] ?? "";
    const cut = bound.lastIndexOf(":");
    const hostIp = bound.slice(0, cut);
    const hostPort = bound.slice(cut + 1);
    if (!hostPort || !LOOPBACK.has(hostIp.toLowerCase()))
      throw new Error("Disposable Postgres is not bound to loopback");
    const admin = new URL(
      `postgres://postgres:${encodeURIComponent(password)}@${hostIp}:${hostPort}/postgres`,
    );
    return {
      admin: assertLoopbackAdminUrl(admin.toString()),
      containerName,
    };
  } catch (error) {
    await cleanupDockerContainer(containerName, run).catch(() => undefined);
    throw error;
  }
}
async function withSql<T>(
  admin: URL,
  fn: (sql: SqlClient) => Promise<T>,
): Promise<T> {
  const pg = (await import("postgres")).default;
  const sql = pg(admin.toString(), { max: 1, onnotice: () => undefined });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}
const createDatabase = async (admin: URL, dbName: string) => {
  await withSql(admin, (sql) =>
    sql.unsafe(`CREATE DATABASE "${assertDisposableDatabaseName(dbName)}"`),
  );
};
const dropDatabase = (admin: URL, dbName: string) => {
  const name = assertDisposableDatabaseName(dbName);
  return withSql(admin, async (sql) => {
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${name} AND pid <> pg_backend_pid()`;
    await sql.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
  });
};
function runSuite(scoped: URL): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("bun", ["run", "test:db:suite"], {
      cwd: REPO_ROOT,
      env: buildSuiteEnv(process.env, scoped),
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}
export async function main(env: Env = process.env): Promise<number> {
  const deps: Deps = { createDatabase, dropDatabase, runSuite };
  const external = resolveExternalAdminUrl(env);
  if (external) {
    return withDisposableDatabase(external, deps);
  }
  const { admin, containerName } = await startDockerPostgres();
  try {
    return await withDisposableDatabase(admin, deps);
  } finally {
    await cleanupDockerContainer(containerName);
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(e instanceof Error ? e.message : "test-db failed");
      process.exit(1);
    });
}
