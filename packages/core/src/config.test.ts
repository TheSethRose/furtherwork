import { expect, it } from "vitest";
import { DEFAULT_MAX_UPLOAD_BYTES, readRuntimeConfig } from "./config";

const base = {
  PUBLIC_URL: "http://localhost:3000",
  DATABASE_URL: "postgres://u:p@db:5432/furtherwork",
  FILE_ROOT: "/data/attachments",
  SESSION_SECRET: "s3cret-value-that-is-long-enough-0123456789",
};
const bad = (patch: object, re: RegExp) =>
  expect(() => readRuntimeConfig({ ...base, ...patch })).toThrow(re);
const badList = (key: string, vals: unknown[], re: RegExp) => {
  for (const v of vals) bad({ [key]: v }, re);
};

it("valid defaults, deduped origins, loopback http and https rules", () => {
  const cfg = readRuntimeConfig(base);
  expect(cfg.allowedOrigins).toEqual(["http://localhost:3000"]);
  expect(cfg.maxUploadBytes).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  const custom = readRuntimeConfig({
    ...base,
    PUBLIC_URL: "https://app.example.com/",
    ALLOWED_ORIGINS:
      "https://app.example.com, https://a.example.com, https://app.example.com",
    MAX_UPLOAD_BYTES: "1024",
  });
  expect(custom.publicUrl).toBe("https://app.example.com");
  expect(custom.allowedOrigins).toEqual([
    "https://app.example.com",
    "https://a.example.com",
  ]);
  for (const ok of ["http://127.0.0.1:3000", "http://[::1]:3000"])
    expect(readRuntimeConfig({ ...base, PUBLIC_URL: ok }).publicUrl).toBe(
      new URL(ok).origin,
    );
});

it("rejects bad PUBLIC_URL and ALLOWED_ORIGINS", () => {
  badList(
    "PUBLIC_URL",
    [
      "http://example.com",
      "https://x.com/p?q=1",
      "https://u:p@x.com",
      undefined,
    ],
    /PUBLIC_URL/,
  );
  badList(
    "ALLOWED_ORIGINS",
    ["*", "https://*.x.com", "https://x.com,", "http://x.com"],
    /ALLOWED_ORIGINS/,
  );
});

it("rejects bad DATABASE_URL, FILE_ROOT, SESSION_SECRET, MAX_UPLOAD_BYTES", () => {
  badList(
    "DATABASE_URL",
    [
      "mysql://u:p@db/app",
      "postgres://db/app",
      "postgres://u:p@db/",
      "postgres://u:p@db/app?host=e.com",
    ],
    /DATABASE_URL/,
  );
  badList("FILE_ROOT", ["relative/path", ""], /FILE_ROOT/);
  badList(
    "SESSION_SECRET",
    ["short", "a".repeat(40), "changeme-but-longer-than-32-chars!!"],
    /SESSION_SECRET/,
  );
  badList(
    "MAX_UPLOAD_BYTES",
    ["0", "1.5", "9007199254740992"],
    /MAX_UPLOAD_BYTES/,
  );
  expect(
    readRuntimeConfig({ ...base, MAX_UPLOAD_BYTES: "9007199254740991" })
      .maxUploadBytes,
  ).toBe(Number.MAX_SAFE_INTEGER);
});

it("errors never include secret or URL values", () => {
  const grab = (patch: object) => {
    try {
      readRuntimeConfig({ ...base, ...patch });
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  expect(
    grab({ DATABASE_URL: "postgres://u:topsecretpw@db/app?host=evil" }),
  ).not.toContain("topsecretpw");
  expect(grab({ SESSION_SECRET: "tiny-leak-check" })).not.toContain(
    "tiny-leak-check",
  );
});
