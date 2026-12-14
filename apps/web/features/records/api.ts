import type {
  Provenance,
  RecordContent,
  RecordKind,
  RecordRevision,
  Relation,
  ReuseTerms,
  RevisionLink,
  RevisionRef,
} from "@furtherwork/contracts";
import { ApiError, type Role, type VisibleProject } from "../account/api";

export type { RecordKind, RecordRevision, Relation, RevisionRef };

export type RevisionAttachment = {
  name: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
};

export type RecordSummary = {
  ref: RevisionRef;
  projectId: string;
  kind: RecordKind;
  title: string;
  visibility: "public" | "private";
  updatedAt: string;
  attachmentCount: number;
  outgoingLinkCount: number;
  incomingLinkCount: number;
};

export type RecordLink = {
  from: RevisionRef;
  to: RevisionRef;
  relation: Relation;
  peerSummary: {
    ref: RevisionRef;
    projectId: string;
    kind: RecordKind;
    title: string;
    visibility: "public" | "private";
    isCurrent: boolean;
  };
};

export type RecordDetail = {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
  outgoingLinks: RecordLink[];
  incomingLinks: RecordLink[];
  revisionCount: number;
};

export type RevisionDetail = {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
  outgoingLinks: RecordLink[];
  incomingLinks: RecordLink[];
  isCurrent: boolean;
};

export type RevisionsResponse = {
  recordId: string;
  revisions: RecordRevision[];
  attachmentsByRevision: Record<string, RevisionAttachment[]>;
  pageInfo: { nextCursor: string | null; limit: number };
};

export class VersionConflictError extends Error {
  readonly current: RecordRevision;

  constructor(message: string, current: RecordRevision) {
    super(message);
    this.name = "VersionConflictError";
    this.current = current;
  }
}

type ErrorBody = {
  error?: { code?: unknown; message?: unknown };
  current?: unknown;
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
      : `That didn't work (error ${status}). Please try again.`;
  return new ApiError(code, message);
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body = await parseBody(response);
  if (!response.ok) {
    throw toApiError(response.status, body);
  }
  return body as T;
}

export async function getProject(projectId: string): Promise<{
  project: VisibleProject;
  currentRole: Role | null;
}> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}`);
}

export async function listRecords(
  projectId: string,
  kind?: RecordKind,
  limit = 100,
): Promise<{ records: RecordSummary[] }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (kind !== undefined) params.set("kind", kind);
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/records?${params.toString()}`,
  );
}

export async function uploadAttachment(
  projectId: string,
  file: File,
): Promise<{ attachment: RevisionAttachment; uploadToken: string }> {
  const form = new FormData();
  form.append("file", file);
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/attachments`,
    { method: "POST", credentials: "same-origin", body: form },
  );
  const body = await parseBody(response);
  if (!response.ok) {
    throw toApiError(response.status, body);
  }
  return body as { attachment: RevisionAttachment; uploadToken: string };
}

export type CreateRecordInput = {
  operationId: string;
  content: RecordContent;
  visibility: "public" | "private";
  reuseTerms: ReuseTerms;
  provenance: Provenance;
  links?: Array<{ to: RevisionRef; relation: Relation }>;
  attachments?: Array<RevisionAttachment & { uploadToken?: string }>;
};

export type CreateRecordResponse = {
  revision: RecordRevision;
  links: RevisionLink[];
  attachments: RevisionAttachment[];
  operationId: string;
  replayed: boolean;
};

export async function createRecord(
  projectId: string,
  input: CreateRecordInput,
): Promise<CreateRecordResponse> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/records`, {
    method: "POST",
    headers: { "Idempotency-Key": input.operationId },
    body: JSON.stringify(input),
  });
}

export type ReviseRecordInput = CreateRecordInput & {
  projectId: string;
  baseRevisionId: string;
};

export async function reviseRecord(
  recordId: string,
  input: ReviseRecordInput,
): Promise<CreateRecordResponse> {
  const response = await fetch(`/api/records/${encodeURIComponent(recordId)}`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": input.operationId,
    },
    body: JSON.stringify(input),
  });
  const body = await parseBody(response);
  if (!response.ok) {
    const errorBody = (body ?? {}) as ErrorBody;
    const current = errorBody.current as RecordRevision | undefined;
    if (
      response.status === 409 &&
      errorBody.error?.code === "version_conflict" &&
      current !== undefined &&
      typeof current === "object" &&
      current !== null
    ) {
      const message =
        typeof errorBody.error.message === "string"
          ? errorBody.error.message
          : "This record changed since you loaded it.";
      throw new VersionConflictError(message, current);
    }
    throw toApiError(response.status, body);
  }
  return body as CreateRecordResponse;
}

export async function getRecord(recordId: string): Promise<{
  record: RecordDetail;
}> {
  return requestJson(`/api/records/${encodeURIComponent(recordId)}`);
}

export async function listRevisions(
  recordId: string,
): Promise<RevisionsResponse> {
  return requestJson(`/api/records/${encodeURIComponent(recordId)}/revisions`);
}

export async function getRevision(
  recordId: string,
  revisionId: string,
): Promise<{ detail: RevisionDetail }> {
  return requestJson(
    `/api/records/${encodeURIComponent(recordId)}/revisions/${encodeURIComponent(revisionId)}`,
  );
}

export function attachmentDownloadUrl(
  ref: RevisionRef,
  attachmentName: string,
): string {
  return `/api/revisions/${encodeURIComponent(ref.originId)}/${encodeURIComponent(ref.revisionId)}/attachments/${encodeURIComponent(attachmentName)}`;
}

export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function canEdit(role: Role | null): boolean {
  return role === "member" || role === "reviewer" || role === "owner";
}

export function kindLabel(kind: RecordKind): string {
  return kind[0]?.toUpperCase() + kind.slice(1);
}

export function relationLabel(relation: Relation): string {
  return relation.replaceAll("_", " ");
}

export function reuseLabel(reuseTerms: ReuseTerms): string {
  if (reuseTerms.type === "license") return reuseTerms.spdxId;
  if (reuseTerms.type === "custom") return "Custom terms";
  return "No reuse granted";
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function shortSha(sha256: string): string {
  return sha256.length > 12 ? sha256.slice(0, 12) : sha256;
}

export function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function contributorsLabel(revision: RecordRevision): string {
  return revision.contributors
    .map((contributor) => contributor.displayName)
    .join(", ");
}

export function isRestrictedSource(
  revision: RecordRevision,
  index: number,
): boolean {
  const source = revision.provenance.sources[index];
  if (source === undefined) return false;
  return source.retrieval?.sha256 === null;
}
