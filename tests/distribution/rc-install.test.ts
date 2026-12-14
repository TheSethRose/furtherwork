import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildReleaseCandidate } from "../../scripts/release/build-rc";
import {
  type VerifyReport,
  verifyReleaseCandidate,
} from "../../scripts/release/verify-rc";

/**
 * Distribution check for the self-hosted candidate (TODO 21.04, 21.06, 21.07):
 * build one candidate end to end, verify it offline, prove tampering is caught,
 * and prove the source archive installs from nothing but its own files.
 */

const execFileAsync = promisify(execFile);
const VERSION = "0.1.1";
const SOURCE_ARCHIVE = `furtherwork-${VERSION}-source.tar.gz`;

let workDir: string;
let candidateDir: string;
let report: VerifyReport;

async function listAllFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(join(dir, entry.name), path);
      else if (entry.isFile()) files.push(path);
    }
  };
  await visit(root, "");
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "furtherwork-rc-"));
  candidateDir = join(workDir, "candidate");
  const built = await buildReleaseCandidate({
    outDir: candidateDir,
    version: VERSION,
    sign: true,
  });
  expect(built.signaturePath).not.toBeNull();
  report = await verifyReleaseCandidate(candidateDir);
}, 300_000);

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test("a signed candidate passes every offline check", () => {
  expect(report.ok).toBe(true);
  expect(report.version).toBe(VERSION);
  expect(report.errors).toEqual([]);
  expect(report.checks.map((check) => check.name)).toEqual([
    "checksums",
    "signature",
    "example-bundle",
    "artifacts",
  ]);
  for (const check of report.checks) {
    expect(check.ok, check.name).toBe(true);
  }
  expect(report.checks[1]?.detail).toContain("Ed25519");
  expect(report.exampleBundle?.valid).toBe(true);
  expect(report.exampleBundle?.entryCount).toBeGreaterThan(0);
});

test("the standalone validator accepts the example bundle", async () => {
  // Physical paths: the validator's entry guard compares argv[1] with
  // import.meta.url, and macOS /var is a symlink to /private/var.
  const { stdout } = await execFileAsync(
    process.env.FURTHERWORK_NODE ?? "node",
    [
      realpathSync(
        join(candidateDir, `furtherwork-bundle-validate-${VERSION}.js`),
      ),
      realpathSync(join(candidateDir, "example-bundle")),
    ],
    { cwd: realpathSync(candidateDir) },
  );
  const parsed = JSON.parse(stdout) as {
    valid: boolean;
    formatVersion: number;
  };
  expect(parsed.valid).toBe(true);
  expect(parsed.formatVersion).toBe(1);
});

test("a tampered file is caught instead of trusted", async () => {
  const tampered = join(workDir, "tampered");
  await cp(candidateDir, tampered, { recursive: true });
  await execFileAsync("sh", [
    "-c",
    `printf 'tampered\\n' >> "${join(tampered, "compose.yaml")}"`,
  ]);
  const tamperedReport = await verifyReleaseCandidate(tampered);
  expect(tamperedReport.ok).toBe(false);
  expect(tamperedReport.errors.join("\n")).toContain("compose.yaml");
  expect(tamperedReport.checks[0]?.ok).toBe(false);
});

test("an extra unlisted file is rejected", async () => {
  const extra = join(workDir, "extra");
  await cp(candidateDir, extra, { recursive: true });
  await execFileAsync("sh", [
    "-c",
    `printf 'x\\n' > "${join(extra, "planted.txt")}"`,
  ]);
  const extraReport = await verifyReleaseCandidate(extra);
  expect(extraReport.ok).toBe(false);
  expect(extraReport.errors.join("\n")).toContain("planted.txt");
});

test("the source archive installs from its own files only", async () => {
  const extracted = join(workDir, "source-extract");
  await execFileAsync("mkdir", ["-p", extracted]);
  await execFileAsync("tar", [
    "-xzf",
    join(candidateDir, SOURCE_ARCHIVE),
    "-C",
    extracted,
  ]);
  for (const name of [
    "package.json",
    "compose.yaml",
    "Dockerfile",
    "README.md",
    "AGENTS.md",
    "bun.lock",
    "scripts/release/build-rc.ts",
  ]) {
    const info = await stat(join(extracted, name));
    expect(info.size, name).toBeGreaterThan(0);
  }
  const files = await listAllFiles(extracted);
  const leaked = files.filter((path) => {
    const name = path.split("/").pop() ?? "";
    const secretEnv = name === ".env" || /^\.env\./.test(name);
    const secretEnvAllowed = name === ".env.example";
    return (secretEnv && !secretEnvAllowed) || /\.(pem|key)$/i.test(name);
  });
  expect(leaked).toEqual([]);
  expect(files.some((path) => path.startsWith("node_modules/"))).toBe(false);
  expect(files.some((path) => path.startsWith(".git/"))).toBe(false);
  expect(files.some((path) => path.startsWith("test-results/"))).toBe(false);
});
