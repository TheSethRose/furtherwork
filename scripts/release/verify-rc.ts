import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECKSUMS_FILE,
  EXAMPLE_BUNDLE_DIR,
  PUBLIC_KEY_FILE,
  SIGNATURE_FILE,
  UNCHECKSUMMED_FILES,
} from "./build-rc";

/**
 * Offline release candidate verifier (TODO 21.04, 21.06, 21.07).
 *
 *   bun scripts/release/verify-rc.ts <rc-dir>
 *
 * Recomputes every SHA-256 in SHA256SUMS.txt, rejects files that are listed
 * but missing and files on disk that are not listed, checks the local Ed25519
 * signature when present, runs the candidate's own standalone bundle validator
 * on `example-bundle`, and confirms the required artifacts exist and are not
 * empty. It reads only the candidate directory: no network, no database.
 */

const REQUIRED_ROOT_FILES = [
  "compose.yaml",
  "Dockerfile",
  "RELEASE_NOTES.md",
  "dependency-inventory.json",
] as const;
const VALIDATOR_NAME = /^furtherwork-bundle-validate-.+\.js$/;
const MCP_NAME = /^furtherwork-mcp-.+\.js$/;
const CLIENT_NAME = /^furtherwork-client-.+\.js$/;
const SOURCE_NAME = /^furtherwork-.+-source\.tar\.gz$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface ValidatorReport {
  valid?: boolean;
  formatVersion?: number;
  summary?: { entryCount?: number };
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyReport {
  ok: boolean;
  rcDir: string;
  version: string | null;
  checks: VerifyCheck[];
  errors: string[];
  exampleBundle: {
    valid: boolean;
    formatVersion: number | null;
    entryCount: number | null;
  } | null;
}

class VerifyError extends Error {}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A checksum entry may only name a relative path inside the candidate. */
function safeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\"))
    return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}

interface ParsedSum {
  path: string;
  sha256: string;
}

function parseChecksums(text: string): ParsedSum[] {
  const sums: ParsedSum[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match?.[1] || !match[2])
      throw new VerifyError(`SHA256SUMS.txt line ${index + 1} is malformed`);
    sums.push({ sha256: match[1], path: match[2] });
  }
  if (sums.length === 0) throw new VerifyError("SHA256SUMS.txt is empty");
  return sums;
}

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(join(dir, entry.name), path);
        continue;
      }
      if (entry.isFile()) files.push(path);
    }
  };
  await visit(root, "");
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function verifyChecksums(
  rcDir: string,
  errors: string[],
): Promise<VerifyCheck> {
  const checksumsPath = join(rcDir, CHECKSUMS_FILE);
  const text = await readFile(checksumsPath, "utf8").catch(() => null);
  if (text === null)
    return {
      name: "checksums",
      ok: false,
      detail: `${CHECKSUMS_FILE} is missing`,
    };
  let sums: ParsedSum[];
  try {
    sums = parseChecksums(text);
  } catch (error) {
    errors.push(
      error instanceof Error ? error.message : "Checksums unreadable",
    );
    return { name: "checksums", ok: false, detail: "Checksums are malformed" };
  }
  const listed = new Set<string>();
  const mismatches: string[] = [];
  for (const sum of sums) {
    if (!safeRelativePath(sum.path)) {
      mismatches.push(`${sum.path}: path escapes the candidate`);
      continue;
    }
    if (listed.has(sum.path)) {
      mismatches.push(`${sum.path}: listed more than once`);
      continue;
    }
    listed.add(sum.path);
    const bytes = await readFile(join(rcDir, ...sum.path.split("/"))).catch(
      () => null,
    );
    if (bytes === null) {
      mismatches.push(`${sum.path}: listed but missing`);
      continue;
    }
    const digest = sha256(bytes);
    if (digest !== sum.sha256)
      mismatches.push(
        `${sum.path}: expected ${sum.sha256.slice(0, 12)}…, found ${digest.slice(0, 12)}…`,
      );
  }
  for (const path of await listFiles(rcDir)) {
    if (UNCHECKSUMMED_FILES.has(path)) continue;
    if (!listed.has(path)) mismatches.push(`${path}: on disk but not listed`);
  }
  for (const mismatch of mismatches) errors.push(`checksum: ${mismatch}`);
  return {
    name: "checksums",
    ok: mismatches.length === 0,
    detail:
      mismatches.length === 0
        ? `${sums.length} files match their SHA-256`
        : `${mismatches.length} checksum problem(s)`,
  };
}

async function verifySignature(
  rcDir: string,
  errors: string[],
): Promise<VerifyCheck> {
  const signaturePath = join(rcDir, SIGNATURE_FILE);
  const publicKeyPath = join(rcDir, PUBLIC_KEY_FILE);
  const signatureBytes = await readFile(signaturePath).catch(() => null);
  const publicKeyPem = await readFile(publicKeyPath, "utf8").catch(() => null);
  if (signatureBytes === null) {
    if (publicKeyPem !== null) {
      errors.push(`signature: ${SIGNATURE_FILE} is missing`);
      return {
        name: "signature",
        ok: false,
        detail: "Public key present without a signature",
      };
    }
    return {
      name: "signature",
      ok: true,
      detail: "No signature present; skipped",
    };
  }
  if (publicKeyPem === null) {
    errors.push(`signature: ${PUBLIC_KEY_FILE} is missing`);
    return {
      name: "signature",
      ok: false,
      detail: "Signature present without a public key",
    };
  }
  let ok = false;
  try {
    const key = createPublicKey(publicKeyPem);
    const message = await readFile(join(rcDir, CHECKSUMS_FILE));
    ok = verify(
      null,
      message,
      key,
      Buffer.from(signatureBytes.toString("utf8").trim(), "base64"),
    );
  } catch (error) {
    errors.push(
      `signature: ${error instanceof Error ? error.message : "invalid key"}`,
    );
    return { name: "signature", ok: false, detail: "Signature is unreadable" };
  }
  if (!ok) errors.push("signature: does not match SHA256SUMS.txt");
  return {
    name: "signature",
    ok,
    detail: ok
      ? `Ed25519 signature over ${CHECKSUMS_FILE} is valid`
      : "Signature does not match",
  };
}

