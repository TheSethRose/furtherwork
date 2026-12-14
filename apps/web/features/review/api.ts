import type { RecordKind, RevisionRef } from "@furtherwork/contracts";
import { ApiError } from "../account/api";

export type ReviewState =
  | "requested"
  | "in-progress"
  | "approved"
  | "changes-requested"
  | "rejected"
  | "withdrawn";

/** `unreviewed` means that no decision stands, whatever the state says. */
export type ReviewStatus = "unreviewed" | "approved" | "not-approved";

export type ReviewAction =
  | "begin"
  | "accept"
  | "request-changes"
  | "reject"
  | "dissent"
  | "resolve-dissent"
  | "appeal"
  | "withdraw"
  | "reopen";

export type ConclusionState =
  | "draft"
  | "under-review"
  | "accepted"
  | "rejected"
  | "withdrawn"
  | "superseded";

/** Only a correction may leave `pending-recheck`. */
export type StoredConclusionState = ConclusionState | "pending-recheck";

export type ConclusionAction =
  | "submit-for-review"
  | "accept"
  | "reject"
  | "withdraw"
  | "supersede";

export type CheckOutcome = "passed" | "failed" | "not_run";
/** Whether the check answered the question, apart from whether it passed. */
export type AddressesQuestion = "yes" | "no" | "unclear";

export type SubjectSummary = {
  ref: RevisionRef;
  kind: RecordKind;
  title: string;
  visibility: "public" | "private";
  /** False once the record has a newer revision. */
  isCurrent: boolean;
};

export type ReviewReport = {
  reportId: string;
  subjectRevisionId: string;
  claimText: string;
  testMethod: string;
  inputsText: string;
  resultText: string;
  scopeText: string;
  uncertaintyText: string;
  checkOutcome: CheckOutcome;
  addressesQuestion: AddressesQuestion;
  reviewerActorId: string;
  createdAt: string;
};

export type ReviewDissent = {
  dissentId: string;
  actorId: string;
  effectiveOwnerId: string;
  kind: "human" | "agent";
  subjectRevisionId: string;
  status: "open" | "resolved";
  resolvedByActorId: string | null;
  resolvedAt: string | null;
  createdAt: string;
};

export type ReviewDecision = {
  decisionId: string;
  action: ReviewAction;
  actorId: string;
  actorRole: "owner" | "reviewer" | "contributor" | "observer";
  /** The dissent that was named or resolved, when this action carried one. */
  dissentId: string | null;
  note: string | null;
  createdAt: string;
};

export type ReviewSummary = {
  reviewId: string;
  projectId: string;
  taskId: string | null;
  state: ReviewState;
  reviewStatus: ReviewStatus;
  authorId: string;
  authorKind: "human" | "agent";
  authorEffectiveOwnerId: string;
  assignedReviewerId: string | null;
  reviewerId: string | null;
  expertise: string | null;
  dueAt: string | null;
  isOverdue: boolean;
  /** The viewer is the author, answers for the author, or is recused. */
  hasConflict: boolean;
  openDissentCount: number;
  createdAt: string;
  subject: SubjectSummary;
};

export type ReviewQueueItem = ReviewSummary & {
  latestReport: ReviewReport | null;
};

export type ReviewDetail = ReviewSummary & {
  recusedActorIds: string[];
  reports: ReviewReport[];
  dissents: ReviewDissent[];
  decisions: ReviewDecision[];
};

export type ProjectConclusion = {
  conclusionId: string;
  projectId: string;
  state: StoredConclusionState;
  /** `approved` only while accepted on a review that is still approved. */
  reviewStatus: ReviewStatus;
  authorId: string;
  authorEffectiveOwnerId: string;
  acceptedReviewId: string | null;
  replacementConclusionId: string | null;
  createdAt: string;
  updatedAt: string;
  subject: SubjectSummary;
  questionRef: RevisionRef | null;
  openDissentCount: number;
  reviews: ReviewDetail[];
};

