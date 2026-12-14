import type { RecordKind, RevisionRef } from "@furtherwork/contracts";
import type { MatchExplanation } from "@furtherwork/core/search";
import { ApiError, type VisibleProject } from "../account/api";

export type { MatchExplanation, RecordKind, RevisionRef };

export type SearchResultItem = {
  ref: RevisionRef;
  projectId: string;
  kind: RecordKind;
  title: string;
  snippet: string;
  visibility: "public" | "private";
  isCurrent: boolean;
  withdrawn: boolean;
  score: number;
  explanation: MatchExplanation;
};

export type RelatedRecord = {
  relation:
    | "depends_on"
    | "inspired_by"
    | "contradicts"
    | "reproduces"
    | "replaces";
  ref: RevisionRef;
  projectId: string;
  kind: RecordKind;
  title: string;
};

export type SearchResults = {
  items: SearchResultItem[];
  totalCount: number;
  nextCursor: string | null;
  relatedRecords: RelatedRecord[];
};

export type PriorWorkSuggestion = {
  ref: RevisionRef;
  projectId: string;
  kind: RecordKind;
  title: string;
  purpose: string;
  snippet: string;
  withdrawn: boolean;
  score: number;
  explanation: MatchExplanation;
};

export type QuerySuggestion = {
  text: string;
  reason: "purpose" | "vocabulary" | "constraint";
};

export type PriorWorkSuggestions = {
  suggestions: PriorWorkSuggestion[];
  querySuggestions: QuerySuggestion[];
};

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

export type SearchFilters = {
  projectId: string;
  kind: RecordKind | "";
  includeWithdrawn: boolean;
  limit: number;
};

export async function search(
  query: string,
  filters: SearchFilters,
  cursor?: string | null,
): Promise<SearchResults> {
  const params = new URLSearchParams({ q: query });
  if (filters.projectId !== "") params.set("projectId", filters.projectId);
  if (filters.kind !== "") params.set("kind", filters.kind);
  if (!filters.includeWithdrawn) params.set("includeWithdrawn", "false");
  params.set("limit", String(filters.limit));
  if (cursor !== undefined && cursor !== null) params.set("cursor", cursor);
  return requestJson<SearchResults>(`/api/search?${params.toString()}`);
}

export async function suggestPriorWork(input: {
  title: string;
  purpose: string;
  constraints: string[];
  projectId: string;
}): Promise<PriorWorkSuggestions> {
  const params = new URLSearchParams({
    title: input.title,
    purpose: input.purpose,
  });
  if (input.projectId !== "") params.set("projectId", input.projectId);
  for (const constraint of input.constraints) {
    if (constraint.trim() !== "") params.append("constraint", constraint);
  }
  return requestJson<PriorWorkSuggestions>(
    `/api/search/suggestions?${params.toString()}`,
  );
}

export async function recordSearchFeedback(input: {
  queryText: string;
  projectId: string;
  originId: string;
  revisionId: string;
  verdict: "irrelevant" | "helpful";
}): Promise<{ feedbackId: string; verdict: "irrelevant" | "helpful" }> {
  return requestJson("/api/search/feedback", {
    method: "POST",
    body: JSON.stringify({
      queryText: input.queryText,
      ...(input.projectId === "" ? {} : { projectId: input.projectId }),
      originId: input.originId,
      revisionId: input.revisionId,
      verdict: input.verdict,
    }),
  });
}

export function revisionPath(projectId: string, ref: RevisionRef): string {
  return `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}/revisions/${encodeURIComponent(ref.revisionId)}`;
}

export function shortId(value: string): string {
  return value.slice(0, 8);
}

export type { VisibleProject };
export { ApiError };
