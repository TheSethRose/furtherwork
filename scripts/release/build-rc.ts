import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  bundleManifestSchema,
  recordRevisionSchema,
} from "@furtherwork/contracts";
import {
  BUNDLE_ATTACHMENTS_FILE,
  BUNDLE_INTEGRITY_FILE,
  BUNDLE_LINKS_FILE,
  BUNDLE_MANIFEST_FILE,
  BUNDLE_PROJECT_FILE,
  BUNDLE_REVIEWS_FILE,
  bundleRevisionPath,
  canonicalJson,
  sha256Hex,
  validateBundleDirectory,
} from "../../packages/core/src/bundles/validate";

/**
 * Deterministic release candidate builder (TODO 21.03, 21.04).
 *
 *   bun scripts/release/build-rc.ts --out <dir> --version <semver> [--sign]
 *
 * Builds one candidate directory from the current workspace revision: clean
 * source archive, Compose and proxy files, standalone MCP adapter, client and
 * offline bundle validator, a known-good example bundle, dependency inventory,
 * release notes, and SHA-256 checksums. It never publishes, pushes, tags, or
 * talks to a registry. `--sign` adds a local Ed25519 signature for testing the
 * verification path; the private key stays inside the candidate.
 */

export const DEFAULT_VERSION = "0.1.0";
export const DEFAULT_OUT_DIR = join("dist", "release-candidate");
export const CHECKSUMS_FILE = "SHA256SUMS.txt";
export const SIGNATURE_FILE = "SHA256SUMS.txt.sig";
export const PUBLIC_KEY_FILE = "local-signing.pub";
export const LOCAL_VERIFY_DIR = "local-verify";
export const PRIVATE_KEY_FILE = join(LOCAL_VERIFY_DIR, "local-signing.key.pem");
export const EXAMPLE_BUNDLE_DIR = "example-bundle";
/** Files the verifier never expects in the checksum list. */
export const UNCHECKSUMMED_FILES: ReadonlySet<string> = new Set([
  CHECKSUMS_FILE,
  SIGNATURE_FILE,
]);

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FIXED_TIME = "2026-01-01T00:00:00Z";
const TAR_MTIME = 1_700_000_000;
const TAR_MODE_FILE = 0o644;
const TAR_MODE_DIR = 0o755;
const TAR_BLOCK = 512;
const EXCLUDED_DIRS = new Set([
  ".git",
  ".next",
  ".turbo",
  "dist",
  "node_modules",
  "test-results",
]);
const EXCLUDED_FILES = new Set([".DS_Store", ".env", ".env.local"]);

const EXAMPLE = {
  originId: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  actorId: "33333333-3333-4333-8333-333333333333",
  recordId: "44444444-4444-4444-8444-444444444444",
  revisionId: "55555555-5555-4555-8555-555555555555",
  operationId: "66666666-6666-4666-8666-666666666666",
  bundleId: "77777777-7777-4777-8777-777777777777",
};

export interface SigningKeys {
  privateKeyPem: string;
  publicKeyPem: string;
}

export interface BuildReleaseCandidateOptions {
  /** Destination directory. Removed first so a stale file cannot survive. */
  outDir?: string | undefined;
  /** SemVer application version, for example `0.1.0`. */
  version?: string | undefined;
  /** Write local Ed25519 key material, signature, and public key. */
  sign?: boolean | undefined;
  /** Reuse an existing keypair instead of generating an ephemeral one. */
  signing?: SigningKeys | undefined;
  /** Workspace root to build from. */
  sourceRoot?: string | undefined;
  /** Overrides the detected revision string in the notes and inventory. */
  revision?: string | undefined;
}

export interface ReleaseCandidate {
  dir: string;
  version: string;
  revision: string;
  /** Candidate-relative paths, sorted, excluding the checksum file itself. */
  files: string[];
  checksumsPath: string;
  signaturePath: string | null;
}

