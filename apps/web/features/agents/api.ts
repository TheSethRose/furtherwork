import { ApiError } from "../account/api";

/** Every date arrives as an ISO string. No credential hash is ever sent. */

export type AgentLimits = {
  /** UTC hour. The window includes the start hour and excludes the end hour. */
  allowedStartHour: number | null;
  allowedEndHour: number | null;
  maxConcurrency: number;
  maxRequestsPerHour: number;
  maxWorkSubmissionsPerDay: number;
};

export type Agent = {
  agentId: string;
  ownerId: string;
  displayName: string;
  suspended: boolean;
  createdAt: string;
};

export type AgentCredentialSummary = {
  credentialId: string;
  tokenPrefix: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
};

export type AgentGrant = {
  grantId: string;
  agentId: string;
  ownerId: string;
  projectId: string;
  actions: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  pausedAt: string | null;
  limits: AgentLimits;
};

export type OwnedAgent = Agent & {
  grants: (AgentGrant & {
    activeCredentials: AgentCredentialSummary[];
  })[];
};

/** Shown once. Only the hash is stored, so it can never be read again. */
export type IssuedCredential = {
  credentialId: string;
  tokenPrefix: string;
  token: string;
};

/** Mirrors `SERVER_ENFORCEMENT_BOUNDARY` from `@furtherwork/core/agents`. */
export type EnforcementBoundary = {
  serverEnforced: string[];
  ownerRunnerOwned: string[];
};

export type ProjectAutomationControls = {
  projectId: string;
  automatedSubmissionsSuspended: boolean;
  maxUnresolvedReviews: number;
  retryAfterSeconds: number;
};

export type GrantLimitsInput = {
  allowedStartHour?: number | null;
  allowedEndHour?: number | null;
  maxConcurrency?: number;
  maxRequestsPerHour?: number;
  maxWorkSubmissionsPerDay?: number;
};

export type ProjectAutomationChanges = {
  automatedSubmissionsSuspended?: boolean;
  maxUnresolvedReviews?: number;
  retryAfterSeconds?: number;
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

// Reads

export function listOwnerAgents(): Promise<{
  agents: OwnedAgent[];
  actions: string[];
  enforcementBoundary: EnforcementBoundary;
}> {
  return requestJson("/api/agents");
}

// Agents

export function registerAgent(input: {
  displayName: string;
}): Promise<{ agent: Agent }> {
  return requestJson("/api/agents", {
    method: "POST",
    body: JSON.stringify({ displayName: input.displayName }),
  });
}

// Grants and credentials

export function issueAgentGrant(input: {
  agentId: string;
  projectId: string;
  actions: string[];
  expiresAt: string;
  limits?: GrantLimitsInput;
}): Promise<{ grant: AgentGrant } & IssuedCredential> {
  return requestJson("/api/agents/grants", {
    method: "POST",
    body: JSON.stringify({
      agentId: input.agentId,
      projectId: input.projectId,
      actions: input.actions,
      expiresAt: input.expiresAt,
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    }),
  });
}

export function revokeAllOwnerGrants(input: {
  agentId?: string;
}): Promise<{ revoked: number }> {
  const params = new URLSearchParams();
  if (input.agentId !== undefined && input.agentId !== "") {
    params.set("agentId", input.agentId);
  }
  const query = params.toString();
  return requestJson(`/api/agents/grants${query === "" ? "" : `?${query}`}`, {
    method: "DELETE",
  });
}

export function revokeAgentGrant(
  grantId: string,
): Promise<{ grantId: string; revoked: boolean }> {
  return requestJson(`/api/agents/grants/${encodeURIComponent(grantId)}`, {
    method: "DELETE",
  });
}

export function setAgentGrantPaused(
  grantId: string,
  paused: boolean,
): Promise<{ grantId: string; paused: boolean }> {
  return requestJson(`/api/agents/grants/${encodeURIComponent(grantId)}`, {
    method: "PATCH",
    body: JSON.stringify({ paused }),
  });
}

export function rotateAgentCredential(
  grantId: string,
): Promise<{ grantId: string; expiresAt: string } & IssuedCredential> {
  return requestJson(
    `/api/agents/grants/${encodeURIComponent(grantId)}/rotate`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

// Project automation controls

export function setProjectAutomationControls(
  projectId: string,
  changes: ProjectAutomationChanges,
): Promise<{ controls: ProjectAutomationControls }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/automation`,
    { method: "POST", body: JSON.stringify(changes) },
  );
}

// Labels

const ACTION_LABELS: Record<string, string> = {
  "project.read": "Read project",
  "record.read": "Read records",
  "record.create": "Create records",
  "record.revise": "Edit records",
  "revision.link": "Link records",
  "task.claim": "Claim tasks",
};

export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

const BOUNDARY_LABELS: Record<string, string> = {
  time_windows: "Allowed hours",
  concurrency_slots: "Tasks at once",
  hourly_request_quota: "Requests per hour",
  daily_submission_limit: "Submissions per day",
  project_review_backlog_cap: "Open review limit",
  grant_revocation_and_expiry: "Ending access",
  live_owner_role_intersection: "An agent can never do more than its owner",
  model_api_spend: "AI model costs",
  token_budgets: "AI token limits",
  local_compute: "Your computer's resources",
  prompt_handling: "What the agent is told",
};

export function boundaryLabel(key: string): string {
  return BOUNDARY_LABELS[key] ?? key;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}
