import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Release audit (TODO 19.08). Run with `bun scripts/verify/audit-release.ts`.
 *
 * It reads the source that would ship and checks three things: no secret or
 * token is in it, the package manifests and their licenses are clean, and the
 * container files keep their security defaults. It prints one JSON summary and
 * exits 0 when nothing blocks a release, 1 when something does.
 *
 * A finding never prints the matched text: only the file, the line, the rule,
 * and the length of what matched.
 */

export interface Finding {
  rule: string;
  file: string;
  line?: number;
  detail: string;
}
export interface AuditSummary {
  ok: boolean;
  root: string;
  scannedFiles: number;
  skippedFiles: number;
  checks: Record<string, "pass" | "warn" | "fail">;
  blockers: Finding[];
  warnings: Finding[];
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  ".next",
  ".git",
  "test-results",
  "playwright-report",
  "dist",
  "coverage",
  ".turbo",
]);
const SKIPPED_FILES = new Set(["bun.lock", ".DS_Store"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Words that mark a value as a stand-in, not a credential. */
const PLACEHOLDER =
  /example|placeholder|replace|generate|dummy|fake|sample|redacted|changeme|change-me|your[-_]|test|nope|secret|token|canary|x{4,}|0{8,}|\.{3}|<[^>]+>/i;

interface SecretRule {
  rule: string;
  pattern: RegExp;
  /** True when even a stand-in must never be in the tree. */
  strict?: boolean;
}
const SECRET_RULES: SecretRule[] = [
  { rule: "agent-token", pattern: /\bfw_ag_[A-Za-z0-9_-]{16,}/g },
  {
    rule: "api-key-sk",
    pattern: /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}/g,
  },
  { rule: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { rule: "github-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { rule: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { rule: "stripe-key", pattern: /\b[rs]k_live_[A-Za-z0-9]{16,}/g },
  {
    rule: "private-key",
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g,
    strict: true,
  },
  {
    rule: "database-url-password",
    pattern: /\bpostgres(?:ql)?:\/\/[^\s:/@"'`$]+:[^\s@"'`${}<]{3,}@[^\s"'`]+/g,
  },
];
const WEAK_PASSWORDS =
  /^(?:postgres|password|passwd|pass|secret|admin|root|changeme|change-me|example|test|1234\w*|furtherwork)$/i;
const SECRET_NAME = /PASSWORD|SECRET|TOKEN|PRIVATE_KEY|API_KEY|DATABASE_URL/;

const PERMISSIVE = new Set([
  "MIT",
  "MIT-0",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "Apache-2.0",
  "Unlicense",
  "CC0-1.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  "MPL-2.0",
  "Zlib",
]);
const RESTRICTIVE =
  /\b(?:AGPL|GPL|LGPL|SSPL|BUSL|EUPL|CC-BY-NC|Commons-Clause)/i;

const toPosix = (path: string) => path.split("\\").join("/");

function listFiles(root: string): string[] {
  try {
    // Tracked files, plus new files that are not ignored: what a commit would hold.
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const files = out.split("\0").filter((file) => file.length > 0);
    if (files.length > 0) return files.filter(isScanned);
  } catch {
    // Not a git checkout: walk the folder instead.
  }
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        found.push(toPosix(relative(root, join(dir, entry.name))));
      }
    }
  };
  walk(root);
  return found.filter(isScanned);
}

function isScanned(file: string): boolean {
  const parts = toPosix(file).split("/");
  const name = parts.at(-1) ?? "";
  return (
    !parts.slice(0, -1).some((part) => SKIPPED_DIRS.has(part)) &&
    !SKIPPED_FILES.has(name)
  );
}

function readText(path: string): string | null {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return null;
    const text = readFileSync(path, "utf8");
    return text.includes("\u0000") ? null : text;
  } catch {
    return null;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A database URL is a stand-in when it is local or its password is a known dummy. */
function isDummyDatabaseUrl(match: string): boolean {
  const parsed = /^postgres(?:ql)?:\/\/[^:]+:([^@]+)@([^/:?]+)/.exec(match);
  if (!parsed) return true;
  const [, password = "", host = ""] = parsed;
  return (
    WEAK_PASSWORDS.test(password) ||
    PLACEHOLDER.test(password) ||
    /^(?:localhost|127\.0\.0\.1|\[::1\]|db|postgres|host|example\.com)$/i.test(
      host,
    ) ||
    /\.(?:example|test|invalid|local)$/i.test(host)
  );
}

function looksReal(rule: SecretRule, match: string): boolean {
  if (rule.strict) return true;
  if (rule.rule === "database-url-password") return !isDummyDatabaseUrl(match);
  if (PLACEHOLDER.test(match)) return false;
  // A real token is random: many different characters, and some digits.
  const body = match.replace(/^[a-z]+[_-](?:[a-z]+[_-])?/i, "");
  return new Set(body).size >= 12 && /\d/.test(body) && /[A-Za-z]/.test(body);
}

function scanSecrets(
  root: string,
  files: string[],
): { blockers: Finding[]; warnings: Finding[]; skipped: number } {
  const blockers: Finding[] = [];
  const warnings: Finding[] = [];
  let skipped = 0;
  for (const file of files) {
    const name = file.split("/").at(-1) ?? "";
    const envExample = /^\.env(?:\..+)?\.example$/.test(name);
    if (/^\.env(?:\.|$)/.test(name) && !envExample) {
      blockers.push({
        rule: "env-file",
        file,
        detail: "An environment file that is not an example would ship",
      });
    }
    if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(name)) {
      blockers.push({
        rule: "key-file",
        file,
        detail: "A key or certificate store would ship",
      });
    }
    const text = readText(join(root, file));
    if (text === null) {
      skipped += 1;
      continue;
    }
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      for (const rule of SECRET_RULES) {
        for (const match of line.matchAll(rule.pattern)) {
          const finding = {
            rule: rule.rule,
            file,
            line: index + 1,
            detail: `${match[0].length} characters matched`,
          };
          if (looksReal(rule, match[0])) blockers.push(finding);
          else if (rule.rule !== "database-url-password") {
            warnings.push({ ...finding, rule: `${rule.rule}-placeholder` });
          }
        }
      }
    }
    // An example env file may name variables, never fill in a secret.
    if (envExample) {
      for (const [index, line] of lines.entries()) {
        const assigned = /^\s*([A-Z0-9_]+)\s*=\s*(\S.*)$/.exec(line);
        if (!assigned) continue;
        const [, key = "", value = ""] = assigned;
        const secretLike = SECRET_NAME.test(key) && !/_URL$/.test(key);
        if (secretLike && !PLACEHOLDER.test(value)) {
          blockers.push({
            rule: "env-example-secret",
            file,
            line: index + 1,
            detail: `${key} has a value in the example file`,
          });
        }
      }
    }
  }
  return { blockers, warnings, skipped };
}

function checkIgnores(root: string): Finding[] {
  const blockers: Finding[] = [];
  for (const file of [".gitignore", ".dockerignore"]) {
    const text = readText(join(root, file));
    const lines = (text ?? "").split("\n").map((line) => line.trim());
    if (!lines.some((line) => /^\/?\.env(?:\*|\.\*)?$/.test(line))) {
      blockers.push({
        rule: "env-not-ignored",
        file,
        detail: "No rule keeps .env files out",
      });
    }
  }
  return blockers;
}

function findPackageDir(from: string, root: string, name: string) {
  let dir = from;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (resolve(dir) === resolve(root)) return null;
    dir = dirname(dir);
  }
}

function licenseOf(manifest: Record<string, unknown>): string | null {
  const { license, licenses } = manifest;
  if (typeof license === "string") return license;
  if (typeof license === "object" && license !== null && "type" in license) {
    return String(license.type);
  }
  if (Array.isArray(licenses)) {
    return licenses
      .map((each: unknown) =>
        typeof each === "object" && each !== null && "type" in each
          ? String(each.type)
          : String(each),
      )
      .join(" OR ");
  }
  return null;
}

/** True when at least one choice in an SPDX expression is permissive. */
function isPermissive(expression: string): boolean {
  const choices = expression.replace(/[()]/g, " ").split(/\s+OR\s+/i);
  return choices.some((choice) =>
    choice
      .split(/\s+AND\s+/i)
      .every((part) => PERMISSIVE.has(part.trim().replace(/\+$/, ""))),
  );
}

function checkManifests(
  root: string,
  files: string[],
): { blockers: Finding[]; warnings: Finding[]; packages: number } {
  const blockers: Finding[] = [];
  const warnings: Finding[] = [];
  const manifests = files.filter((file) => /(?:^|\/)package\.json$/.test(file));
  const seen = new Set<string>();
  if (!existsSync(join(root, "bun.lock"))) {
    blockers.push({
      rule: "lockfile-missing",
      file: "bun.lock",
      detail: "Installs would not be repeatable",
    });
  }
  if (!existsSync(join(root, "LICENSE"))) {
    blockers.push({
      rule: "license-missing",
      file: "LICENSE",
      detail: "The project has no license file",
    });
  }
  for (const file of manifests) {
    const manifest = readJson(join(root, file));
    if (!manifest) {
      blockers.push({ rule: "manifest-unreadable", file, detail: "Not JSON" });
      continue;
    }
    if (file === "package.json" && manifest.private !== true) {
      blockers.push({
        rule: "root-not-private",
        file,
        detail: "The workspace root could be published by mistake",
      });
    }
    const scripts = (manifest.scripts ?? {}) as Record<string, unknown>;
    for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
      const command = scripts[hook];
      if (typeof command !== "string") continue;
      const fetches = /\b(?:curl|wget)\b|\|\s*(?:ba|z)?sh\b|https?:\/\//.test(
        command,
      );
      (fetches ? blockers : warnings).push({
        rule: fetches ? "install-hook-downloads" : "install-hook",
        file,
        detail: `"${hook}" runs on install`,
      });
    }
    for (const group of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const entries = (manifest[group] ?? {}) as Record<string, unknown>;
      for (const [name, range] of Object.entries(entries)) {
        const version = String(range);
        if (version.startsWith("workspace:")) continue;
        const where = { file, detail: `${group}: ${name}` };
        if (
          /^(?:latest|next|\*|x)?$/i.test(version) ||
          /^(?:git|github|https?|file|link):|\/|#/.test(version)
        ) {
          blockers.push({ rule: "dependency-unpinned-source", ...where });
          continue;
        }
        if (group !== "peerDependencies" && !/^\d+\.\d+\.\d+/.test(version)) {
          warnings.push({ rule: "dependency-version-range", ...where });
        }
        if (group === "peerDependencies" || seen.has(`${file}:${name}`)) {
          continue;
        }
        seen.add(`${file}:${name}`);
        const dir = findPackageDir(join(root, dirname(file)), root, name);
        const installed = dir ? readJson(join(dir, "package.json")) : null;
        if (!installed) {
          warnings.push({ rule: "dependency-not-installed", ...where });
          continue;
        }
        const license = licenseOf(installed);
        const shipped = group !== "devDependencies";
        if (license === null || /^(?:UNLICENSED|SEE LICENSE)/i.test(license)) {
          (shipped ? blockers : warnings).push({
            rule: "dependency-license-unknown",
            file,
            detail: `${group}: ${name} (${license ?? "none declared"})`,
          });
        } else if (!isPermissive(license)) {
          const restrictive = RESTRICTIVE.test(license);
          (shipped && restrictive ? blockers : warnings).push({
            rule: restrictive
              ? "dependency-license-restrictive"
              : "dependency-license-unlisted",
            file,
            detail: `${group}: ${name} (${license})`,
          });
        }
      }
    }
  }
  return { blockers, warnings, packages: seen.size };
}

function checkDockerfile(root: string): {
  blockers: Finding[];
  warnings: Finding[];
} {
  const blockers: Finding[] = [];
  const warnings: Finding[] = [];
  const file = "Dockerfile";
  const text = readText(join(root, file));
  if (text === null) {
    blockers.push({ rule: "dockerfile-missing", file, detail: "Not found" });
    return { blockers, warnings };
  }
  // Join continued lines so one instruction is one line.
  const lines = text.replace(/\\\r?\n/g, " ").split("\n");
  const stages = new Set<string>();
  let lastUser: string | null = null;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    const at = { file, line: index + 1 };
    const from = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(
      line,
    );
    if (from) {
      const [, image = "", alias] = from;
      if (!stages.has(image) && image !== "scratch") {
        const tag = /:([^@/]+)(?:@|$)/.exec(image)?.[1];
        if (!image.includes("@sha256:") && (!tag || tag === "latest")) {
          blockers.push({
            rule: "docker-image-unpinned",
            ...at,
            detail: `Base image ${image} has no fixed version`,
          });
        }
      }
      if (alias) stages.add(alias);
      lastUser = null;
    }
    const user = /^USER\s+(\S+)/i.exec(line);
    if (user) lastUser = user[1] ?? null;
    if (/^ADD\s+https?:/i.test(line)) {
      blockers.push({
        rule: "docker-add-url",
        ...at,
        detail: "ADD downloads without checking what it got",
      });
    }
    if (/\b(?:curl|wget)\b[^|]*\|\s*(?:ba|z)?sh\b/.test(line)) {
      blockers.push({
        rule: "docker-pipe-to-shell",
        ...at,
        detail: "A download is piped straight into a shell",
      });
    }
    if (/^(?:ENV|ARG)\s/i.test(line)) {
      for (const pair of line.matchAll(/\b([A-Z0-9_]+)=("[^"]*"|\S+)/g)) {
        const [, key = "", value = ""] = pair;
        if (SECRET_NAME.test(key) && value.replace(/"/g, "").length > 0) {
          blockers.push({
            rule: "docker-secret-in-image",
            ...at,
            detail: `${key} is baked into the image`,
          });
        }
      }
    }
  }
  const user = lastUser?.split(":")[0] ?? null;
  if (user === null || user === "root" || user === "0") {
    blockers.push({
      rule: "docker-runs-as-root",
      file,
      detail: "The final stage has no non-root USER",
    });
  }
  if (!/\bNEXT_TELEMETRY_DISABLED=["']?1\b/.test(text)) {
    blockers.push({
      rule: "docker-telemetry-on",
      file,
      detail: "NEXT_TELEMETRY_DISABLED=1 is not set",
    });
  }
  if (!/^HEALTHCHECK\s/im.test(text)) {
    warnings.push({
      rule: "docker-no-healthcheck",
      file,
      detail: "The image declares no health check",
    });
  }
  return { blockers, warnings };
}

function checkCompose(root: string): {
  blockers: Finding[];
  warnings: Finding[];
} {
  const blockers: Finding[] = [];
  const warnings: Finding[] = [];
  const file = "compose.yaml";
  const text = readText(join(root, file));
  if (text === null) {
    blockers.push({ rule: "compose-missing", file, detail: "Not found" });
    return { blockers, warnings };
  }
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (line.startsWith("#")) continue;
    const at = { file, line: index + 1 };
    if (/^privileged:\s*true/.test(line)) {
      blockers.push({
        rule: "compose-privileged",
        ...at,
        detail: "A container runs privileged",
      });
    }
    if (/^(?:network_mode|pid|ipc):\s*["']?host/.test(line)) {
      blockers.push({
        rule: "compose-host-namespace",
        ...at,
        detail: "A container shares a host namespace",
      });
    }
    if (/docker\.sock/.test(line)) {
      blockers.push({
        rule: "compose-docker-socket",
        ...at,
        detail: "The Docker socket is mounted into a container",
      });
    }
    const image = /^image:\s*["']?(\S+?)["']?$/.exec(line)?.[1];
    if (image) {
      // `${VAR:-name:tag}` falls back to the part after `:-`.
      const resolved = image.replace(/\$\{[^}:]+:-([^}]+)\}/g, "$1");
      const tag = /:([^:@/]+)$/.exec(resolved.split("@")[0] ?? "")?.[1];
      if (!resolved.includes("@sha256:") && (!tag || tag === "latest")) {
        blockers.push({
          rule: "compose-image-unpinned",
          ...at,
          detail: "An image has no fixed version",
        });
      }
    }
    const pair = /^-?\s*([A-Z0-9_]+)\s*[:=]\s*(.*)$/.exec(line);
    if (pair) {
      const [, key = "", rawValue = ""] = pair;
      const value = rawValue.replace(/^["']|["']$/g, "");
      if (SECRET_NAME.test(key) && value.length > 0) {
        const fallback = /\$\{[^}:]+:-([^}]*)\}/.exec(value)?.[1];
        const literal = !value.includes("${");
        if (
          (fallback !== undefined && fallback.length > 0) ||
          (literal && !/_FILE$/.test(key))
        ) {
          blockers.push({
            rule: "compose-default-secret",
            ...at,
            detail: `${key} has a built-in value`,
          });
        }
      }
    }
    // A published port without a loopback address is open to the network.
    const port = /^-\s*["']?((?:[^"'\s]+:)?\d+:\d+(?:\/\w+)?)["']?$/.exec(line);
    if (port && !/^(?:127\.0\.0\.1|\[::1\]|localhost):/.test(port[1] ?? "")) {
      warnings.push({
        rule: "compose-port-all-interfaces",
        ...at,
        detail: "A port is published on every network interface",
      });
    }
  }
  for (const name of ["POSTGRES_PASSWORD", "SESSION_SECRET"]) {
    if (!new RegExp(`\\$\\{${name}:\\?[^}]*\\}`).test(text)) {
      blockers.push({
        rule: "compose-secret-not-required",
        file,
        detail: `${name} is not required with \${${name}:?...}`,
      });
    }
  }
  if (!/no-new-privileges(?::true)?/.test(text)) {
    warnings.push({
      rule: "compose-new-privileges",
      file,
      detail: "no-new-privileges is not set",
    });
  }
  if (!/cap_drop:\s*(?:\[\s*["']?ALL|\n\s*-\s*["']?ALL)/.test(text)) {
    warnings.push({
      rule: "compose-capabilities",
      file,
      detail: "Linux capabilities are not dropped",
    });
  }
  return { blockers, warnings };
}

export function runAudit(root: string): AuditSummary {
  const files = listFiles(root);
  const secrets = scanSecrets(root, files);
  const ignores = checkIgnores(root);
  const manifests = checkManifests(root, files);
  const docker = checkDockerfile(root);
  const compose = checkCompose(root);
  const status = (part: { blockers: Finding[]; warnings: Finding[] }) =>
    part.blockers.length > 0
      ? "fail"
      : part.warnings.length > 0
        ? "warn"
        : "pass";
  const blockers = [
    ...secrets.blockers,
    ...ignores,
    ...manifests.blockers,
    ...docker.blockers,
    ...compose.blockers,
  ];
  const warnings = [
    ...secrets.warnings,
    ...manifests.warnings,
    ...docker.warnings,
    ...compose.warnings,
  ];
  return {
    ok: blockers.length === 0,
    root,
    scannedFiles: files.length - secrets.skipped,
    skippedFiles: secrets.skipped,
    checks: {
      secrets: status(secrets),
      envFilesIgnored: ignores.length > 0 ? "fail" : "pass",
      manifestsAndLicenses: status(manifests),
      dockerfile: status(docker),
      compose: status(compose),
    },
    blockers,
    warnings,
  };
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, "../.."));
  const summary = runAudit(root);
  // The folder's place on this machine is nobody else's business.
  console.log(JSON.stringify({ ...summary, root: "." }, null, 2));
  process.exit(summary.ok ? 0 : 1);
}