export type DuplicateSourceCandidate = {
  normalizedSourceKey: string;
  references: {
    ref: RevisionRef;
    kind: RecordKind;
    title: string;
    citation: string;
    url: string | null;
    sha256: string | null;
  }[];
  /** Oldest first; a later one is a newer opinion, not a replacement. */
  resolutions: {
    resolutionId: string;
    revisionARef: RevisionRef;
    revisionBRef: RevisionRef;
    disposition: "confirmed_duplicate" | "distinct_evidence";
    note: string | null;
    resolvedByActorId: string;
    createdAt: string;
  }[];
};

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

const operationHeaders = (operationId: string) => ({
  "Idempotency-Key": operationId,
});

// Reads

export type ReviewQueueFilters = {
  projectId?: string | undefined;
  expertise?: string | undefined;
  state?: ReviewState | undefined;
  onlyOverdue?: boolean | undefined;
  /** Leaves out reviews this signed-in person could not decide alone. */
  conflictFree?: boolean | undefined;
  limit?: number | undefined;
};

export async function listReviewQueue(
  filters: ReviewQueueFilters = {},
): Promise<{ items: ReviewQueueItem[] }> {
  const params = new URLSearchParams();
  const set = (name: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") params.set(name, String(value));
  };
  set("projectId", filters.projectId);
  set("expertise", filters.expertise);
  set("state", filters.state);
  set("onlyOverdue", filters.onlyOverdue === true ? "true" : undefined);
  set("conflictFree", filters.conflictFree === true ? "true" : undefined);
  set("limit", filters.limit);
  const query = params.toString();
  return requestJson(`/api/reviews/queue${query === "" ? "" : `?${query}`}`);
}

export function getReviewDetail(
  reviewId: string,
): Promise<{ review: ReviewDetail }> {
  return requestJson(`/api/reviews/${encodeURIComponent(reviewId)}`);
}

export function listProjectConclusions(
  projectId: string,
): Promise<{ conclusions: ProjectConclusion[] }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/conclusions`,
  );
}

export function findDuplicateSourceCandidates(
  projectId: string,
): Promise<{ candidates: DuplicateSourceCandidate[] }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/duplicate-sources`,
  );
}

// Writes

export type RequestReviewInput = {
  operationId: string;
  subjectRef: RevisionRef;
  taskId?: string | undefined;
  expertise?: string | undefined;
  dueAt?: string | undefined;
  assignedReviewerId?: string | undefined;
};

