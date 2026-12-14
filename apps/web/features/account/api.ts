export type Account = {
  actorId: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
};

export type Session = {
  id: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
};

export type Invitation = {
  id: string;
  createdByActorId: string;
  note: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedByActorId: string | null;
  revokedAt: string | null;
};

export type ProjectPolicy = {
  participationRules: string;
  permittedTools: string[];
  evidenceCriteria: string;
  minIndependentReviewers: number;
  requireHumanDecision: boolean;
};

export type Role = "guest" | "member" | "reviewer" | "owner" | "admin";

export type VisibleProject = {
  id: string;
  originId: string;
  title: string;
  visibility: "public" | "private";
  createdAt: string;
  policy: ProjectPolicy;
  role: Role | null;
};

export type ProjectMember = {
  actorId: string;
  username: string;
  displayName: string;
  role: Role;
  suspended: boolean;
  createdAt: string;
};

export type PreviousOwnerRole = "member" | "reviewer" | "remove";

export class ApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
  }
}

type ErrorBody = {
  error?: { code?: unknown; message?: unknown };
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const errorBody = (body ?? {}) as ErrorBody;
    const code =
      typeof errorBody.error?.code === "string"
        ? errorBody.error.code
        : "request_failed";
    const message =
      typeof errorBody.error?.message === "string"
        ? errorBody.error.message
        : `That didn't work (error ${response.status}). Please try again.`;
    throw new ApiError(code, message);
  }
  return body as T;
}

function postJson(path: string, payload: unknown): Promise<unknown> {
  return request(path, { method: "POST", body: JSON.stringify(payload) });
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

export function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export async function getMe(): Promise<{
  account: Account | null;
  session: Session | null;
}> {
  return request<{ account: Account | null; session: Session | null }>(
    "/api/account/me",
  );
}

export async function signIn(input: {
  username: string;
  password: string;
  label?: string;
}): Promise<{ account: Account; session: Session }> {
  return postJson("/api/account/sign-in", input) as Promise<{
    account: Account;
    session: Session;
  }>;
}

export async function signOut(): Promise<{ ok: true }> {
  return postJson("/api/account/sign-out", {}) as Promise<{ ok: true }>;
}

export async function register(input: {
  inviteToken: string;
  username: string;
  displayName: string;
  password: string;
  label?: string;
}): Promise<{
  account: Account;
  session: Session;
  recoveryCodes: string[];
}> {
  return postJson("/api/account/register", input) as Promise<{
    account: Account;
    session: Session;
    recoveryCodes: string[];
  }>;
}

export async function recover(input: {
  username: string;
  recoveryToken: string;
  newPassword: string;
}): Promise<{ ok: true }> {
  return postJson("/api/account/recover", input) as Promise<{ ok: true }>;
}

export async function getSessions(): Promise<{
  sessions: Session[];
  currentSessionId: string;
}> {
  return request<{ sessions: Session[]; currentSessionId: string }>(
    "/api/account/sessions",
  );
}

export async function revokeSession(sessionId: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/account/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
}

export async function generateRecoveryCodes(): Promise<{
  recoveryCodes: string[];
}> {
  return postJson("/api/account/recovery-codes", {}) as Promise<{
    recoveryCodes: string[];
  }>;
}

export async function listInvitations(): Promise<{
  invitations: Invitation[];
}> {
  return request<{ invitations: Invitation[] }>("/api/admin/invitations");
}

export async function createInvitation(input: {
  note?: string;
  ttlSeconds?: number;
}): Promise<{ invitation: Invitation; token: string }> {
  return postJson("/api/admin/invitations", input) as Promise<{
    invitation: Invitation;
    token: string;
  }>;
}

export async function revokeInvitation(
  invitationId: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/admin/invitations/${encodeURIComponent(invitationId)}`,
    { method: "DELETE" },
  );
}

export async function listProjects(): Promise<{
  projects: VisibleProject[];
}> {
  return request<{ projects: VisibleProject[] }>("/api/projects");
}

export async function createProject(input: {
  title: string;
  visibility: "public" | "private";
  participationRules: string;
  permittedTools: string[];
  evidenceCriteria: string;
  minIndependentReviewers: number;
}): Promise<{ project: VisibleProject; policy: ProjectPolicy; role: Role }> {
  return postJson("/api/projects", input) as Promise<{
    project: VisibleProject;
    policy: ProjectPolicy;
    role: Role;
  }>;
}

export type ProjectMembersResponse = {
  project: {
    id: string;
    title: string;
    visibility: "public" | "private";
    policy: ProjectPolicy;
  };
  members: ProjectMember[];
  currentActorId: string;
  currentRole: string;
};

export async function getProjectMembers(
  projectId: string,
): Promise<ProjectMembersResponse> {
  return request<ProjectMembersResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/members`,
  );
}

export async function addProjectMember(
  projectId: string,
  input: { username: string; role: Role },
): Promise<{ member: ProjectMember }> {
  return postJson(
    `/api/projects/${encodeURIComponent(projectId)}/members`,
    input,
  ) as Promise<{ member: ProjectMember }>;
}

export async function removeProjectMember(
  projectId: string,
  actorId: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(actorId)}`,
    { method: "DELETE" },
  );
}

export async function transferOwnership(
  projectId: string,
  input: { username: string; previousOwnerRole: PreviousOwnerRole },
): Promise<{ ok: true }> {
  return postJson(
    `/api/projects/${encodeURIComponent(projectId)}/transfer-ownership`,
    input,
  ) as Promise<{ ok: true }>;
}