class UsageError extends Error {}

/** Bun when running under Bun, the PATH lookup when running under Node. */
function bunBinary(): string {
  return process.versions.bun ? process.execPath : "bun";
}

interface JsoncApi {
  JSONC?: { parse(input: string): unknown };
}

/** bun.lock is JSONC; Bun parses it, plain Node needs the commas removed. */
function parseLockfile(text: string): {
  lockfileVersion?: number;
  packages?: Record<string, unknown[]>;
} {
  const runtime = globalThis as unknown as { Bun?: JsoncApi };
  if (runtime.Bun?.JSONC) return runtime.Bun.JSONC.parse(text) as never;
  try {
    return JSON.parse(text) as never;
  } catch {
    return JSON.parse(text.replace(/,\s*([}\]])/g, "$1")) as never;
  }
}

function semver(value: string): string {
  if (!SEMVER.test(value))
    throw new UsageError(`Not a SemVer version: ${value}`);
  return value;
}

interface WalkedFile {
  /** Path relative to the workspace root, with forward slashes. */
  path: string;
  absolute: string;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

async function walkSource(
  root: string,
  excluded: ReadonlySet<string>,
): Promise<WalkedFile[]> {
  const files: WalkedFile[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of [...entries].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const absolute = join(dir, entry.name);
      const path = toPosix(relative(root, absolute));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        if (excluded.has(path)) continue;
        await visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (EXCLUDED_FILES.has(entry.name)) continue;
      if (/^\.env\./.test(entry.name) && entry.name !== ".env.example")
        continue;
      if (/\.(pem|key)$/i.test(entry.name)) continue;
      if (excluded.has(path)) continue;
      files.push({ path, absolute });
    }
  };
  await visit(root);
  return files;
}

function tarOctal(
  buffer: Buffer,
  offset: number,
  length: number,
  value: number,
) {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer.writeUInt8(0, offset + length - 1);
}

interface TarRecord {
  path: string;
  type: "file" | "dir";
  bytes: Buffer;
  mode: number;
}

