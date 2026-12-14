import type {
  Provenance,
  RecordContent,
  RecordKind,
  Relation,
  ReuseTerms,
  RevisionRef,
  Visibility,
} from "@furtherwork/contracts";
import { ApiError } from "../account/api";

export type StoredConclusionState =
  | "draft"
  | "under-review"
  | "accepted"
  | "rejected"
  | "withdrawn"
  | "superseded"
  | "pending-recheck";

export type ImpactStatus = "pending" | "rechecked" | "repaired" | "withdrawn";

export type ImpactResolution = "rechecked" | "repaired" | "withdrawn";

/** `upstream` is null and `upstreamRedacted` true when the viewer may not read
 *  what was corrected, so no private detail ever reaches the page. */
export type ConclusionImpact = {
  correctionId: string;
  conclusionId: string;
  status: ImpactStatus;
  resolvedByRef: RevisionRef | null;
  createdAt: string;
  resolvedAt: string | null;
  upstreamRedacted: boolean;
  upstream: {
    projectId: string;
    targetRef: RevisionRef;
    correctionRef: RevisionRef;
    note: string | null;
  } | null;
};

export type InboxNotification = {
  projectId: string;
  projectTitle: string;
  changeSeq: number;
  type: string;
  revisionRef: RevisionRef | null;
  /** The revision's title, when the viewer may read it. */
  title: string | null;
  taskId: string | null;
  reviewId: string | null;
  readAt: string | null;
  createdAt: string;
};

export type ProjectSubscription = {
  projectId: string;
  projectTitle: string;
  muted: boolean;
  updatedAt: string;
};

/** One exact revision. `citation` is text that stands on its own. */
export type CitedRevision = {
  ref: RevisionRef;
  kind: RecordKind;
  title: string;
  citation: string;
  isCurrent: boolean;
};

export type CompetingAnswer = CitedRevision & {
  conclusionId: string | null;
  state: StoredConclusionState | null;
  pendingRecheck: boolean;
  unreviewed: boolean;
  contradicts: RevisionRef[];
};

export type SupportItem = CitedRevision & {
  conclusionId: string | null;
  supports: RevisionRef[];
};

export type Objection =
  | {
      type: "dissent";
      dissentId: string;
      reviewId: string;
      against: RevisionRef;
      createdAt: string;
    }
  | ({ type: "contradiction"; against: RevisionRef } & CitedRevision);

