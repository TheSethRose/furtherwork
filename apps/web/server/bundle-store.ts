import { readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Id } from "@furtherwork/contracts";
import { BundleError, type BundleErrorCode } from "@furtherwork/core/bundles";
import { readRuntimeConfig } from "@furtherwork/core/config";
import { LocalAttachmentStore } from "@furtherwork/core/storage/local";
import { json } from "./session";

/** One portable folder name. Anything else is refused, not sanitised. */
const BUNDLE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** `FILE_ROOT/bundles`: the only place the web app reads or writes bundles. */
export function bundleRootDir(): string {
  return join(readRuntimeConfig(process.env).fileRoot, "bundles");
}

/** Accepts one folder name and nothing else. */
export function parseBundleId(bundleId: unknown): string {
  if (typeof bundleId !== "string" || !BUNDLE_ID.test(bundleId)) {
    throw new BundleError("invalid_bundle");
  }
  return bundleId;
}

/**
 * Resolves `bundles/<bundleId>` and proves the result is still inside that
 * folder, so a crafted ID can never reach another path on the host.
 */
export function resolveBundleDir(bundleId: unknown): string {
  const id = parseBundleId(bundleId);
  const root = resolve(bundleRootDir());
  const dir = resolve(root, id);
  if (!dir.startsWith(`${root}${sep}`)) throw new BundleError("invalid_bundle");
  return dir;
}

const stores = new Map<string, LocalAttachmentStore>();

/** Reads bundle attachments from the same content-addressed store as uploads. */
export function getBundleAttachmentStore(): LocalAttachmentStore {
  const { fileRoot, maxUploadBytes } = readRuntimeConfig(process.env);
  const key = `${maxUploadBytes}:${fileRoot}`;
  let store = stores.get(key);
  if (!store) {
    store = new LocalAttachmentStore({
      rootDir: fileRoot,
      maxBytes: maxUploadBytes,
    });
    stores.set(key, store);
  }
  return store;
}

/** Safe folder names to offer for inspection. Host paths never leave the server. */
export async function listStoredBundleIds(): Promise<string[]> {
  const entries = await readdir(bundleRootDir(), {
    withFileTypes: true,
  }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && BUNDLE_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

const STATUS: Record<BundleErrorCode, number> = {
  invalid_input: 422,
  access_denied: 403,
  invalid_bundle: 422,
  output_not_empty: 409,
  size_limit_exceeded: 413,
  integrity_mismatch: 409,
  project_mismatch: 409,
  project_not_owned: 403,
  busy: 409,
  storage_failure: 500,
};

/** Bundle failures are never retryable; only the caller can change the input. */
export function bundleErrorResponse(
  error: BundleError,
  requestId: Id,
): Response {
  return json(
    {
      error: {
        code: error.code,
        message:
          error.code === "storage_failure"
            ? "Something went wrong"
            : error.message,
        requestId,
        retryable: false,
      },
    },
    { status: STATUS[error.code] },
  );
}