function tarHeader(record: TarRecord): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  const name = record.type === "dir" ? `${record.path}/` : record.path;
  let shortName = name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut < 1 || Buffer.byteLength(name.slice(0, cut)) > 155)
      throw new Error(`Archive path is too long: ${record.path}`);
    prefix = name.slice(0, cut);
    shortName = name.slice(cut + 1);
  }
  header.write(shortName, 0, 100, "utf8");
  tarOctal(header, 100, 8, record.mode);
  tarOctal(header, 108, 8, 0);
  tarOctal(header, 116, 8, 0);
  tarOctal(header, 124, 12, record.bytes.byteLength);
  tarOctal(header, 136, 12, TAR_MTIME);
  header.fill(0x20, 148, 156);
  header.write(record.type === "dir" ? "5" : "0", 156, 1, "ascii");
  header.write("ustar", 257, 5, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** A reproducible tar+gzip archive: fixed metadata, sorted entries. */
async function archiveSource(files: WalkedFile[]): Promise<Buffer> {
  const records: TarRecord[] = [];
  const dirs = new Set<string>();
  for (const file of files) {
    let parent = dirname(file.path);
    while (parent !== "." && parent !== "" && !dirs.has(parent)) {
      dirs.add(parent);
      parent = dirname(parent);
    }
    records.push({
      path: file.path,
      type: "file",
      bytes: await readFile(file.absolute),
      mode: TAR_MODE_FILE,
    });
  }
  for (const dir of dirs)
    records.push({
      path: dir,
      type: "dir",
      bytes: Buffer.alloc(0),
      mode: TAR_MODE_DIR,
    });
  records.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const blocks: Buffer[] = [];
  for (const record of records) {
    blocks.push(tarHeader(record));
    if (record.bytes.byteLength === 0) continue;
    blocks.push(record.bytes);
    const remainder = record.bytes.byteLength % TAR_BLOCK;
    if (remainder !== 0) blocks.push(Buffer.alloc(TAR_BLOCK - remainder, 0));
  }
  blocks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

function dataUri(
  relativePath: string,
  bytes: Buffer,
): {
  path: string;
  sizeBytes: number;
  sha256: string;
  contentKind: string;
} {
  return {
    path: relativePath,
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    contentKind: "metadata",
  };
}

interface FixtureRecord {
  key: string;
  title: string;
  body: string;
}

async function fixtureRecord(
  sourceRoot: string,
  key: string,
): Promise<FixtureRecord> {
  const text = await readFile(
    join(sourceRoot, "fixtures", "handoff", "scenario.json"),
    "utf8",
  );
  const fixture = JSON.parse(text) as { records?: FixtureRecord[] };
  const found = fixture.records?.find((record) => record.key === key);
  if (!found)
    throw new Error(
      `Fixture record ${key} is missing from the handoff scenario`,
    );
  return found;
}

/**
 * Writes a portable bundle that validates offline. It is built from a fixture
 * revision so a fresh install has one known-good import to test with.
 */
export async function writeExampleBundle(
  directory: string,
  sourceRoot: string,
): Promise<void> {
  await mkdir(join(directory, "revisions", EXAMPLE.originId), {
    recursive: true,
  });
  const record = await fixtureRecord(sourceRoot, "q-unique-time");
  const revision = recordRevisionSchema.parse({
    schemaVersion: 1,
    ref: {
      originId: EXAMPLE.originId,
      recordId: EXAMPLE.recordId,
      revisionId: EXAMPLE.revisionId,
    },
    projectId: EXAMPLE.projectId,
    operationId: EXAMPLE.operationId,
    parents: [],
    createdAt: FIXED_TIME,
    contributors: [
      {
        type: "person",
        actor: { originId: EXAMPLE.originId, actorId: EXAMPLE.actorId },
        displayName: "Example Researcher",
      },
    ],
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: {
      kind: "question",
      title: record.title,
      body: record.body,
    },
  });
  const project = {
    schemaVersion: 1,
    originId: EXAMPLE.originId,
    projectId: EXAMPLE.projectId,
    title: "Example project: unique occupied time",
    visibility: "public",
    createdAt: FIXED_TIME,
    exportedAt: FIXED_TIME,
    policy: {
      participationRules:
        "Anyone may read. Contributions must state evidence and uncertainty.",
      permittedTools: ["hand-written notes", "the offline bundle validator"],
      evidenceCriteria:
        "A claim needs a method and a check that another person can repeat.",
      minIndependentReviewers: 1,
      requireHumanDecision: true,
    },
    integrityNote:
      "Hashes prove these bytes arrived unchanged. They say nothing about trust.",
  };
  const reviews = {
    schemaVersion: 1,
    reviews: [],
    reports: [],
    dissents: [],
    decisions: [],
    conclusions: [],
  };
  const integrityNote = [
    "This example bundle is shipped with the release candidate.",
    "manifest.json lists each file's size and SHA-256.",
    "Matching hashes prove only that the bytes arrived unchanged.",
    "They say nothing about who wrote the work or whether any claim is true.",
    "Validate it offline with furtherwork-bundle-validate-<version>.js.",
  ].join("\n");
  const revisionPath = bundleRevisionPath(EXAMPLE.originId, EXAMPLE.revisionId);
  const documents = new Map<string, { bytes: Buffer; contentKind: string }>();
  const addJson = (path: string, value: unknown, contentKind: string) =>
    documents.set(path, {
      bytes: Buffer.from(`${canonicalJson(value)}\n`, "utf8"),
      contentKind,
    });
  addJson(BUNDLE_PROJECT_FILE, project, "metadata");
  addJson(BUNDLE_LINKS_FILE, { schemaVersion: 1, links: [] }, "other");
  addJson(BUNDLE_REVIEWS_FILE, reviews, "other");
  addJson(
    BUNDLE_ATTACHMENTS_FILE,
    { schemaVersion: 1, attachments: [] },
    "other",
  );
  addJson(revisionPath, revision, "question");
  documents.set(BUNDLE_INTEGRITY_FILE, {
    bytes: Buffer.from(`${integrityNote}\n`, "utf8"),
    contentKind: "metadata",
  });
  const entries = [...documents.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, document]) => ({
      ...dataUri(path, document.bytes),
      contentKind: document.contentKind,
    }));
  for (const [path, document] of documents) {
    const absolute = join(directory, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, document.bytes);
  }
  const manifest = bundleManifestSchema.parse({
    formatVersion: 1,
    originId: EXAMPLE.originId,
    projectId: EXAMPLE.projectId,
    bundleId: EXAMPLE.bundleId,
    createdAt: FIXED_TIME,
    entries,
    omissions: [],
  });
  await writeFile(
    join(directory, BUNDLE_MANIFEST_FILE),
    `${canonicalJson(manifest)}\n`,
    "utf8",
  );
  const validation = await validateBundleDirectory(directory);
  if (!validation.valid)
    throw new Error(
      `Example bundle does not validate: ${JSON.stringify(validation.issues)}`,
    );
}

