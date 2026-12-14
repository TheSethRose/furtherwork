import type { BundleManifest, BundleOmission } from "@furtherwork/contracts";
import type {
  BundleImportClassification,
  BundleImportPlan,
  BundleReviewClaimCounts,
  ImportProjectBundleResult,
} from "@furtherwork/core/bundles";
import { ApiError } from "../account/api";

export type {
  BundleImportClassification,
  BundleReviewClaimCounts,
  ImportProjectBundleResult,
};

type ExportBundleCounts = {
  revisions: number;
  links: number;
  attachments: number;
  reviews: number;
  conclusions: number;
  entries: number;
  totalBytes: number;
};

export type ExportBundleResponse = {
  bundleId: string;
  manifest: BundleManifest;
  counts: ExportBundleCounts;
  omissions: BundleOmission[];
  integrityNote: string;
};

export type TransferBundleSummary = {
  bundleId: string;
  projectId: string;
  projectTitle: string;
  revisionCount: number;
  omissionsCount: number;
};

/** The server drops its host path and keeps the folder name instead. */
export type ImportPlan = Omit<BundleImportPlan, "bundleDir">;

type ErrorBody = {
  error?: { code?: unknown; message?: unknown };
};

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = (body ?? {}) as ErrorBody;
    const code =
      typeof parsed.error?.code === "string"
        ? parsed.error.code
        : "request_failed";
    const message =
      typeof parsed.error?.message === "string"
        ? parsed.error.message
        : `That didn't work (error ${response.status}). Please try again.`;
    throw new ApiError(code, message);
  }
  return body as T;
}

export function exportProjectBundleApi(
  projectId: string,
): Promise<ExportBundleResponse> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/export`, {
    method: "POST",
  });
}

export function listTransferBundlesApi(): Promise<{
  bundles: TransferBundleSummary[];
}> {
  return requestJson("/api/transfer/bundles");
}

export function dryRunImportBundleApi(
  bundleId: string,
): Promise<{ plan: ImportPlan }> {
  return requestJson("/api/transfer/import/dry-run", {
    method: "POST",
    body: JSON.stringify({ bundleId }),
  });
}

export function importBundleApi(input: {
  bundleId: string;
  operationId: string;
}): Promise<{ result: ImportProjectBundleResult }> {
  return requestJson("/api/transfer/import", {
    method: "POST",
    headers: { "Idempotency-Key": input.operationId },
    body: JSON.stringify({ bundleId: input.bundleId }),
  });
}

export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** Count order stays fixed, so the report always reads the same way. */
export const IMPORT_CLASSIFICATIONS: readonly BundleImportClassification[] = [
  "new",
  "identical",
  "divergent",
  "missing_dependency",
  "unsupported",
];
