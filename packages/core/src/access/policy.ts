import type { Role, Visibility } from "@furtherwork/contracts";

export const ACCESS_ACTIONS = [
  "project.read",
  "project.policy.update",
  "project.membership.manage",
  "project.ownership.transfer",
  "record.read",
  "record.create",
  "record.revise",
  "revision.link",
  "task.claim",
  "review.decide",
  "conclusion.accept",
  "grant.manage",
  "admin.invitations.manage",
  "admin.accounts.suspend",
  "admin.recovery.issue",
] as const;

export type AccessAction = (typeof ACCESS_ACTIONS)[number];

export const AGENT_FORBIDDEN_ACTIONS: ReadonlySet<AccessAction> = new Set([
  "project.policy.update",
  "project.membership.manage",
  "project.ownership.transfer",
  "review.decide",
  "conclusion.accept",
  "grant.manage",
  "admin.invitations.manage",
  "admin.accounts.suspend",
  "admin.recovery.issue",
]);

export type AccessPrincipal =
  | { kind: "anonymous" }
  | {
      kind: "human";
      actorId: string;
      isAdmin: boolean;
      suspended: boolean;
      projectRole: Role | null;
    }
  | {
      kind: "agent";
      actorId: string;
      ownerId: string;
      suspended: boolean;
      ownerSuspended: boolean;
      ownerProjectRole: Role | null;
      grantedActions: readonly AccessAction[];
      grantActive: boolean;
    };

export interface AccessContext {
  action: AccessAction;
  projectVisibility?: Visibility;
  recordVisibility?: Visibility;
  targetProjectVisibility?: Visibility;
  targetRecordVisibility?: Visibility;
  targetProjectRole?: Role | null;
  targetGrantActive?: boolean;
  targetGrantedActions?: readonly AccessAction[];
  authorId?: string;
  authorEffectiveOwnerId?: string;
}

export type AccessDenialReason =
  | "account_suspended"
  | "unauthenticated"
  | "admin_required"
  | "insufficient_role"
  | "self_review"
  | "same_effective_owner"
  | "missing_context"
  | "agent_forbidden"
  | "grant_inactive"
  | "grant_not_permitted"
  | "target_not_readable";

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; reason: AccessDenialReason };

const PROJECT_ROLE_ACTIONS: Record<Role, ReadonlySet<AccessAction>> = {
  guest: new Set(["project.read", "record.read"]),
  member: new Set([
    "project.read",
    "record.read",
    "record.create",
    "record.revise",
    "revision.link",
    "task.claim",
  ]),
  reviewer: new Set([
    "project.read",
    "record.read",
    "record.create",
    "record.revise",
    "revision.link",
    "task.claim",
    "review.decide",
    "conclusion.accept",
  ]),
  owner: new Set([
    "project.read",
    "record.read",
    "record.create",
    "record.revise",
    "revision.link",
    "task.claim",
    "review.decide",
    "conclusion.accept",
    "project.policy.update",
    "project.membership.manage",
    "project.ownership.transfer",
    "grant.manage",
  ]),
  // A project "admin" may read, and nothing else: no writes, reviews,
  // conclusions, ownership transfer, or grant management.
  admin: new Set(["project.read", "record.read"]),
};

export function roleAllowsAction(role: Role, action: AccessAction): boolean {
  return PROJECT_ROLE_ACTIONS[role].has(action);
}

export function isAgentAllowedAction(action: AccessAction): boolean {
  return !AGENT_FORBIDDEN_ACTIONS.has(action);
}

const ADMIN_ACTIONS: ReadonlySet<AccessAction> = new Set([
  "admin.invitations.manage",
  "admin.accounts.suspend",
  "admin.recovery.issue",
]);

const REVIEW_ACTIONS: ReadonlySet<AccessAction> = new Set([
  "review.decide",
  "conclusion.accept",
]);

const allow = (): AccessDecision => ({ allowed: true });
const deny = (reason: AccessDenialReason): AccessDecision => ({
  allowed: false,
  reason,
});

const isPublicProjectRead = (context: AccessContext): boolean =>
  context.action === "project.read" && context.projectVisibility === "public";

const isPublicRecordRead = (context: AccessContext): boolean =>
  context.action === "record.read" &&
  context.projectVisibility === "public" &&
  context.recordVisibility === "public";