const RELEASE_ENV_EXAMPLE = `# Furtherwork release settings. Copy to .env (mode 0600) and fill every
# value marked required. Never commit the filled file.
#
# Generate a session secret with: openssl rand -hex 32
# The database password is used only by this Compose stack.

PUBLIC_URL=https://further.example.com
ALLOWED_ORIGINS=
PORT=3000
MAX_UPLOAD_BYTES=52428800

POSTGRES_USER=furtherwork
POSTGRES_DB=furtherwork
POSTGRES_PASSWORD=
DATABASE_URL=postgres://furtherwork:CHANGE_ME@db:5432/furtherwork
SESSION_SECRET=
FILE_ROOT=/data/attachments

MAINTENANCE_MODE=false
TRUST_PROXY=true
FURTHERWORK_VERSION=0.1.0
`;

interface WorkspaceSummary {
  name: string;
  version: string;
  private: boolean;
  path: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

async function workspacePackages(root: string): Promise<WorkspaceSummary[]> {
  const summaries: WorkspaceSummary[] = [];
  for (const group of ["apps", "packages"]) {
    const entries = await readdir(join(root, group), {
      withFileTypes: true,
    }).catch(() => []);
    for (const entry of [...entries].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (!entry.isDirectory()) continue;
      const path = `${group}/${entry.name}/package.json`;
      const manifest = JSON.parse(
        await readFile(join(root, group, entry.name, "package.json"), "utf8"),
      ) as {
        name?: string;
        version?: string;
        private?: boolean;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      summaries.push({
        name: manifest.name ?? `${group}/${entry.name}`,
        version: manifest.version ?? "0.0.0",
        private: manifest.private === true,
        path,
        dependencies: manifest.dependencies ?? {},
        devDependencies: manifest.devDependencies ?? {},
      });
    }
  }
  return summaries;
}

async function dependencyInventory(
  root: string,
  version: string,
  revision: string,
): Promise<string> {
  const rootManifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as {
    name?: string;
    engines?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lockText = await readFile(join(root, "bun.lock"), "utf8").catch(
    () => null,
  );
  const lock = lockText ? parseLockfile(lockText) : null;
  const resolved: Record<string, string> = {};
  for (const [name, entry] of Object.entries(lock?.packages ?? {})) {
    const identifier = entry[0];
    if (typeof identifier === "string") {
      const at = identifier.lastIndexOf("@");
      if (at > 0) resolved[name] = identifier.slice(at + 1);
    }
  }
  const migrations = await readdir(join(root, "packages", "db", "migrations"));
  const inventory = {
    generator: "scripts/release/build-rc.ts",
    release: {
      application: rootManifest.name ?? "furtherwork",
      version,
      revision,
      license: "Apache-2.0",
      apiProtocolVersion: "1",
      bundleFormatVersion: 1,
      databaseMigrationCount: migrations.length,
    },
    engines: rootManifest.engines ?? {},
    workspaces: await workspacePackages(root),
    rootDependencies: rootManifest.dependencies ?? {},
    rootDevDependencies: rootManifest.devDependencies ?? {},
    migrations: migrations.sort(),
    lockfile: {
      lockfileVersion: lock?.lockfileVersion ?? null,
      resolvedPackages: resolved,
    },
  };
  return `${JSON.stringify(inventory, null, 2)}\n`;
}

function releaseNotes(
  version: string,
  revision: string,
  signed: boolean,
): string {
  const mcp = `furtherwork-mcp-${version}.js`;
  const client = `furtherwork-client-${version}.js`;
  const validator = `furtherwork-bundle-validate-${version}.js`;
  const lines = [
    `# Furtherwork ${version}`,
    "",
    `Local release candidate built from revision \`${revision}\`.`,
    "Nothing here is published. Build and publish are separate steps and a",
    "person must approve publishing.",
    "",
    "## Included artifacts",
    "",
    "| File | Purpose |",
    "| --- | --- |",
    `| furtherwork-${version}-source.tar.gz | Clean source archive of this revision |`,
    `| compose.yaml | Production Compose stack (web, worker, migrate, db) |`,
    `| Dockerfile | Production image, non-root, no outbound telemetry |`,
    `| deploy/release/.env.example | Every setting the stack reads |`,
    `| deploy/release/Caddyfile | HTTPS reverse proxy with automatic certificates |`,
    `| deploy/release/nginx.conf | Alternative reverse proxy config |`,
    `| ${mcp} | Standalone MCP adapter bundle (node, no install) |`,
    `| ${client} | Standalone HTTP client bundle (node) |`,
    `| ${validator} | Offline portable bundle validator |`,
    `| example-bundle/ | Known-good portable bundle that validates offline |`,
    "| dependency-inventory.json | Workspace packages and pinned dependency versions |",
    "| SHA256SUMS.txt | SHA-256 of every other file, sorted by path |",
    ...(signed
      ? [
          "| SHA256SUMS.txt.sig | Local Ed25519 test signature (base64) |",
          "| local-signing.pub | Public key for the test signature |",
          "| local-verify/local-signing.key.pem | Test private key, never publish |",
        ]
      : []),
    "",
    "## Verify the candidate",
    "",
    "1. Check the checksums from this directory:",
    "",
    "   `shasum -a 256 -c SHA256SUMS.txt`",
    "",
    "2. Validate the example bundle with the bundled validator, offline:",
    "",
    `   \`node ${validator} example-bundle\``,
    "",
    "   It prints a JSON report and exits 0 only when `valid` is true.",
    "",
    ...(signed
      ? [
          "3. Verify the test signature with the included public key:",
          "",
          `   \`openssl pkey -pubin -in local-signing.pub -out /tmp/fw.pem\``,
          `   \`openssl pkeyutl -verify -pubin -inkey /tmp/fw.pem -rawin -in SHA256SUMS.txt -sigfile <(base64 -d SHA256SUMS.txt.sig)\``,
          "",
          "   This key is a test key. It proves the local signing path works;",
          "   it is not a trusted publisher identity.",
          "",
        ]
      : []),
    "## Unsupported configurations",
    "",
    "- Running the web app and worker from different versions.",
    "- Downgrading the database after migrations have been applied. The schema",
    "  is forward-only; restore the pre-upgrade backup instead.",
    "- Bundles or databases written by a newer format or schema version.",
    "- A reverse proxy without `TRUST_PROXY=true`, or a public port bound",
    "  without TLS in front of it.",
    "- Running the container as root, or with the database port published.",
    "",
    "## Rollback",
    "",
    "1. Stop the stack with `docker compose down` (keep volumes).",
    "2. Restore the pre-upgrade backup directory written by",
    "   `bun scripts/admin/upgrade.ts` with `bun scripts/admin/restore.ts`.",
    "3. Start the previous release with `FURTHERWORK_IMAGE=<previous tag>`.",
    "4. Confirm `/api/health` reports ready before reopening access.",
    "",
    "The full policy lives in `docs/versioning.md`.",
    "",
  ];
  return lines.join("\n");
}

/** Sorted SHA-256 checksums for every file except the checksum file itself. */
async function writeChecksums(directory: string): Promise<string[]> {
  const paths: string[] = [];
  const collect = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of [...entries].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await collect(join(dir, entry.name), path);
        continue;
      }
      if (!entry.isFile() || UNCHECKSUMMED_FILES.has(path)) continue;
      paths.push(path);
    }
  };
  await collect(directory, "");
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lines: string[] = [];
  for (const path of paths) {
    const bytes = await readFile(join(directory, ...path.split("/")));
    lines.push(`${createHash("sha256").update(bytes).digest("hex")}  ${path}`);
  }
  await writeFile(
    join(directory, CHECKSUMS_FILE),
    `${lines.join("\n")}\n`,
    "utf8",
  );
  return paths;
}

