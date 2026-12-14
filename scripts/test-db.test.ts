import { expect, it, vi } from "vitest";
import {
  assertDisposableDatabaseName,
  assertLoopbackAdminUrl,
  buildScopedDatabaseUrl,
  buildSuiteEnv,
  cleanupDockerContainer,
  type Deps,
  generateTestDatabaseName,
  resolveExternalAdminUrl,
  safeTarget,
  withDisposableDatabase,
} from "./test-db";

const LOOPBACK =
  "postgres://admin:s3cret@127.0.0.1:5433/postgres?sslmode=disable#frag";
const admin = () => assertLoopbackAdminUrl(LOOPBACK);
it("accepts loopback, refuses remote/wildcard/non-postgres/malformed", () => {
  for (const raw of [
    "postgres://u:p@127.0.0.1:5432/postgres",
    "postgresql://u:p@localhost/postgres",
    "postgres://u:p@[::1]:5432/postgres",
  ])
    expect(assertLoopbackAdminUrl(raw).hostname).toBeTruthy();
  for (const raw of [
    "postgres://u:p@db.example.com:5432/postgres",
    "postgres://u:p@10.0.0.5:5432/postgres",
    "postgres://u:p@0.0.0.0:5432/postgres",
    "mysql://u:p@127.0.0.1:3306/db",
    "not-a-url",
    "postgres://u:p@127.0.0.1:5432/postgres?host=evil.example.com",
  ])
    expect(() => assertLoopbackAdminUrl(raw), raw).toThrow();
  // DATABASE_URL is never a fallback; a bad TEST_DATABASE_URL refuses.
  expect(
    resolveExternalAdminUrl({ DATABASE_URL: "postgres://u:p@127.0.0.1/db" }),
  ).toBeNull();
  expect(() =>
    resolveExternalAdminUrl({
      TEST_DATABASE_URL: "postgres://u:p@db.example.com/db",
      DATABASE_URL: "postgres://u:p@127.0.0.1/db",
    }),
  ).toThrow(/non-loopback/);
});
it("generates 100 unique valid names; refuses unsafe ones", () => {
  const names = new Set(Array.from({ length: 100 }, generateTestDatabaseName));
  expect(names.size).toBe(100);
  const [sample] = names;
  expect(assertDisposableDatabaseName(sample ?? "")).toBe(sample);
  for (const bad of [
    "postgres",
    "years_together_test_",
    'years_together_test_x"; DROP DATABASE postgres; --',
    `years_together_test_${"a".repeat(60)}`,
  ])
    expect(() => assertDisposableDatabaseName(bad), bad).toThrow(/Refusing/);
});
it("scopes the DB, strips query/hash, and never logs credentials", () => {
  const scoped = buildScopedDatabaseUrl(admin(), "years_together_test_abc123");
  expect(scoped.pathname).toBe("/years_together_test_abc123");
  expect(scoped.search + scoped.hash).toBe("");
  const shown = safeTarget(scoped);
  expect(shown).toBe("postgres://127.0.0.1:5433/years_together_test_abc123");
  expect(shown).not.toContain("s3cret");
  expect(shown).not.toContain("admin");
  const env = buildSuiteEnv(
    {
      PATH: "/usr/bin",
      TEST_DATABASE_URL: LOOPBACK,
      DATABASE_URL: "postgres://prod/db",
    },
    scoped,
  );
  expect(env.DATABASE_URL).toBe(scoped.toString());
  expect(env.TEST_DATABASE_URL).toBeUndefined();
});
function fakeDeps(overrides: Partial<Deps> = {}) {
  const calls: string[] = [];
  const deps: Deps = {
    createDatabase: vi.fn(async (_u, n) => void calls.push(`create:${n}`)),
    dropDatabase: vi.fn(async (_u, n) => void calls.push(`drop:${n}`)),
    runSuite: vi.fn(async (u) => {
      calls.push(`run:${u.pathname}`);
      return 0;
    }),
    ...overrides,
  };
  return { deps, calls };
}
it("creates, runs scoped, then drops only the generated DB", async () => {
  const { deps, calls } = fakeDeps();
  await expect(
    withDisposableDatabase(admin(), deps, "years_together_test_fixed1"),
  ).resolves.toBe(0);
  expect(calls).toEqual([
    "create:years_together_test_fixed1",
    "run:/years_together_test_fixed1",
    "drop:years_together_test_fixed1",
  ]);
});
it("drops on nonzero exit and on a thrown suite error (error propagates)", async () => {
  const a = fakeDeps();
  a.deps.runSuite = vi.fn(async () => {
    a.calls.push("run");
    return 3;
  });
  await expect(
    withDisposableDatabase(admin(), a.deps, "years_together_test_f2"),
  ).resolves.toBe(3);
  expect(a.calls).toContain("drop:years_together_test_f2");
  const boom = new Error("suite boom");
  const b = fakeDeps();
  b.deps.runSuite = vi.fn(async () => {
    throw boom;
  });
  await expect(
    withDisposableDatabase(admin(), b.deps, "years_together_test_f3"),
  ).rejects.toBe(boom);
  expect(b.calls).toContain("drop:years_together_test_f3");
  const { deps, calls } = fakeDeps();
  await expect(
    withDisposableDatabase(admin(), deps, "postgres"),
  ).rejects.toThrow(/Refusing/);
  for (const fn of [deps.createDatabase, deps.dropDatabase, deps.runSuite])
    expect(fn).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});
it("removes only label-verified generated containers", async () => {
  const seen: string[][] = [];
  const labelled = '[{"Config":{"Labels":{"years-together-test":"true"}}}]';
  const run = vi.fn(async (args: string[]) => {
    seen.push(args);
    return { stdout: args[0] === "inspect" ? labelled : "" };
  });
  await cleanupDockerContainer("years-together-test-abc123", run);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual(["rm", "-f", "years-together-test-abc123"]);
  const unlabelled = vi.fn(async () => ({ stdout: "[]" }));
  await expect(
    cleanupDockerContainer("years-together-test-abc123", unlabelled),
  ).rejects.toThrow(/Refusing/);
  expect(unlabelled).toHaveBeenCalledTimes(1);
  const never = vi.fn(async () => ({ stdout: "[]" }));
  await expect(cleanupDockerContainer("important-db", never)).rejects.toThrow(
    /Refusing/,
  );
  expect(never).not.toHaveBeenCalled();
});