/**
 * Target readability for a cross-project revision.link, after source write
 * permission has been established. Both target visibilities are required
 * context; missing either is a default deny.
 */
function canReadLinkTarget(
  principal: AccessPrincipal,
  context: AccessContext,
): AccessDecision {
  if (
    context.targetProjectVisibility === undefined ||
    context.targetRecordVisibility === undefined
  ) {
    return deny("missing_context");
  }
  if (
    context.targetProjectVisibility === "public" &&
    context.targetRecordVisibility === "public"
  ) {
    return allow();
  }
  if (
    principal.kind === "human" &&
    context.targetProjectRole !== null &&
    context.targetProjectRole !== undefined
  ) {
    return allow();
  }
  if (
    principal.kind === "agent" &&
    context.targetGrantActive === true &&
    context.targetGrantedActions?.includes("record.read") &&
    context.targetProjectRole !== null &&
    context.targetProjectRole !== undefined
  ) {
    return allow();
  }
  return deny("target_not_readable");
}

function authorizeHuman(
  principal: Extract<AccessPrincipal, { kind: "human" }>,
  context: AccessContext,
): AccessDecision {
  const { action } = context;
  if (ADMIN_ACTIONS.has(action)) {
    return principal.isAdmin ? allow() : deny("admin_required");
  }
  if (REVIEW_ACTIONS.has(action)) {
    if (
      principal.projectRole !== "reviewer" &&
      principal.projectRole !== "owner"
    ) {
      return deny("insufficient_role");
    }
    if (
      context.authorId === undefined ||
      context.authorEffectiveOwnerId === undefined
    ) {
      return deny("missing_context");
    }
    if (principal.actorId === context.authorId) {
      return deny("self_review");
    }
    if (principal.actorId === context.authorEffectiveOwnerId) {
      return deny("same_effective_owner");
    }
    return allow();
  }
  if (principal.projectRole !== null) {
    if (!roleAllowsAction(principal.projectRole, action)) {
      return deny("insufficient_role");
    }
    if (action === "revision.link") {
      return canReadLinkTarget(principal, context);
    }
    return allow();
  }
  // No project membership (including an instance admin with no membership):
  // public reads only, never private reads or writes.
  if (isPublicProjectRead(context) || isPublicRecordRead(context)) {
    return allow();
  }
  if (
    (action === "project.read" && context.projectVisibility === undefined) ||
    (action === "record.read" &&
      (context.projectVisibility === undefined ||
        context.recordVisibility === undefined))
  ) {
    return deny("missing_context");
  }
  return deny("insufficient_role");
}

function authorizeAgent(
  principal: Extract<AccessPrincipal, { kind: "agent" }>,
  context: AccessContext,
): AccessDecision {
  const { action } = context;
  if (AGENT_FORBIDDEN_ACTIONS.has(action)) {
    return deny("agent_forbidden");
  }
  if (!principal.grantActive) {
    return deny("grant_inactive");
  }
  if (principal.actorId === principal.ownerId) {
    return deny("grant_not_permitted");
  }
  if (!principal.grantedActions.includes(action)) {
    return deny("grant_not_permitted");
  }
  // Strict intersection: the owner's project role must also allow the
  // action. Public reads get no shortcut around grant or role checks.
  if (
    principal.ownerProjectRole === null ||
    !roleAllowsAction(principal.ownerProjectRole, action)
  ) {
    return deny("insufficient_role");
  }
  if (action === "revision.link") {
    return canReadLinkTarget(principal, context);
  }
  return allow();
}

export function authorizeAction(
  principal: AccessPrincipal,
  context: AccessContext,
): AccessDecision {
  if (principal.kind === "human" && principal.suspended) {
    return deny("account_suspended");
  }
  if (
    principal.kind === "agent" &&
    (principal.suspended || principal.ownerSuspended)
  ) {
    return deny("account_suspended");
  }
  if (principal.kind === "anonymous") {
    if (isPublicProjectRead(context) || isPublicRecordRead(context)) {
      return allow();
    }
    return deny("unauthenticated");
  }
  return principal.kind === "human"
    ? authorizeHuman(principal, context)
    : authorizeAgent(principal, context);
}