async function detectRevision(root: string): Promise<string> {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  const revision = result.stdout?.trim();
  return result.status === 0 && revision ? revision : "uncommitted";
}

async function nonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() === true && info.size > 0;
}

/** Builds one candidate directory. Returns paths and the file inventory. */
export async function buildReleaseCandidate(
  options: BuildReleaseCandidateOptions = {},
): Promise<ReleaseCandidate> {
  const sourceRoot = resolve(
    options.sourceRoot ??
      join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  );
  const version = semver(options.version ?? DEFAULT_VERSION);
  const outDir = resolve(sourceRoot, options.outDir ?? DEFAULT_OUT_DIR);
  if (outDir === sourceRoot || sourceRoot.startsWith(`${outDir}${sep}`))
    throw new UsageError("The output directory must not contain the workspace");
  if (!(await nonEmptyFile(join(sourceRoot, "package.json"))))
    throw new Error(`No package.json under ${sourceRoot}`);
  const revision = options.revision ?? (await detectRevision(sourceRoot));

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true, mode: 0o755 });

  const write = async (path: string, bytes: string | Buffer) => {
    const absolute = join(outDir, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, bytes);
  };

  const files = await walkSource(
    sourceRoot,
    new Set([toPosix(relative(sourceRoot, outDir))]),
  );
  const archive = await archiveSource(files);
  await write(`furtherwork-${version}-source.tar.gz`, archive);

  for (const [from, to] of [
    ["compose.yaml", "compose.yaml"],
    ["Dockerfile", "Dockerfile"],
    ["deploy/release/Caddyfile", "deploy/release/Caddyfile"],
    ["deploy/release/nginx.conf", "deploy/release/nginx.conf"],
  ] as const)
    await write(to, await readFile(join(sourceRoot, from)));
  await write("deploy/release/.env.example", RELEASE_ENV_EXAMPLE);

  const builds: Array<[string, string]> = [
    ["apps/mcp/src/bin.ts", `furtherwork-mcp-${version}.js`],
    ["packages/client/src/index.ts", `furtherwork-client-${version}.js`],
    ["tools/bundle/validate.ts", `furtherwork-bundle-validate-${version}.js`],
  ];
  for (const [entry, outfile] of builds) {
    const target = join(outDir, outfile);
    const built = spawnSync(
      bunBinary(),
      ["build", entry, "--target=node", `--outfile=${target}`],
      { cwd: sourceRoot, encoding: "utf8" },
    );
    if (built.status !== 0)
      throw new Error(
        `bun build ${entry} failed: ${built.stderr || built.stdout}`,
      );
    await chmod(target, 0o755);
  }

  await writeExampleBundle(join(outDir, EXAMPLE_BUNDLE_DIR), sourceRoot);
  await write(
    "dependency-inventory.json",
    await dependencyInventory(sourceRoot, version, revision),
  );

  let signaturePath: string | null = null;
  let publicKeyPem: string | null = null;
  let privateKeyPem: string | null = null;
  if (options.sign === true || options.signing !== undefined) {
    const generated = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const keys: SigningKeys = options.signing ?? {
      privateKeyPem: String(generated.privateKey),
      publicKeyPem: String(generated.publicKey),
    };
    publicKeyPem = keys.publicKeyPem;
    privateKeyPem = keys.privateKeyPem;
    await write(PUBLIC_KEY_FILE, `${publicKeyPem.trimEnd()}\n`);
    const keyPath = join(outDir, ...PRIVATE_KEY_FILE.split("/"));
    await mkdir(dirname(keyPath), { recursive: true });
    await writeFile(keyPath, `${privateKeyPem.trimEnd()}\n`, { mode: 0o600 });
    await write(
      `${LOCAL_VERIFY_DIR}/README.md`,
      [
        "# Local signing test material",
        "",
        "`local-signing.key.pem` is an ephemeral test key made by",
        "`scripts/release/build-rc.ts --sign`. It exists only so the verification",
        "path can be exercised offline.",
        "",
        "Never publish this directory or reuse this key for a real release.",
        "A production release needs a key held outside the build environment.",
        "",
      ].join("\n"),
    );
  }

  await write(
    "RELEASE_NOTES.md",
    releaseNotes(version, revision, publicKeyPem !== null),
  );

  const checksums = await writeChecksums(outDir);
  if (privateKeyPem !== null) {
    const bytes = await readFile(join(outDir, CHECKSUMS_FILE));
    signaturePath = join(outDir, SIGNATURE_FILE);
    await writeFile(
      signaturePath,
      `${sign(null, bytes, privateKeyPem).toString("base64")}\n`,
      "utf8",
    );
  }

  return {
    dir: outDir,
    version,
    revision,
    files: checksums,
    checksumsPath: join(outDir, CHECKSUMS_FILE),
    signaturePath,
  };
}

