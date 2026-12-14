import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  apiHandler,
  apiV1Handler,
  trustedProxyOrigin,
} from "../../apps/web/server/http";
import {
  assertWritable,
  getVersionInfo,
  isMaintenanceMode,
} from "../../apps/web/server/maintenance";
import {
  generateLocalSecrets,
  releaseEnvMap,
  renderReleaseEnv,
  validateReleaseConfig,
} from "../../scripts/install/init";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
const REQUEST_ID = "550e8400-e29b-41d4-a716-446655440000";
const SESSION_SECRET = "0123456789abcdef".repeat(4);
const DATABASE_PASSWORD = "0123456789abcdef0123456789abcdef";

const runtimeEnv = (overrides: Record<string, string> = {}) => ({
  PUBLIC_URL: "http://localhost:3000",
  ALLOWED_ORIGINS: "",
  DATABASE_URL: `postgres://furtherwork:${DATABASE_PASSWORD}@db:5432/furtherwork`,
  POSTGRES_PASSWORD: DATABASE_PASSWORD,
  SESSION_SECRET,
  FILE_ROOT: "/data/attachments",
  MAX_UPLOAD_BYTES: "52428800",
  PORT: "3000",
  MAINTENANCE_MODE: "false",
  TRUST_PROXY: "false",
  ...overrides,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

beforeEach(() => {
  // The request log writes one line per request; the tests read status only.
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

/** A browser route, reachable without a database or a session. */
const route = apiHandler<Record<string, never>>("test", async () =>
  Response.json({ ok: true }),
);
const v1 = apiV1Handler<Record<string, never>>("test", async () =>
  Response.json({ ok: true }),
);
const call = (handler: typeof route, request: Request) =>
  handler(request, { params: Promise.resolve({}) });

test("maintenance mode is off unless MAINTENANCE_MODE is true or 1", () => {
  expect(isMaintenanceMode({})).toBe(false);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: "" })).toBe(false);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: "false" })).toBe(false);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: "0" })).toBe(false);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: "true" })).toBe(true);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: "1" })).toBe(true);
  expect(isMaintenanceMode({ MAINTENANCE_MODE: " TRUE " })).toBe(true);
});

test("a write during maintenance is refused with 503 and Retry-After", async () => {
  vi.stubEnv("MAINTENANCE_MODE", "true");
  const post = await call(
    route,
    new Request("http://localhost/api/tasks", { method: "POST" }),
  );
  expect(post.status).toBe(503);
  expect(post.headers.get("retry-after")).toBe("60");
  expect(await post.json()).toEqual({
    error: {
      code: "service_unavailable",
      message: expect.any(String),
      requestId: expect.any(String),
      retryable: true,
    },
  });

  const read = await call(
    route,
    new Request("http://localhost/api/tasks", { method: "GET" }),
  );
  expect(read.status).toBe(200);

  const head = await call(
    route,
    new Request("http://localhost/api/tasks", { method: "HEAD" }),
  );
  expect(head.status).toBe(200);
});

test("the v1 envelope reports the same 503, and unchanged behavior without it", async () => {
  vi.stubEnv("MAINTENANCE_MODE", "1");
  const blocked = await call(
    v1,
    new Request("http://localhost/api/v1/tasks", { method: "PATCH" }),
  );
  expect(blocked.status).toBe(503);
  expect(blocked.headers.get("retry-after")).toBe("60");
  expect(await blocked.json()).toMatchObject({
    code: "service_unavailable",
    retryable: true,
  });

  vi.stubEnv("MAINTENANCE_MODE", "");
  const allowed = await call(
    v1,
    new Request("http://localhost/api/v1/tasks", { method: "PATCH" }),
  );
  expect(allowed.status).toBe(200);
});

test("assertWritable answers writes only, with an explicit retry hint", () => {
  const enabled = { MAINTENANCE_MODE: "true" };
  expect(
    assertWritable(
      new Request("http://x/", { method: "GET" }),
      REQUEST_ID,
      enabled,
    ),
  ).toBeNull();
  expect(
    assertWritable(
      new Request("http://x/", { method: "OPTIONS" }),
      REQUEST_ID,
      enabled,
    ),
  ).toBeNull();
  const blocked = assertWritable(
    new Request("http://x/", { method: "DELETE" }),
    REQUEST_ID,
    enabled,
  );
  expect(blocked?.status).toBe(503);
  expect(blocked?.headers.get("retry-after")).toBe("60");
  expect(
    assertWritable(
      new Request("http://x/", { method: "POST" }),
      REQUEST_ID,
      {},
    ),
  ).toBeNull();
});

test("version info names the build, the protocol, and no telemetry", () => {
  const info = getVersionInfo({});
  expect(info).toEqual({
    name: "furtherwork",
    version: "0.1.0",
    protocolVersion: "1",
    supportedProtocolVersions: ["1"],
    maintenanceMode: false,
    telemetryEnabled: false,
  });
  expect(getVersionInfo({ FURTHERWORK_VERSION: "2.3.4" }).version).toBe(
    "2.3.4",
  );
  expect(getVersionInfo({ FURTHERWORK_VERSION: "not a version" }).version).toBe(
    "0.1.0",
  );
  expect(getVersionInfo({ MAINTENANCE_MODE: "true" }).maintenanceMode).toBe(
    true,
  );
});

