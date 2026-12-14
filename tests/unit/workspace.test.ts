import { readFile } from "node:fs/promises";
import { getHealth } from "@furtherwork/client";
import { healthSchema } from "@furtherwork/contracts";
import { createHealth } from "@furtherwork/core";
import { readDatabaseUrl } from "@furtherwork/db";
import { getServerHealth } from "@furtherwork/mcp";
import { getWorkerHealth } from "@furtherwork/worker";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([
  ["apps/web", "@furtherwork/web"],
  ["apps/worker", "@furtherwork/worker"],
  ["apps/mcp", "@furtherwork/mcp"],
  ["packages/core", "@furtherwork/core"],
  ["packages/contracts", "@furtherwork/contracts"],
  ["packages/db", "@furtherwork/db"],
  ["packages/client", "@furtherwork/client"],
])("%s is the workspace %s", async (path, name) => {
  const manifest = JSON.parse(await readFile(`${path}/package.json`, "utf8"));
  expect(manifest.name).toBe(name);
});

test("core and worker health satisfy the contract", () => {
  expect(healthSchema.parse(createHealth("web")).service).toBe("web");
  expect(healthSchema.parse(getWorkerHealth()).service).toBe("worker");
});

test("client and mcp read server health", async () => {
  const fetchMock = vi.fn(async () => Response.json(createHealth("web")));
  vi.stubGlobal("fetch", fetchMock);

  const expected = { status: "ok", service: "web" };
  expect(await getHealth("http://localhost:3000")).toEqual(expected);
  expect(await getServerHealth("http://localhost:3000")).toEqual(expected);
  expect(fetchMock).toHaveBeenCalledWith(
    new URL("http://localhost:3000/api/health"),
  );
});

test("client rejects a response outside the contract", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ status: "broken" }));
  await expect(getHealth("http://localhost:3000")).rejects.toThrow();
});

test("database URL errors do not reveal the value", () => {
  const url = "postgres://user:hunter2@localhost:5432/app";
  expect(readDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  expect(() => readDatabaseUrl({})).toThrow("DATABASE_URL must be set");
  expect(() =>
    readDatabaseUrl({ DATABASE_URL: "mysql://user:hunter2@localhost/app" }),
  ).toThrow(/^(?!.*hunter2).*$/s);
});