const USAGE = [
  "Usage: bun scripts/release/build-rc.ts [options]",
  "",
  "Builds a local release candidate. Never publishes anything.",
  "",
  "Options:",
  `  --out <dir>       Output directory. Default: ${DEFAULT_OUT_DIR}`,
  `  --version <semver> Application version. Default: ${DEFAULT_VERSION}`,
  "  --sign            Add a local Ed25519 test key, public key, and signature",
  "  --help            Show this text",
].join("\n");

interface CliOptions {
  outDir?: string;
  version?: string;
  sign: boolean;
}

export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { sign: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") throw new UsageError(USAGE);
    if (arg === "--sign") options.sign = true;
    else if (arg === "--out") {
      const value = args[++index];
      if (!value) throw new UsageError("--out needs a directory");
      options.outDir = value;
    } else if (arg === "--version") {
      const value = args[++index];
      if (!value) throw new UsageError("--version needs a value");
      options.version = value;
    } else throw new UsageError(`Unknown option ${arg ?? ""}`);
  }
  return options;
}

export async function main(args: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(args);
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : USAGE);
    return 1;
  }
  try {
    const candidate = await buildReleaseCandidate({
      outDir: options.outDir,
      version: options.version,
      sign: options.sign,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          dir: candidate.dir,
          version: candidate.version,
          revision: candidate.revision,
          fileCount: candidate.files.length,
          checksums: candidate.checksumsPath,
          signature: candidate.signaturePath,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch(() => {
      console.error("Release candidate build failed to run");
      process.exit(1);
    });
}
