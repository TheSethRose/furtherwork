import type {
  Provenance,
  RecordContent,
  ReuseTerms,
  RevisionRef,
} from "@furtherwork/contracts";
import { ApiError } from "../account/api";

export type { Provenance, RecordContent, ReuseTerms, RevisionRef };

export type TaskState =
  | "open"
  | "claimed"
  | "checkpointed"
  | "submitted"
  | "completed";

export type ReservationState =
  | "active"
  | "released"
  | "expired"
  | "superseded"
  | "consumed";

export type Availability = TaskState | "claimable";

export type TaskReservation = {
  reservationId: string;
  generation: number;
  claimantId: string;
  claimantKind: "human" | "agent";
  effectiveOwnerId: string;
  state: ReservationState;
  /** Active and not yet expired at the time of the read. */
  isLive: boolean;
  claimedAt: string;
  expiresAt: string;
  checkpointRef: RevisionRef | null;
  submittedRef: RevisionRef | null;
};

export type CheckpointNote = {
  inputs: string;
  method: string;
  output: string;
  uncertainty: string;
  failedConditions: string;
  nextOpenQuestion: string;
};

export type TaskCheckpoint = {
  checkpointId: string;
  reservationId: string;
  generation: number;
  revisionRef: RevisionRef;
  createdAt: string;
  note: CheckpointNote | null;
};

export type TaskLateDraft = {
  lateDraftId: string;
  staleReservationId: string;
  actorId: string;
  reason: string;
  draftRef: RevisionRef;
  createdAt: string;
};

export type TaskSummary = {
  taskId: string;
  projectId: string;
  title: string;
  state: TaskState;
  exclusive: boolean;
  claimable: boolean;
  topic: string | null;
  estimatedMinutes: number | null;
  skill: string | null;
  allocatedByActorId: string | null;
  createdAt: string;
  baseRevisionRef: RevisionRef | null;
  proposalRef: RevisionRef | null;
  /** The latest submitted revision. */
  evidenceRef: RevisionRef | null;
};

export type WorkQueueItem = TaskSummary & {
  latestReservation: TaskReservation | null;
  /** Where the next claimant would resume. */
  latestCheckpoint: TaskCheckpoint | null;
  lateDraftCount: number;
};

export type TaskDetail = TaskSummary & {
  /** Oldest first, as are the lists below. */
  reservations: TaskReservation[];
  checkpoints: TaskCheckpoint[];
  lateDrafts: TaskLateDraft[];
};

export type TaskClaim = {
  taskState: TaskState;
  reservation: TaskReservation;
  operationId: string;
  replayed: boolean;
};

export type SavedWork = TaskClaim & {
  accepted: true;
  revisionRef: RevisionRef;
};

/** The claim was lost, and the work was kept as its own draft. */
export class StaleReservationError extends ApiError {
  readonly lateDraftRef: RevisionRef;

  constructor(message: string, lateDraftRef: RevisionRef) {
    super("stale_reservation", message);
    this.name = "StaleReservationError";
    this.lateDraftRef = lateDraftRef;
  }
}

type ErrorBody = {
  error?: { code?: unknown; message?: unknown };
  lateDraftRef?: unknown;
};

function isRevisionRef(value: unknown): value is RevisionRef {
  const ref = Object(value) as Partial<RevisionRef>;
  return (
    typeof ref.originId === "string" &&
    typeof ref.recordId === "string" &&
    typeof ref.revisionId === "string"
  );
}

function toError(status: number, body: unknown): ApiError {
  const parsed = (body ?? {}) as ErrorBody;
  const code =
    typeof parsed.error?.code === "string"
      ? parsed.error.code
      : "request_failed";
  const message =
    typeof parsed.error?.message === "string"
      ? parsed.error.message
      : `Request failed (${status}).`;
  if (code === "stale_reservation" && isRevisionRef(parsed.lateDraftRef)) {
    return new StaleReservationError(message, parsed.lateDraftRef);
  }
  return new ApiError(code, message);
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw toError(response.status, body);
  return body as T;
}

const operationHeaders = (operationId: string) => ({
  "Idempotency-Key": operationId,
});

export type WorkQueueFilters = {
  projectId?: string | undefined;
  topic?: string | undefined;
  maxMinutes?: number | undefined;
  skill?: string | undefined;
  ownerActorId?: string | undefined;
  availability?: Availability | undefined;
  limit?: number | undefined;
};