async function verifyExampleBundle(
  rcDir: string,
  files: string[],
  errors: string[],
): Promise<{ check: VerifyCheck; result: VerifyReport["exampleBundle"] }> {
  const validator = files.find((path) => VALIDATOR_NAME.test(path));
  const bundle = join(rcDir, EXAMPLE_BUNDLE_DIR);
  if (!validator) {
    errors.push(
      "example bundle: no standalone bundle validator in the candidate",
    );
    return {
      check: {
        name: "example-bundle",
        ok: false,
        detail: "Standalone validator is missing",
      },
      result: null,
    };
  }
  if (!(await stat(bundle).catch(() => null))?.isDirectory()) {
    errors.push("example bundle: directory is missing");
    return {
      check: {
        name: "example-bundle",
        ok: false,
        detail: "Example bundle directory is missing",
      },
      result: null,
    };
  }
  // Physical paths: the validator compares argv[1] with import.meta.url, and
  // on macOS /tmp and /var are symbolic links to /private, so a logical path
  // would not match the URL the runtime reports.
  const physical = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const run = spawnSync(
    process.env.FURTHERWORK_NODE ?? "node",
    [physical(join(rcDir, validator)), physical(bundle)],
    { cwd: physical(rcDir), encoding: "utf8", timeout: 120_000 },
  );
  if (run.error)
    errors.push(`example bundle: validator did not run: ${run.error.message}`);
  let parsed: ValidatorReport | null = null;
  try {
    parsed = JSON.parse(run.stdout ?? "") as ValidatorReport;
  } catch {
    parsed = null;
  }
  const valid = run.status === 0 && parsed?.valid === true;
  if (!valid) {
    const reason =
      (run.stderr ?? "").trim() || `exit status ${run.status ?? "unknown"}`;
    errors.push(`example bundle: validator reported ${reason.slice(0, 500)}`);
  }
  return {
    check: {
      name: "example-bundle",
      ok: valid,
      detail: valid
        ? `Standalone validator accepted ${EXAMPLE_BUNDLE_DIR}`
        : "Standalone validator rejected the example bundle",
    },
    result: parsed
      ? {
          valid: parsed.valid === true,
          formatVersion: parsed.formatVersion ?? null,
          entryCount: parsed.summary?.entryCount ?? null,
        }
      : null,
  };
}

async function verifyArtifacts(
  rcDir: string,
  files: string[],
  errors: string[],
): Promise<VerifyCheck> {
  const missing: string[] = [];
  for (const name of REQUIRED_ROOT_FILES) {
    const info = await stat(join(rcDir, name)).catch(() => null);
    if (!info?.isFile() || info.size === 0) missing.push(name);
  }
  for (const [label, pattern] of [
    ["MCP adapter", MCP_NAME],
    ["client", CLIENT_NAME],
    ["source archive", SOURCE_NAME],
  ] as const) {
    const found = files.filter((path) => pattern.test(path));
    if (found.length === 0) {
      missing.push(`${label} bundle`);
      continue;
    }
    for (const path of found) {
      const info = await stat(join(rcDir, path)).catch(() => null);
      if (!info?.isFile() || info.size === 0) missing.push(path);
    }
  }
  for (const path of missing)
    errors.push(`artifacts: ${path} is missing or empty`);
  return {
    name: "artifacts",
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? "Required artifacts exist and are non-empty"
        : `${missing.length} required artifact(s) missing or empty`,
  };
}

async function readVersion(rcDir: string): Promise<string | null> {
  const text = await readFile(
    join(rcDir, "dependency-inventory.json"),
    "utf8",
  ).catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { release?: { version?: unknown } };
    const version = parsed.release?.version;
    return typeof version === "string" && SEMVER.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** Verifies one candidate directory and never modifies it. */
export async function verifyReleaseCandidate(
  rcDir: string,
): Promise<VerifyReport> {
  const dir = resolve(rcDir);
  const errors: string[] = [];
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory())
    return {
      ok: false,
      rcDir: dir,
      version: null,
      checks: [
        { name: "directory", ok: false, detail: `${dir} is not a directory` },
      ],
      errors: [`${dir} is not a directory`],
      exampleBundle: null,
    };
  const files = await listFiles(dir);
  const checks: VerifyCheck[] = [
    await verifyChecksums(dir, errors),
    await verifySignature(dir, errors),
  ];
  const bundle = await verifyExampleBundle(dir, files, errors);
  checks.push(bundle.check, await verifyArtifacts(dir, files, errors));
  const version = await readVersion(dir);
  if (version === null)
    errors.push("version: dependency-inventory.json has no release.version");
  return {
    ok: checks.every((check) => check.ok) && errors.length === 0,
    rcDir: dir,
    version,
    checks,
    errors,
    exampleBundle: bundle.result,
  };
}

const USAGE = [
  "Usage: bun scripts/release/verify-rc.ts <rc-dir>",
  "",
  "Verifies a local release candidate offline and prints a JSON report.",
  "Exits 0 only when every check passes.",
].join("\n");

export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(USAGE);
    return 0;
  }
  if (args.length !== 1 || !args[0]) {
    console.error(USAGE);
    return 1;
  }
  const report = await verifyReleaseCandidate(args[0]);
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch(() => {
      console.error("Candidate verification failed to run");
      process.exit(1);
    });
}
