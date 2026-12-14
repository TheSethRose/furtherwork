import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BundleValidationIssue,
  type BundleValidationSummary,
  validateBundleDirectory,
} from "../../packages/core/src/bundles/validate";

/** Long-form help for a person; usage errors go to stderr. */
const USAGE = [
  "Usage: bun tools/bundle/validate.ts <bundleDir> [options]",
  "",
  "Checks a portable project bundle offline. No database, no network.",
  "",
  "Options:",
  "  --max-bytes <n>   Reject bundles larger than n bytes",
  "  --max-files <n>   Reject bundles with more than n files",
  "  --help            Show this text",
].join("\n");

class UsageError extends Error {}

interface Options {
  bundleDir: string;
  maxTotalBytes?: number;
  maxFileCount?: number;
}

function positive(name: string, value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new UsageError(`${name} needs a positive whole number`);
  return parsed;
}

export function parseArgs(args: string[]): Options {
  let bundleDir: string | undefined;
  let maxTotalBytes: number | undefined;
  let maxFileCount: number | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") throw new UsageError(USAGE);
    if (arg === "--max-bytes")
      maxTotalBytes = positive("--max-bytes", args[++index]);
    else if (arg === "--max-files")
      maxFileCount = positive("--max-files", args[++index]);
    else if (arg?.startsWith("-"))
      throw new UsageError(`Unknown option ${arg}`);
    else if (bundleDir === undefined) bundleDir = arg;
    else throw new UsageError("Only one bundle directory may be validated");
  }
  if (bundleDir === undefined) throw new UsageError(USAGE);
  return {
    bundleDir: resolve(bundleDir),
    ...(maxTotalBytes !== undefined && { maxTotalBytes }),
    ...(maxFileCount !== undefined && { maxFileCount }),
  };
}

interface Report {
  valid: boolean;
  bundleDir: string;
  formatVersion?: number;
  originId?: string;
  projectId?: string;
  summary?: BundleValidationSummary;
  issues?: BundleValidationIssue[];
}

/** Validates one bundle and returns the process exit code. */
export async function main(args: string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(args);
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : USAGE);
    return 1;
  }
  const result = await validateBundleDirectory(options.bundleDir, {
    ...(options.maxTotalBytes !== undefined && {
      maxTotalBytes: options.maxTotalBytes,
    }),
    ...(options.maxFileCount !== undefined && {
      maxFileCount: options.maxFileCount,
    }),
  });
  const report: Report = result.valid
    ? {
        valid: true,
        bundleDir: options.bundleDir,
        formatVersion: result.summary.formatVersion,
        originId: result.summary.originId,
        projectId: result.summary.projectId,
        summary: result.summary,
      }
    : {
        valid: false,
        bundleDir: options.bundleDir,
        issues: result.issues,
      };
  console.log(JSON.stringify(report, null, 2));
  return result.valid ? 0 : 1;
}

const isDirectEntry = (entry: string | undefined): boolean => {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
};

if (isDirectEntry(process.argv[1])) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch(() => {
      console.error("Validation failed to run");
      process.exit(1);
    });
}