export async function listWorkQueue(
  filters: WorkQueueFilters = {},
): Promise<{ items: WorkQueueItem[] }> {
  const params = new URLSearchParams();
  const set = (name: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") params.set(name, String(value));
  };
  set("projectId", filters.projectId);
  set("topic", filters.topic);
  set("maxMinutes", filters.maxMinutes);
  set("skill", filters.skill);
  set("ownerActorId", filters.ownerActorId);
  set("availability", filters.availability);
  set("limit", filters.limit);
  const query = params.toString();
  return requestJson(`/api/work/queue${query === "" ? "" : `?${query}`}`);
}

export async function getTaskDetail(
  taskId: string,
): Promise<{ task: TaskDetail }> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}`);
}

export type CreateTaskInput = {
  operationId: string;
  title: string;
  baseRevisionRef: RevisionRef;
  proposalRef?: RevisionRef | undefined;
  exclusive?: boolean | undefined;
  topic?: string | undefined;
  estimatedMinutes?: number | undefined;
  skill?: string | undefined;
};

export function createTask(
  projectId: string,
  input: CreateTaskInput,
): Promise<{
  taskId: string;
  taskState: TaskState;
  operationId: string;
  replayed: boolean;
}> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type CreateGapInput = {
  operationId: string;
  targetRef: RevisionRef;
  title: string;
  body: string;
  visibility: "public" | "private";
  reuseTerms: ReuseTerms;
  provenance: Provenance;
  resolvedWhen?: string[] | undefined;
};

export function createGap(
  projectId: string,
  input: CreateGapInput,
): Promise<{ operationId: string; replayed: boolean }> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/gaps`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type ProposalKind =
  | "challenge_question"
  | "branch_approach"
  | "request_tool"
  | "independent_repeat"
  | "general";

export type CreateProposalInput = {
  operationId: string;
  targetRef: RevisionRef;
  proposalKind: ProposalKind;
  /** The test the proposal must pass. */
  test: string;
  costEstimate: string;
  openIssueRef?: RevisionRef | undefined;
  title: string;
  body: string;
  visibility: "public" | "private";
  reuseTerms: ReuseTerms;
  provenance: Provenance;
};

export function createProposal(
  projectId: string,
  input: CreateProposalInput,
): Promise<{ operationId: string; replayed: boolean }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/proposals`,
    {
      method: "POST",
      headers: operationHeaders(input.operationId),
      body: JSON.stringify(input),
    },
  );
}

export type ClaimInput = {
  operationId: string;
  leaseSeconds?: number | undefined;
  resumeIfExpired?: boolean | undefined;
};

export function claimTask(
  taskId: string,
  input: ClaimInput,
): Promise<TaskClaim> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/claim`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type RenewInput = {
  operationId: string;
  reservationId: string;
  expectedGeneration: number;
  extendSeconds: number;
};

export function renewTaskClaim(
  taskId: string,
  input: RenewInput,
): Promise<TaskClaim> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/renew`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type HeldInput = {
  operationId: string;
  reservationId: string;
  expectedGeneration: number;
};

export function releaseTaskClaim(
  taskId: string,
  input: HeldInput,
): Promise<TaskClaim> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/release`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export function expireTaskClaim(
  taskId: string,
  input: { operationId: string; reservationId: string },
): Promise<TaskClaim> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/expire`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export type SaveWorkInput = HeldInput & {
  content: RecordContent;
  visibility: "public" | "private";
  reuseTerms: ReuseTerms;
  provenance: Provenance;
};

export function checkpointTaskWork(
  taskId: string,
  input: SaveWorkInput & { note: CheckpointNote },
): Promise<SavedWork> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/checkpoint`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export function submitTaskWork(
  taskId: string,
  input: SaveWorkInput & { basedOnRevisionId: string },
): Promise<SavedWork> {
  return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/submit`, {
    method: "POST",
    headers: operationHeaders(input.operationId),
    body: JSON.stringify(input),
  });
}

export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

/** The revision page needs the project, so callers pass the task's project. */
export function revisionPath(projectId: string, ref: RevisionRef): string {
  return `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}/revisions/${encodeURIComponent(ref.revisionId)}`;
}

export function stateLabel(state: TaskState): string {
  return state[0]?.toUpperCase() + state.slice(1);
}
