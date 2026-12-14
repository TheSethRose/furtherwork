import type { RevisionRef } from "@furtherwork/contracts";
import type {
  MethodDetail,
  MethodListItem,
  PublishMethodInput,
  PublishMethodResult,
  PublishToolInput,
  PublishToolResult,
  RecordMethodTransferInput,
  RecordTransferResult,
  ToolComparison,
  ToolDetail,
  WithdrawMethodOrToolInput,
  WithdrawResult,
} from "@furtherwork/core/methods";
import { ApiError } from "../account/api";

export type {
  MethodCard,
  MethodDetail,
  MethodListItem,
  MethodTransfer,
  PublishMethodResult,
  PublishToolResult,
  RecordTransferResult,
  ToolComparison,
  ToolDetail,
  ToolDiffField,
  ToolManifest,
  WithdrawResult,
} from "@furtherwork/core/methods";

/**
 * Mirrors `@furtherwork/core/methods` INERT_EXECUTION_NOTICE. The client
 * cannot import that runtime value without pulling server code into the
 * browser bundle, so the text is kept identical here.
 */
export const INERT_EXECUTION_NOTICE =
  "Inert tool: this manifest is stored data only and is never executed by the server. Review the source, requested permissions, and runnable check locally, and approve any execution yourself before running it.";

export type PublishMethodClientInput = Omit<
  PublishMethodInput,
  "actorId" | "projectId" | "operationId"
> & { operationId: string };

export type PublishToolClientInput = Omit<
  PublishToolInput,
  "actorId" | "projectId" | "operationId"
> & { operationId: string };

export type RecordTransferClientInput = Omit<
  RecordMethodTransferInput,
  "actorId" | "projectId" | "operationId"
> & { operationId: string };

export type WithdrawClientInput = Omit<
  WithdrawMethodOrToolInput,
  "actorId" | "projectId" | "operationId"
> & { operationId: string };

type ErrorBody = {
  error?: { code?: unknown; message?: unknown };
};

async function parseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function toApiError(status: number, body: unknown): ApiError {
  const errorBody = (body ?? {}) as ErrorBody;
  const code =
    typeof errorBody.error?.code === "string"
      ? errorBody.error.code
      : "request_failed";
  const message =
    typeof errorBody.error?.message === "string"
      ? errorBody.error.message
      : `Request failed (${status}).`;
  return new ApiError(code, message);
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body = await parseBody(response);
  if (!response.ok) throw toApiError(response.status, body);
  return body as T;
}

function postWithOperation<T>(
  path: string,
  operationId: string,
  payload: object,
): Promise<T> {
  return requestJson<T>(path, {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: JSON.stringify(payload),
  });
}

export async function listProjectMethods(
  projectId: string,
): Promise<{ methods: MethodListItem[] }> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/methods`);
}

export async function publishMethod(
  projectId: string,
  input: PublishMethodClientInput,
): Promise<PublishMethodResult> {
  return postWithOperation(
    `/api/projects/${encodeURIComponent(projectId)}/methods`,
    input.operationId,
    input,
  );
}

export async function publishTool(
  projectId: string,
  input: PublishToolClientInput,
): Promise<PublishToolResult & { executionNotice: string }> {
  return postWithOperation(
    `/api/projects/${encodeURIComponent(projectId)}/tools`,
    input.operationId,
    input,
  );
}

export async function recordMethodTransfer(
  projectId: string,
  input: RecordTransferClientInput,
): Promise<RecordTransferResult> {
  return postWithOperation(
    `/api/projects/${encodeURIComponent(projectId)}/transfers`,
    input.operationId,
    input,
  );
}

export async function getMethodDetail(
  recordId: string,
  originId?: string,
): Promise<{ detail: MethodDetail }> {
  const params =
    originId !== undefined ? `?originId=${encodeURIComponent(originId)}` : "";
  return requestJson(`/api/methods/${encodeURIComponent(recordId)}${params}`);
}

export async function getToolDetail(
  recordId: string,
  originId?: string,
): Promise<{ detail: ToolDetail; executionNotice: string }> {
  const params =
    originId !== undefined ? `?originId=${encodeURIComponent(originId)}` : "";
  return requestJson(`/api/tools/${encodeURIComponent(recordId)}${params}`);
}

export async function compareTools(
  leftRef: RevisionRef,
  rightRef: RevisionRef,
): Promise<{ comparison: ToolComparison; executionNotice: string }> {
  return requestJson("/api/tools/compare", {
    method: "POST",
    body: JSON.stringify({ leftRef, rightRef }),
  });
}

export async function withdrawMethodOrTool(
  projectId: string,
  input: WithdrawClientInput,
): Promise<WithdrawResult> {
  return postWithOperation(
    `/api/projects/${encodeURIComponent(projectId)}/withdraw`,
    input.operationId,
    input,
  );
}

export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