test("trusted proxy origins are ignored unless TRUST_PROXY is true", () => {
  const env = runtimeEnv({ PUBLIC_URL: "https://further.example.com" });
  const forwarded = (headers: Record<string, string>) =>
    new Request("http://web:3000/api/x", { headers });
  const headers = {
    "x-forwarded-proto": "https",
    "x-forwarded-host": "further.example.com",
  };
  expect(trustedProxyOrigin(forwarded(headers), env)).toBeNull();
  expect(
    trustedProxyOrigin(forwarded(headers), {
      ...env,
      TRUST_PROXY: "true",
    }),
  ).toBe("https://further.example.com");
  expect(
    trustedProxyOrigin(
      forwarded({ ...headers, "x-forwarded-host": "evil.test" }),
      {
        ...env,
        TRUST_PROXY: "true",
      },
    ),
  ).toBeNull();
  expect(
    trustedProxyOrigin(forwarded(headers), {
      ...runtimeEnv(),
      TRUST_PROXY: "true",
    }),
  ).toBeNull();
});

test("generated secrets are long, distinct, and stable per call", () => {
  const first = generateLocalSecrets();
  const second = generateLocalSecrets();
  const values = Object.values(first);
  expect(values).toHaveLength(3);
  for (const value of values) {
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(value).size).toBeGreaterThan(10);
  }
  expect(new Set(values).size).toBe(3);
  expect(second.sessionSecret).not.toBe(first.sessionSecret);

  let counter = 0;
  const stubbed = generateLocalSecrets((size) => Buffer.alloc(size, ++counter));
  expect(stubbed.sessionSecret).toBe("01".repeat(32));
  expect(stubbed.postgresPassword).toBe("02".repeat(32));
  expect(stubbed.adminBootstrapToken).toBe("03".repeat(32));
});

test("release config accepts loopback HTTP and public HTTPS", () => {
  const generated = generateLocalSecrets();
  const local = validateReleaseConfig(releaseEnvMap({ secrets: generated }));
  expect(local).toEqual({ valid: true, errors: [] });

  const publicHttps = validateReleaseConfig(
    releaseEnvMap({
      secrets: generated,
      publicUrl: "https://further.example.com",
      trustProxy: true,
    }),
  );
  expect(publicHttps.valid).toBe(true);
});

test("release config refuses weak secrets and plain HTTP on a public host", () => {
  const generated = generateLocalSecrets();
  const weak = validateReleaseConfig(
    runtimeEnv({ SESSION_SECRET: "changeme", POSTGRES_PASSWORD: "changeme" }),
  );
  expect(weak.valid).toBe(false);
  expect(weak.errors.join(" ")).toContain("SESSION_SECRET");
  expect(weak.errors.join(" ")).toContain("POSTGRES_PASSWORD");

  const reused = validateReleaseConfig(
    runtimeEnv({ SESSION_SECRET: DATABASE_PASSWORD }),
  );
  expect(reused.valid).toBe(false);

  const publicHttp = validateReleaseConfig(
    releaseEnvMap({
      secrets: generated,
      publicUrl: "http://further.example.com",
    }),
  );
  expect(publicHttp.valid).toBe(false);
  expect(publicHttp.errors.join(" ")).toContain("PUBLIC_URL");

  const missingRoot = validateReleaseConfig(runtimeEnv({ FILE_ROOT: "" }));
  expect(missingRoot.valid).toBe(false);
});

test("the rendered env keeps its secrets out of the visible header and is 0600-worthy", () => {
  const secrets = generateLocalSecrets();
  const text = renderReleaseEnv({ secrets });
  expect(text).toContain(`SESSION_SECRET=${secrets.sessionSecret}`);
  expect(text).toContain("MAINTENANCE_MODE=false");
  expect(text).toContain("TRUST_PROXY=false");
  expect(text).toContain("PUBLIC_URL=http://localhost:3000");
  expect(text).not.toContain("changeme");
  for (const line of text.split("\n").filter((each) => each.includes("="))) {
    expect(line).toMatch(/^[A-Z_]+=[^\s#"'$]+$/);
  }
  expect(() =>
    renderReleaseEnv({ secrets, publicUrl: "http://x/?a=$HOME" }),
  ).toThrow();
});

test("the image runs as a non-root user with telemetry disabled", () => {
  const dockerfile = read("Dockerfile");
  expect(dockerfile).toMatch(/^USER 10001:10001$/m);
  expect(dockerfile).toContain("NEXT_TELEMETRY_DISABLED=1");
  expect(dockerfile).toContain("HEALTHCHECK");
  for (const command of [
    "web",
    "worker",
    "migrate",
    "bootstrap-admin",
    "check-storage",
    "diagnostics",
  ]) {
    expect(read("deploy/release/entrypoint.sh")).toContain(`${command})`);
  }
});

test("Compose pins postgres, keeps the database internal, and gates startup", () => {
  const compose = read("compose.yaml");
  expect(compose).toContain("postgres:17.5-alpine");
  expect(compose).toMatch(/internal: true/);
  expect(compose).toContain("no-new-privileges:true");
  expect(compose).toContain('NEXT_TELEMETRY_DISABLED: "1"');
  expect(compose).toContain("condition: service_completed_successfully");
  expect(compose).toMatch(/127\.0\.0\.1:\$\{PORT:-3000\}:3000/);
  expect(compose).toMatch(/MAINTENANCE_MODE: \$\{MAINTENANCE_MODE:-false\}/);
  expect(compose).toMatch(/TRUST_PROXY: \$\{TRUST_PROXY:-false\}/);
  expect(compose).toContain("pg_data:");
  expect(compose).toContain("file_data:");
  // The database is never published: only web binds a host port, to loopback.
  expect(compose.match(/ports:/g)).toHaveLength(1);
});
