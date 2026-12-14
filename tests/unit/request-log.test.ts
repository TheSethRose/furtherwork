import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GET as health } from "../../apps/web/app/api/health/route";
import { GET as ready } from "../../apps/web/app/api/ready/route";
import { withRequestLog } from "../../apps/web/server/request-log";

const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET = "SUPERSECRET-TOKEN";
let lines: string[] = [];

const entries = () =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const expectLog = (expected: object) =>
  expect(entries()[0]).toEqual({ durationMs: expect.any(Number), ...expected });
const request = (headers: Record<string, string> = {}, path = "/api/health") =>
  new Request(`http://localhost${path}?token=${SECRET}`, {
    headers: { authorization: `Bearer ${SECRET}`, ...headers },
  });
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) =>
    lines.push(a.map(String).join(" ")),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
test("valid UUID echoed; health shape kept; log excludes secrets", async () => {
  const res = await health(request({ "x-request-id": VALID_ID }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "ok", service: "web" });
  expect(res.headers.get("x-request-id")).toBe(VALID_ID);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain(SECRET);
  expectLog({
    correlationId: VALID_ID,
    route: "health",
    method: "GET",
    status: 200,
  });
});
test.each(["not-a-uuid", VALID_ID.toUpperCase(), ""])(
  "spoofed/missing x-request-id %j replaced with fresh UUID",
  async (spoofed) => {
    const res = await health(
      request(spoofed ? { "x-request-id": spoofed } : {}),
    );
    const echoed = res.headers.get("x-request-id");
    expect(echoed).toMatch(UUID);
    expect(echoed).not.toBe(spoofed);
    expect(entries()[0]?.correlationId).toBe(echoed);
    if (spoofed) expect(lines[0]).not.toContain(spoofed);
    expect(lines[0]).not.toContain(SECRET);
  },
);
test("exception logged once with fixed fields, then rethrown unchanged", async () => {
  const failure = new Error(`boom ${SECRET}`);
  const wrapped = withRequestLog("health", () => {
    throw failure;
  });
  await expect(wrapped(request({ "x-request-id": VALID_ID }))).rejects.toBe(
    failure,
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain(SECRET);
  expectLog({
    correlationId: VALID_ID,
    route: "health",
    method: "GET",
    status: 500,
    error: true,
  });
});
test("ready: minimal 503 without live DB, logs no secrets, keeps no-store", async () => {
  vi.stubEnv("PUBLIC_URL", ""); // fails config before any DB work
  vi.stubEnv("DATABASE_URL", `postgres://user:${SECRET}@db:5432/app`);
  const res = await ready(request({ "x-request-id": VALID_ID }, "/api/ready"));
  expect(res.status).toBe(503);
  expect(await res.text()).toBe("");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-request-id")).toBe(VALID_ID);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain(SECRET);
  expectLog({
    correlationId: VALID_ID,
    route: "ready",
    method: "GET",
    status: 503,
  });
});