export type QuestionSummary = {
  question: CitedRevision & { body: string };
  competingAnswers: CompetingAnswer[];
  strongestSupport: SupportItem[];
  unresolvedObjections: Objection[];
  failedAttempts: CitedRevision[];
  openGaps: CitedRevision[];
  pendingCorrectionCount: number;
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

export function getQuestionSummary(
  recordId: string,
  originId?: string,
): Promise<{ summary: QuestionSummary }> {
  const params = new URLSearchParams();
  if (originId !== undefined && originId !== "") {
    params.set("originId", originId);
  }
  const query = params.toString();
  return requestJson(
    `/api/questions/${encodeURIComponent(recordId)}/summary${query === "" ? "" : `?${query}`}`,
  );
}

export function listConclusionImpacts(
  conclusionId: string,
): Promise<{ impacts: ConclusionImpact[] }> {
  return requestJson(
    `/api/conclusions/${encodeURIComponent(conclusionId)}/impacts`,
  );
}

export function listInbox(
  options: { unreadOnly?: boolean; limit?: number } = {},
): Promise<{ notifications: InboxNotification[] }> {
  const params = new URLSearchParams();
  if (options.unreadOnly === true) params.set("unreadOnly", "true");
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const query = params.toString();
  return requestJson(`/api/inbox${query === "" ? "" : `?${query}`}`);
}

export function listSubscriptions(): Promise<{
  subscriptions: ProjectSubscription[];
}> {
  return requestJson("/api/subscriptions");
}

// Writes

export type RecordCorrectionBody = {
  operationId: string;
  targetRef: RevisionRef;
  content: RecordContent;
  visibility: Visibility;
  reuseTerms: ReuseTerms;
  provenance: Provenance;
  links?: { relation: Relation; to: RevisionRef }[] | undefined;
  note?: string | undefined;
  taskId?: string | undefined;
  reviewId?: string | undefined;
};

export function recordCorrection(
  projectId: string,
  input: RecordCorrectionBody,
): Promise<{
  correctionId: string;
  correctionRef: RevisionRef;
  affectedConclusionIds: string[];
  affectedRevisionCount: number;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/corrections`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

export type ResolveImpactBody = {
  operationId: string;
  conclusionId: string;
  resolution: ImpactResolution;
  reviewId?: string | undefined;
  replacementRevisionRef?: RevisionRef | undefined;
};

export function resolveCorrectionImpact(
  correctionId: string,
  input: ResolveImpactBody,
): Promise<{
  correctionId: string;
  conclusionId: string;
  resolution: ImpactResolution;
  state: StoredConclusionState;
  pendingImpactCount: number;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(
    `/api/corrections/${encodeURIComponent(correctionId)}/resolve`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

export function markNotificationRead(input: {
  projectId: string;
  changeSeq: number;
}): Promise<{ readAt: string }> {
  return requestJson("/api/inbox/read", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function setProjectSubscription(input: {
  projectId: string;
  muted: boolean;
}): Promise<{ projectId: string; muted: boolean }> {
  return requestJson("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify(input),
  });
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

const CHANGE_LABELS: Record<string, string> = {
  "record.created": "Record created",
  "record.revised": "Record edited",
  "record.withdrawn": "Record withdrawn",
  "record.imported": "Record imported",
  "task.created": "Task added",
  "task.claimed": "Task claimed",
  "task.checkpointed": "Task progress saved",
  "task.submitted": "Task work submitted",
  "task.released": "Claim on a task released",
  "task.expired": "Claim on a task ended",
  "task.renewed": "Claim on a task extended",
  "review.requested": "Review requested",
  "review.assigned": "Reviewer assigned",
  "review.reported": "Review report added",
  "review.decided": "Review decision made",
  "review.recused": "Reviewer stepped back",
  "conclusion.created": "Conclusion saved as a draft",
  "conclusion.submit_for_review": "Conclusion sent for review",
  "conclusion.accept": "Conclusion accepted",
  "conclusion.reject": "Conclusion rejected",
  "conclusion.withdraw": "Conclusion withdrawn",
  "conclusion.supersede": "Conclusion replaced",
  "correction.applied": "Correction recorded",
  "correction.resolved": "Correction dealt with",
  "source.resolved": "Duplicate source decided",
  "method.withdrawn": "Method withdrawn",
  "tool.withdrawn": "Tool withdrawn",
  "project.created": "Project created",
  "project.policy_updated": "Project rules changed",
  "project.ownership_transferred": "Project owner changed",
  "project.automation_updated": "Agent limits changed",
  "agent.registered": "Agent registered",
  "agent.grant_issued": "Agent given access",
  "agent.grant_paused": "Agent access paused",
  "agent.grant_resumed": "Agent access resumed",
  "agent.grant_revoked": "Agent access revoked",
  "agent.credential_rotated": "Agent access key replaced",
};

/** Says what changed. A type this list does not know shows its raw code. */
export function changeLabel(type: string): string {
  return CHANGE_LABELS[type] ?? type;
}

export function impactStatusLabel(status: ImpactStatus): string {
  switch (status) {
    case "pending":
      return "Needs another check";
    case "rechecked":
      return "Checked again";
    case "repaired":
      return "Repaired";
    case "withdrawn":
      return "Withdrawn";
  }
}

export function conclusionStateLabel(state: StoredConclusionState): string {
  switch (state) {
    case "draft":
      return "Draft, not reviewed";
    case "under-review":
      return "Under review";
    case "accepted":
      return "Accepted";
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