export function requestReview(
  projectId: string,
  input: RequestReviewInput,
): Promise<{
  reviewId: string;
  state: ReviewState;
  assignedReviewerId: string | null;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/reviews`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type CreateConclusionInput = {
  operationId: string;
  subjectRef: RevisionRef;
  questionRef?: RevisionRef | undefined;
};

export function createConclusion(
  projectId: string,
  input: CreateConclusionInput,
): Promise<{
  conclusionId: string;
  state: StoredConclusionState;
  authorId: string;
  authorEffectiveOwnerId: string;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/conclusions`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

export type ResolveSourceInput = {
  operationId: string;
  normalizedSourceKey: string;
  revisionARef: RevisionRef;
  revisionBRef: RevisionRef;
  disposition: "confirmed_duplicate" | "distinct_evidence";
  note?: string | undefined;
};

export function resolveSourceDuplicate(
  projectId: string,
  input: ResolveSourceInput,
): Promise<{
  resolutionId: string;
  normalizedSourceKey: string;
  disposition: "confirmed_duplicate" | "distinct_evidence";
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/duplicate-sources`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

export function assignReviewer(
  reviewId: string,
  input: { operationId: string; reviewerActorId: string },
): Promise<{
  reviewId: string;
  state: ReviewState;
  assignedReviewerId: string;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/reviews/${encodeURIComponent(reviewId)}/assign`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export function recuseFromReview(
  reviewId: string,
  input: { operationId: string },
): Promise<{
  reviewId: string;
  state: ReviewState;
  assignedReviewerId: string | null;
  recusedActorIds: string[];
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/reviews/${encodeURIComponent(reviewId)}/recuse`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type RecordReportInput = {
  operationId: string;
  subjectRevisionId: string;
  claimText: string;
  testMethod: string;
  inputsText: string;
  resultText: string;
  scopeText: string;
  uncertaintyText: string;
  checkOutcome: CheckOutcome;
  addressesQuestion: AddressesQuestion;
};

export function recordReviewReport(
  reviewId: string,
  input: RecordReportInput,
): Promise<{
  reportId: string;
  reviewId: string;
  checkOutcome: CheckOutcome;
  addressesQuestion: AddressesQuestion;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/reviews/${encodeURIComponent(reviewId)}/reports`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type DecideReviewInput = {
  operationId: string;
  /** The exact revision under review, never a newer one. */
  subjectRevisionId: string;
  action: ReviewAction;
  dissentId?: string | undefined;
  dissentToResolveId?: string | undefined;
  note?: string | undefined;
};

export function decideReview(
  reviewId: string,
  input: DecideReviewInput,
): Promise<{
  decisionId: string;
  reviewId: string;
  action: ReviewAction;
  state: ReviewState;
  assignedReviewerId: string | null;
  reviewerId: string | null;
  dissents: {
    dissentId: string;
    actorId: string;
    effectiveOwnerId: string;
    kind: "human" | "agent";
    subjectRevisionId: string;
    status: "open" | "resolved";
  }[];
  note: string | null;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/reviews/${encodeURIComponent(reviewId)}/decide`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export function transitionConclusionState(
  conclusionId: string,
  input: {
    operationId: string;
    action: ConclusionAction;
    reviewId?: string | undefined;
    replacementConclusionId?: string | undefined;
  },
): Promise<{
  conclusionId: string;
  state: StoredConclusionState;
  acceptedReviewId: string | null;
  replacementConclusionId: string | null;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(
    `/api/conclusions/${encodeURIComponent(conclusionId)}/transition`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

// Labels and formatting

export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function revisionPath(projectId: string, ref: RevisionRef): string {
  return `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}/revisions/${encodeURIComponent(ref.revisionId)}`;
}

export function reviewStateLabel(state: ReviewState): string {
  switch (state) {
    case "requested":
      return "Requested";
    case "in-progress":
      return "In progress";
    case "approved":
      return "Approved";
    case "changes-requested":
      return "Changes requested";
    case "rejected":
      return "Rejected";
    case "withdrawn":
      return "Withdrawn";
  }
}

export function reviewStatusLabel(status: ReviewStatus): string {
  switch (status) {
    case "unreviewed":
      return "Unreviewed";
    case "approved":
      return "Approved";
    case "not-approved":
      return "Not approved";
  }
}

/**
 * A finished task is not an accepted conclusion, so only an accepted
 * conclusion whose review is still approved reads as Approved.
 */
export function conclusionStatusLabel(
  state: StoredConclusionState,
  reviewStatus: ReviewStatus,
): string {
  if (state === "accepted") {
    return reviewStatus === "approved"
      ? "Approved"
      : "Accepted, but its review is no longer approved";
  }
  switch (state) {
    case "draft":
      return "Draft, not reviewed";
    case "under-review":
      return "Under review";
    case "rejected":
      return "Rejected";
    case "withdrawn":
      return "Withdrawn";
    case "superseded":
      return "Replaced";
    case "pending-recheck":
      return "Needs another check";
  }
}

export function conclusionActionLabel(action: ConclusionAction): string {
  switch (action) {
    case "submit-for-review":
      return "Submit for review";
    case "accept":
      return "Accept";
    case "reject":
      return "Reject";
    case "withdraw":
      return "Withdraw";
    case "supersede":
      return "Replace";
  }
}

export function checkOutcomeLabel(outcome: CheckOutcome): string {
  switch (outcome) {
    case "passed":
      return "Check passed";
    case "failed":
      return "Check failed";
    case "not_run":
      return "Check not run";
  }
}

export function addressesQuestionLabel(value: AddressesQuestion): string {
  switch (value) {
    case "yes":
      return "Answers the question";
    case "no":
      return "Does not answer it";
    case "unclear":
      return "Unclear";
  }
}
