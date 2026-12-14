import type { Id, Role, Visibility } from "@furtherwork/contracts";
import type { Tx } from "@furtherwork/db/operations";
import type { Authorize } from "@furtherwork/db/revisions";
import type postgres from "postgres";
import {
  ACCESS_ACTIONS,
  type AccessAction,
  type AccessContext,
  type AccessDecision,
  type AccessPrincipal,
  authorizeAction,
} from "./policy";

export interface DbAuthRequest {
  /** Null is an anonymous visitor. */
  actorId: Id | null;
  /** Optional grant scope for bearer-authenticated agents. */
  grantId?: Id;
  action: AccessAction;
  projectId?: Id;
  recordVisibility?: Visibility;
  /** The link target's project and visibility, for `revision.link`. */
  targetProjectId?: Id;
  targetRecordVisibility?: Visibility;
  authorId?: Id;
  authorEffectiveOwnerId?: Id;
}

interface ActorRow {
  id: Id;
  kind: "human" | "agent";
  ownerId: Id | null;
  suspended: boolean;
}

interface Rights {
  role: Role | null;
  /** Null when no grant is live. */
  grantedActions: AccessAction[] | null;
}

const isAccessAction = (value: string): value is AccessAction =>
  (ACCESS_ACTIONS as readonly string[]).includes(value);

async function loadVisibility(
  q: postgres.ISql,
  projectId: Id | undefined,
): Promise<Visibility | undefined> {
  if (projectId === undefined) return undefined;
  const [row] = await q<{ visibility: Visibility }[]>`
    select visibility from projects where id = ${projectId} for share`;
  return row?.visibility;
}

/** The actor and, for an agent, its owner. */
async function loadActors(q: postgres.ISql, actorId: Id): Promise<ActorRow[]> {
  return q<ActorRow[]>`
    select id, kind, owner_id as "ownerId",
      suspended_at is not null as suspended
    from actors
    where id = ${actorId}
      or id = (select owner_id from actors where id = ${actorId})
    order by id
    for share`;
}

async function loadIsAdmin(q: postgres.ISql, actorId: Id): Promise<boolean> {
  const [row] = await q<{ isAdmin: boolean }[]>`
    select is_admin as "isAdmin" from local_accounts
    where actor_id = ${actorId} for share`;
  return row?.isAdmin ?? false;
}

/** A person's role, plus what that person's agent may do when one is named. */
async function loadRights(
  q: postgres.ISql,
  projectId: Id | undefined,
  personId: Id,
  agentId: Id | null,
  grantId?: Id,
): Promise<Rights> {
  if (projectId === undefined) return { role: null, grantedActions: null };
  const [membership] = await q<{ role: Role }[]>`
    select role from memberships
    where project_id = ${projectId} and actor_id = ${personId} for share`;
  const role = membership?.role ?? null;
  if (agentId === null) return { role, grantedActions: null };
  // clock_timestamp(), because now() stands still during a lock wait.
  const grants =
    grantId !== undefined
      ? await q<{ actions: string[] }[]>`
          select g.actions from agent_grants g
          left join agent_grant_limits l on l.grant_id = g.id
          where g.id = ${grantId} and g.project_id = ${projectId}
            and g.agent_id = ${agentId} and g.owner_id = ${personId}
            and g.revoked_at is null and g.expires_at > clock_timestamp()
            and l.paused_at is null
          order by g.id
          for share of g`
      : await q<{ actions: string[] }[]>`
          select g.actions from agent_grants g
          left join agent_grant_limits l on l.grant_id = g.id
          where g.project_id = ${projectId} and g.agent_id = ${agentId}
            and g.owner_id = ${personId} and g.revoked_at is null
            and g.expires_at > clock_timestamp() and l.paused_at is null
          order by g.id
          for share of g`;
  const actions = grants.flatMap((grant) => grant.actions);
  return {
    role,
    grantedActions: grants.length > 0 ? actions.filter(isAccessAction) : null,
  };
}

/**
 * Decides one access from current rows. Inside a transaction the rows stay
 * share-locked, so a revocation waits for that transaction or stops it.
 */
export async function authorizeDbAction(
  q: postgres.Sql | Tx,
  request: DbAuthRequest,
): Promise<AccessDecision> {
  const { actorId, action, projectId, targetProjectId } = request;
  const actors = actorId === null ? [] : await loadActors(q, actorId);
  const projectVisibility = await loadVisibility(q, projectId);
  if (projectId !== undefined && projectVisibility === undefined) {
    return { allowed: false, reason: "missing_context" };
  }
  const targetProjectVisibility =
    targetProjectId === projectId
      ? projectVisibility
      : await loadVisibility(q, targetProjectId);
  const { recordVisibility, targetRecordVisibility } = request;
  const { authorId, authorEffectiveOwnerId } = request;
  const context: AccessContext = {
    action,
    ...(projectVisibility && { projectVisibility }),
    ...(recordVisibility && { recordVisibility }),
    ...(targetProjectVisibility && { targetProjectVisibility }),
    ...(targetRecordVisibility && { targetRecordVisibility }),
    ...(authorId && { authorId }),
    ...(authorEffectiveOwnerId && { authorEffectiveOwnerId }),
  };
  if (actorId === null) return authorizeAction({ kind: "anonymous" }, context);

  const actor = actors.find(({ id }) => id === actorId);
  if (!actor) return { allowed: false, reason: "unauthenticated" };
  const owner = actors.find(({ id }) => id === actor.ownerId);
  const personId = owner?.id ?? actorId;
  const agentId = actor.kind === "agent" ? actorId : null;
  const rights = await loadRights(
    q,
    projectId,
    personId,
    agentId,
    request.grantId,
  );
  const target =
    targetProjectId === projectId
      ? rights
      : await loadRights(q, targetProjectId, personId, agentId);

  const principal: AccessPrincipal =
    actor.kind === "human"
      ? {
          kind: "human",
          actorId,
          isAdmin: await loadIsAdmin(q, actorId),
          suspended: actor.suspended,
          projectRole: rights.role,
        }
      : {
          kind: "agent",
          actorId,
          ownerId: personId,
          suspended: actor.suspended,
          ownerSuspended: owner?.suspended ?? true,
          ownerProjectRole: rights.role,
          grantedActions: rights.grantedActions ?? [],
          grantActive: rights.grantedActions !== null,
        };
  return authorizeAction(principal, {
    ...context,
    targetProjectRole: target.role,
    targetGrantActive: target.grantedActions !== null,
    targetGrantedActions: target.grantedActions ?? [],
  });
}

/** Connects record writes to the live policy, replays included. */
export function createDbRevisionAuthorizer(): Authorize {
  return async (tx, contributor, request) => {
    const { actorId } = contributor.actor;
    const { action, projectId } = request;
    const scope =
      action === "revision.link"
        ? {
            projectId: request.fromProjectId,
            recordVisibility: request.fromVisibility,
            targetProjectId: projectId,
            targetRecordVisibility: request.targetVisibility,
          }
        : {
            projectId,
            recordVisibility:
              action === "record.revise"
                ? request.currentVisibility
                : request.visibility,
          };
    return (await authorizeDbAction(tx, { actorId, action, ...scope })).allowed;
  };
}
