import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readRuntimeConfig } from "../packages/core/src/config";
import {
  buildLocalServices,
  LOCAL_CONFIG_FILENAME,
  renderLocalConfig,
  setupLocal,
} from "./setup-local";

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), "setup-local-"));
  dirs.push(d);
  return d;
};
afterEach(() =>
  Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  ),
);

it("gives each service only its own fields, with separate secrets", () => {
  let calls = 0;
  const services = buildLocalServices({}, () => {
    calls++;
    return randomBytes(32);
  });
  expect(calls).toBe(4);
  const { db, migrate, web, worker } = services;
  expect(Object.keys(db).sort()).toEqual([
    "APP_PASSWORD",
    "OWNER_PASSWORD",
    "POSTGRES_PASSWORD",
  ]);
  expect(Object.keys(migrate)).toEqual(["DATABASE_URL"]);
  expect(worker).toEqual(web);
  expect(web).toMatchObject({
    PUBLIC_URL: "http://localhost:3000",
    ALLOWED_ORIGINS: "http://localhost:3000",
    FILE_ROOT: "/data/attachments",
    MAX_UPLOAD_BYTES: String(50 * 1024 * 1024),
  });
  const secrets = [...Object.values(db), web.SESSION_SECRET];
  expect(new Set(secrets).size).toBe(4);
  expect(secrets.every((s) => /^[0-9a-f]{64}$/.test(s ?? ""))).toBe(true);
  expect(readRuntimeConfig(web).sessionSecret === web.SESSION_SECRET).toBe(
    true,
  );
  for (const [url, user, password] of [
    [web.DATABASE_URL, "furtherwork_app", db.APP_PASSWORD],
    [migrate.DATABASE_URL, "furtherwork_owner", db.OWNER_PASSWORD],
  ]) {
    const parsed = new URL(url ?? "");
    expect(parsed.username).toBe(user);
    expect(parsed.password === password).toBe(true);
    expect(parsed.host + parsed.pathname).toBe("db:5432/furtherwork");
  }
  const app = JSON.stringify([web, worker]);
  expect(app.includes(db.OWNER_PASSWORD ?? "")).toBe(false);
  expect(
    JSON.stringify(services).split(db.POSTGRES_PASSWORD ?? ""),
  ).toHaveLength(2);
  const rendered = JSON.parse(renderLocalConfig(services));
  expect(rendered.services.web.environment).toEqual(web);
  expect(Object.keys(rendered.services)).toEqual(Object.keys(services));
});

it("validates overrides and refuses repeated secrets", () => {
  const { web } = buildLocalServices({ PUBLIC_URL: "https://app.example.com" });
  expect(web.ALLOWED_ORIGINS).toBe("https://app.example.com");
  expect(() =>
    buildLocalServices({ PUBLIC_URL: "http://example.com" }),
  ).toThrow(/PUBLIC_URL/);
  const same = randomBytes(32);
  expect(() => buildLocalServices({}, () => same)).toThrow(/distinct/);
});

it("ignores host credentials and rejects extra lines or Compose substitutions", () => {
  const inherited = randomBytes(32).toString("hex");
  const rendered = renderLocalConfig(
    buildLocalServices({
      SESSION_SECRET: inherited,
      POSTGRES_PASSWORD: inherited,
      DATABASE_URL: `postgres://u:${inherited}@db.example.com/x`,
    }),
  );
  expect(rendered.includes(inherited)).toBe(false);
  for (const value of ["/data\nOTHER=x", "/data/$HOME", "/data # comment"]) {
    expect(() =>
      renderLocalConfig(buildLocalServices({ FILE_ROOT: value })),
    ).toThrow(/Unsafe/);
  }
});

it("creates the config once at 0600; retry, race, and pre-existing files never replaced", async () => {
  const dir = await tempDir();
  const first = await setupLocal({ env: {}, targetDir: dir });
  const created = await readFile(first.path, "utf8");
  expect(first.status).toBe("created");
  expect((await stat(first.path)).mode & 0o777).toBe(0o600);
  expect((await setupLocal({ env: {}, targetDir: dir })).status).toBe("exists");
  expect(await readFile(first.path, "utf8")).toBe(created);

  const raceDir = await tempDir();
  const results = await Promise.all(
    [1, 2, 3].map(() => setupLocal({ env: {}, targetDir: raceDir })),
  );
  expect(results.filter((r) => r.status === "created")).toHaveLength(1);
  expect((await stat(join(raceDir, LOCAL_CONFIG_FILENAME))).mode & 0o777).toBe(
    0o600,
  );

  const keepDir = await tempDir();
  await writeFile(
    join(keepDir, LOCAL_CONFIG_FILENAME),
    "PUBLIC_URL=https://keep.example.com\n",
    { mode: 0o600 },
  );
  expect((await setupLocal({ env: {}, targetDir: keepDir })).status).toBe(
    "exists",
  );
  expect(await readFile(join(keepDir, LOCAL_CONFIG_FILENAME), "utf8")).toBe(
    "PUBLIC_URL=https://keep.example.com\n",
  );
});
