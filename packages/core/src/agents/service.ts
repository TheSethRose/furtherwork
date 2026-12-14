import { randomUUID } from "node:crypto";
import { type Id, idSchema, type Role } from "@furtherwork/contracts";
import { requestDigest, type Tx } from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction } from "../access/authorize";
import { generateOpaqueToken, hashOpaqueToken } from "../access/password";
import {
  ACCESS_ACTIONS,
  type AccessAction,
  isAgentAllowedAction,
  roleAllowsAction,
} from "../access/policy";

const errors = {
  invalid_input: [400, "Input is invalid"],
  forbidden: [403, "You do not have permission to do this"],
  not_found: [404, "Target does not exist"],
  invalid_credential: [401, "Agent credential is invalid"],
  grant_revoked: [403, "Grant was revoked"],
  grant_expired: [403, "Grant has expired"],
  grant_paused: [403, "Grant is paused"],
  outside_time_window: [403, "Grant is not usable at this hour"],
  concurrency_limit: [429, "Grant has no free capacity slot"],
  quota_exceeded: [429, "Grant has used its quota"],
  automation_suspended: [403, "Project has suspended automated submissions"],
  review_backlog_full: [
    429,
    "Project review queue is full; keep saved checkpoints and retry later",
  ],
  busy: [503, "Concurrent changes collided; try again"],
  storage_failure: [500, "Database rejected the request"],
} as const;
export type AgentErrorCode = keyof typeof errors;

/** Never carries tokens, SQL, parameters, or row data. */
export class AgentError extends Error {
  override readonly name = "AgentError";
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(
    readonly code: AgentErrorCode,
    options: { retryAfterSeconds?: number } = {},
  ) {
    super(errors[code][1]);
    this.status = errors[code][0];
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

/** What this server guarantees, and what only the owner's runner can. */
export const SERVER_ENFORCEMENT_BOUNDARY = {
  serverEnforced: [
    "time_windows",
    "concurrency_slots",
    "hourly_request_quota",
    "daily_submission_limit",
    "project_review_backlog_cap",
    "grant_revocation_and_expiry",
    "live_owner_role_intersection",
  ],
  ownerRunnerOwned: [
    "model_api_spend",
    "token_budgets",
    "local_compute",
    "prompt_handling",
  ],
} as const;

const TOKEN_PREFIX = "fw_ag_";
const SHOWN_TOKEN_CHARS = TOKEN_PREFIX.length + 8;

export interface AgentLimits {
  /** UTC. The window includes the start hour and excludes the end hour. */
  allowedStartHour: number | null;
  allowedEndHour: number | null;
  maxConcurrency: number;
  /** Counts submissions too. */
  maxRequestsPerHour: number;
  maxWorkSubmissionsPerDay: number;
}
export interface Agent {
  agentId: Id;
  ownerId: Id;
  displayName: string;
  suspended: boolean;
  createdAt: Date;
}
export interface AgentGrant {
  grantId: Id;
  agentId: Id;
  ownerId: Id;
  projectId: Id;
  actions: AccessAction[];
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  pausedAt: Date | null;
  limits: AgentLimits;
}
export interface AgentCredentialSummary {
  credentialId: Id;
  tokenPrefix: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}
export interface IssuedCredential {
  credentialId: Id;
  tokenPrefix: string;
  /** Shown once. Only its hash is stored. */
  token: string;
}
export interface OwnedAgent extends Agent {
  grants: (AgentGrant & { activeCredentials: AgentCredentialSummary[] })[];
}
export interface AuthenticatedAgent {
  grantId: Id;
  agentId: Id;
  ownerId: Id;
  projectId: Id;
  effectiveActions: AccessAction[];
  limits: AgentLimits;
  enforcementBoundary: typeof SERVER_ENFORCEMENT_BOUNDARY;
}
export interface ProjectAutomationControls {
  projectId: Id;
  automatedSubmissionsSuspended: boolean;
  maxUnresolvedReviews: number;
  retryAfterSeconds: number;
}

const hour = z.int().min(0).max(23);
const count = z.int().min(1).max(2_147_483_647);
const registerSchema = z.strictObject({
  ownerActorId: idSchema,
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((name) => name.isWellFormed() && !name.includes("\0")),
});
const limitsSchema = z
  .strictObject({
    allowedStartHour: hour.nullable().default(null),
    allowedEndHour: hour.nullable().default(null),
    maxConcurrency: count.default(1),
    maxRequestsPerHour: count.default(120),
    maxWorkSubmissionsPerDay: count.default(20),
  })
  // Equal hours could mean never or always, so they are rejected.
  .refine(({ allowedStartHour: start, allowedEndHour: end }) =>
    start === null || end === null ? start === end : start !== end,
  );
const issueSchema = z.strictObject({
  ownerActorId: idSchema,
  agentId: idSchema,
  projectId: idSchema,
  actions: z.array(z.enum(ACCESS_ACTIONS)).min(1),
  expiresAt: z.date(),
  limits: limitsSchema.prefault({}),
});
const ownedGrantSchema = z.strictObject({
  ownerActorId: idSchema,
  grantId: idSchema,
});
const rotateSchema = ownedGrantSchema.extend({
  expiresAt: z.date().optional(),
});
const pauseSchema = ownedGrantSchema.extend({ paused: z.boolean() });
const revokeAllSchema = z.strictObject({
  ownerActorId: idSchema,
  agentId: idSchema.optional(),
});
const reserveSchema = z.strictObject({
  grantId: idSchema,
  operationId: idSchema,
  kind: z.enum(["request", "submission"]),
  leaseSeconds: z.int().min(1).max(86_400).default(300),
  nowUtcHour: hour.optional(),
});
const releaseSchema = z.strictObject({ grantId: idSchema, slotId: idSchema });
const controlsSchema = z
  .strictObject({
    actorId: idSchema,
    projectId: idSchema,
    automatedSubmissionsSuspended: z.boolean().optional(),
    maxUnresolvedReviews: count.optional(),
    retryAfterSeconds: count.optional(),
  })
  .refine(
    (input) =>
      input.automatedSubmissionsSuspended !== undefined ||
      input.maxUnresolvedReviews !== undefined ||
      input.retryAfterSeconds !== undefined,
  );

export type RegisterAgentInput = z.input<typeof registerSchema>;
export type IssueAgentGrantInput = z.input<typeof issueSchema>;
export type RotateAgentCredentialInput = z.input<typeof rotateSchema>;
export type ReserveAgentCapacityInput = z.input<typeof reserveSchema>;
export type SetProjectAutomationControlsInput = z.input<typeof controlsSchema>;

function parse<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new AgentError("invalid_input");
  return result.data;
}

/** One transaction. A statement that waited on a lock sees what was committed. */
async function transact<Result>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  try {
    return (await sql.begin("isolation level read committed", work)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new AgentError(busy ? "busy" : "storage_failure");
  }
}

/** An audit event must name an operation, so this writes both. */
async function recordAuditEvent(
  tx: Tx,
  actorId: Id,
  action: string,
  projectId: Id | null,
  request: object,
): Promise<void> {
  const operationId = randomUUID();
  await tx`insert into operations (actor_id, id, request_sha256)
    values (${actorId}, ${operationId},
      ${requestDigest({ action, projectId, ...request })})`;
  await tx`insert into audit_events (id, actor_id, operation_id, project_id, action)
    values (${randomUUID()}, ${actorId}, ${operationId}, ${projectId}, ${action})`;
  await tx`update operations set response_status = 201, completed_at = now()
    where actor_id = ${actorId} and id = ${operationId}`;
}

// Locks go actors, project, membership, grant, then the grant's own rows. Record
// writes use the same order.

async function requireOwner(tx: Tx, ownerActorId: Id): Promise<void> {
  const rows = await tx`
    select from local_accounts a join actors p on p.id = a.actor_id
    where a.actor_id = ${ownerActorId} and p.suspended_at is null
    for share`;
  if (rows.length === 0) throw new AgentError("forbidden");
}

async function requireOwnAgent(
  tx: Tx,
  ownerActorId: Id,
  agentId: Id,
): Promise<{ suspended: boolean }> {
  const [agent] = await tx<{ suspended: boolean }[]>`
    select suspended_at is not null as suspended from actors
    where id = ${agentId} and owner_id = ${ownerActorId} for share`;
  if (!agent) throw new AgentError("not_found");
  return agent;
}

interface LockedGrant {
  projectId: Id;
  agentId: Id;
  expiresAt: Date;
  revoked: boolean;
  expired: boolean;
}

/** Takes turns with reservations, which lock the same row. */
async function lockGrant(
  tx: Tx,
  where: postgres.Fragment,
): Promise<LockedGrant> {
  const locked = await tx`
    select from agent_grants g where ${where} for update`;
  // Read again, so the clock is not older than the lock wait.
  const [grant] = await tx<LockedGrant[]>`
    select project_id as "projectId", agent_id as "agentId",
      expires_at as "expiresAt", revoked_at is not null as revoked,
      expires_at <= clock_timestamp() as expired
    from agent_grants g where ${where}`;
  if (locked.length === 0 || !grant) throw new AgentError("not_found");
  return grant;
}

async function lockOwnGrant(
  tx: Tx,
  ownerActorId: Id,
  grantId: Id,
): Promise<LockedGrant> {
  await requireOwner(tx, ownerActorId);
  return lockGrant(tx, tx`g.id = ${grantId} and g.owner_id = ${ownerActorId}`);
}

function requireLive({ revoked, expired }: LockedGrant): void {
  if (revoked) throw new AgentError("grant_revoked");
  if (expired) throw new AgentError("grant_expired");
}

async function requireFuture(tx: Tx, time: Date): Promise<void> {
  const [row] = await tx<{ ok: boolean }[]>`
    select ${time}::timestamptz > clock_timestamp() as ok`;
  if (!row?.ok) throw new AgentError("invalid_input");
}

async function insertCredential(
  tx: Tx,
  grantId: Id,
  expiresAt: Date,
): Promise<IssuedCredential> {
  const credentialId = randomUUID();
  const token = `${TOKEN_PREFIX}${generateOpaqueToken().token}`;
  const tokenPrefix = token.slice(0, SHOWN_TOKEN_CHARS);
  const { count: inserted } = await tx`
    insert into agent_credentials (id, grant_id, agent_id, owner_id,
      server_installation_id, token_hash, token_prefix, expires_at)
    select ${credentialId}, g.id, g.agent_id, g.owner_id, i.id,
      ${hashOpaqueToken(token)}, ${tokenPrefix}, ${expiresAt}
    from agent_grants g cross join installation i where g.id = ${grantId}`;
  if (inserted === 0) throw new AgentError("storage_failure");
  return { credentialId, tokenPrefix, token };
}

const revokeCredentials = (tx: Tx, grantIds: Id[]) => tx`
  update agent_credentials set revoked_at = clock_timestamp()
  where grant_id = any(${grantIds}::uuid[]) and revoked_at is null`;

const agentColumns = (tx: Tx) => tx`
  id as "agentId", owner_id as "ownerId", display_name as "displayName",
  suspended_at is not null as suspended, created_at as "createdAt"`;

const limitColumns = (tx: Tx) => tx`
  l.allowed_start_hour as "allowedStartHour",
  l.allowed_end_hour as "allowedEndHour",
  l.max_concurrency as "maxConcurrency",
  l.max_requests_per_hour as "maxRequestsPerHour",
  l.max_work_submissions_per_day as "maxWorkSubmissionsPerDay"`;

const pickLimits = (row: AgentLimits): AgentLimits => ({
  allowedStartHour: row.allowedStartHour,
  allowedEndHour: row.allowedEndHour,
  maxConcurrency: row.maxConcurrency,
  maxRequestsPerHour: row.maxRequestsPerHour,
  maxWorkSubmissionsPerDay: row.maxWorkSubmissionsPerDay,
});

/** Grants issued through this service, newest first. */
async function loadGrants(
  tx: Tx,
  where: postgres.Fragment,
): Promise<AgentGrant[]> {
  const rows = await tx<(Omit<AgentGrant, "limits"> & AgentLimits)[]>`
    select g.id as "grantId", g.agent_id as "agentId", g.owner_id as "ownerId",
      g.project_id as "projectId", g.actions, g.created_at as "createdAt",
      g.expires_at as "expiresAt", g.revoked_at as "revokedAt",
      l.paused_at as "pausedAt", ${limitColumns(tx)}
    from agent_grants g join agent_grant_limits l on l.grant_id = g.id
    where ${where} order by g.created_at desc, g.id`;
  return rows.map((row) => ({
    grantId: row.grantId,
    agentId: row.agentId,
    ownerId: row.ownerId,
    projectId: row.projectId,
    actions: row.actions,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    pausedAt: row.pausedAt,
    limits: pickLimits(row),
  }));
}

/** A window such as 22 to 6 wraps past midnight. */
function isInWindow(
  { allowedStartHour: start, allowedEndHour: end }: AgentLimits,
  nowHour: number,
): boolean {
  if (start === null || end === null) return true;
  return start < end
    ? nowHour >= start && nowHour < end
    : nowHour >= start || nowHour < end;
}

/** Registers an agent that answers to one person. It starts with no rights. */
export async function registerAgent(
  sql: postgres.Sql,
  input: RegisterAgentInput,
): Promise<Agent> {
  const { ownerActorId, displayName } = parse(registerSchema, input);
  return transact(sql, async (tx) => {
    await requireOwner(tx, ownerActorId);
    const [agent] = await tx<Agent[]>`
      insert into actors (id, kind, display_name, owner_id)
      values (${randomUUID()}, 'agent', ${displayName}, ${ownerActorId})
      returning ${agentColumns(tx)}`;
    if (!agent) throw new AgentError("storage_failure");
    await recordAuditEvent(tx, ownerActorId, "agent.registered", null, {
      agentId: agent.agentId,
    });
    return agent;
  });
}

/** Grants an agent rights in one project and issues its first token. */
export async function issueAgentGrant(
  sql: postgres.Sql,
  input: IssueAgentGrantInput,
): Promise<{ grant: AgentGrant } & IssuedCredential> {
  const { ownerActorId, agentId, projectId, expiresAt, limits, ...rest } =
    parse(issueSchema, input);
  const actions = [...new Set(rest.actions)];
  if (!actions.every(isAgentAllowedAction)) throw new AgentError("forbidden");
  return transact(sql, async (tx) => {
    await requireOwner(tx, ownerActorId);
    const agent = await requireOwnAgent(tx, ownerActorId, agentId);
    const membership = await tx`
      select from memberships
      where project_id = ${projectId} and actor_id = ${ownerActorId} for share`;
    if (agent.suspended || membership.length === 0) {
      throw new AgentError("forbidden");
    }
    await requireFuture(tx, expiresAt);
    const grantId = randomUUID();
    await tx`insert into agent_grants
      (id, project_id, agent_id, owner_id, actions, expires_at)
      values (${grantId}, ${projectId}, ${agentId}, ${ownerActorId},
        ${actions}, ${expiresAt})`;
    await tx`insert into agent_grant_limits
      (grant_id, allowed_start_hour, allowed_end_hour, max_concurrency,
        max_requests_per_hour, max_work_submissions_per_day)
      values (${grantId}, ${limits.allowedStartHour}, ${limits.allowedEndHour},
        ${limits.maxConcurrency}, ${limits.maxRequestsPerHour},
        ${limits.maxWorkSubmissionsPerDay})`;
    const credential = await insertCredential(tx, grantId, expiresAt);
    await recordAuditEvent(tx, ownerActorId, "agent.grant_issued", projectId, {
      grantId,
      actions,
    });
    const [grant] = await loadGrants(tx, tx`g.id = ${grantId}`);
    if (!grant) throw new AgentError("storage_failure");
    return { grant, ...credential };
  });
}

/** Ends every token on the grant and issues a new one. */
export async function rotateAgentCredential(
  sql: postgres.Sql,
  input: RotateAgentCredentialInput,
): Promise<{ grantId: Id; expiresAt: Date } & IssuedCredential> {
  const { ownerActorId, grantId, ...rest } = parse(rotateSchema, input);
  return transact(sql, async (tx) => {
    const grant = await lockOwnGrant(tx, ownerActorId, grantId);
    requireLive(grant);
    const expiresAt = rest.expiresAt ?? grant.expiresAt;
    if (expiresAt > grant.expiresAt) throw new AgentError("invalid_input");
    await requireFuture(tx, expiresAt);
    await revokeCredentials(tx, [grantId]);
    const credential = await insertCredential(tx, grantId, expiresAt);
    await recordAuditEvent(
      tx,
      ownerActorId,
      "agent.credential_rotated",
      grant.projectId,
      { grantId, credentialId: credential.credentialId },
    );
    return { grantId, expiresAt, ...credential };
  });
}

/** Never returns a token or its hash. */
export async function listOwnerAgentsAndGrants(
  sql: postgres.Sql,
  ownerActorId: Id,
): Promise<OwnedAgent[]> {
  const ownerId = parse(idSchema, ownerActorId);
  return transact(sql, async (tx) => {
    await requireOwner(tx, ownerId);
    const agents = await tx<Agent[]>`
      select ${agentColumns(tx)} from actors
      where owner_id = ${ownerId} order by created_at, id`;
    const grants = await loadGrants(tx, tx`g.owner_id = ${ownerId}`);
    const credentials = await tx<(AgentCredentialSummary & { grantId: Id })[]>`
      select grant_id as "grantId", id as "credentialId",
        token_prefix as "tokenPrefix", created_at as "createdAt",
        expires_at as "expiresAt", last_used_at as "lastUsedAt"
      from agent_credentials
      where owner_id = ${ownerId} and revoked_at is null
        and expires_at > clock_timestamp()
      order by created_at desc, id`;
    return agents.map((agent) => ({
      ...agent,
      grants: grants
        .filter(({ agentId }) => agentId === agent.agentId)
        .map((grant) => ({
          ...grant,
          activeCredentials: credentials
            .filter(({ grantId }) => grantId === grant.grantId)
            .map(({ grantId: _, ...credential }) => credential),
        })),
    }));
  });
}

/**
 * Null for a token that cannot be used now, whatever the reason. The actions
 * are those the grant names and the owner's current role still allows.
 */
export async function authenticateAgentToken(
  sql: postgres.Sql,
  token: string,
  options: { nowUtcHour?: number } = {},
): Promise<AuthenticatedAgent | null> {
  const nowUtcHour = parse(hour.optional(), options.nowUtcHour);
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  type Row = AgentLimits &
    Pick<AgentGrant, "grantId" | "agentId" | "ownerId" | "projectId"> & {
      credentialId: Id;
      actions: string[];
      role: Role;
      utcHour: number;
    };
  return transact(sql, async (tx) => {
    const [row] = await tx<Row[]>`
      select c.id as "credentialId", g.id as "grantId", g.agent_id as "agentId",
        g.owner_id as "ownerId", g.project_id as "projectId", g.actions, m.role,
        extract(hour from clock_timestamp() at time zone 'utc')::int as "utcHour",
        ${limitColumns(tx)}
      from agent_credentials c
      join agent_grants g on g.id = c.grant_id
        and g.agent_id = c.agent_id and g.owner_id = c.owner_id
      join agent_grant_limits l on l.grant_id = g.id
      join actors a on a.id = g.agent_id
      join actors o on o.id = g.owner_id
      join memberships m
        on m.project_id = g.project_id and m.actor_id = g.owner_id
      where c.token_hash = ${hashOpaqueToken(token)}
        and c.server_installation_id = (select id from installation)
        and c.revoked_at is null and c.expires_at > clock_timestamp()
        and g.revoked_at is null and g.expires_at > clock_timestamp()
        and l.paused_at is null
        and a.suspended_at is null and o.suspended_at is null`;
    if (!row || !isInWindow(row, nowUtcHour ?? row.utcHour)) return null;
    const used = await tx`
      update agent_credentials set last_used_at = clock_timestamp()
      where id = ${row.credentialId} and revoked_at is null`;
    if (used.count === 0) return null;
    return {
      grantId: row.grantId,
      agentId: row.agentId,
      ownerId: row.ownerId,
      projectId: row.projectId,
      effectiveActions: ACCESS_ACTIONS.filter(
        (action) =>
          row.actions.includes(action) &&
          isAgentAllowedAction(action) &&
          roleAllowsAction(row.role, action),
      ),
      limits: pickLimits(row),
      enforcementBoundary: SERVER_ENFORCEMENT_BOUNDARY,
    };
  });
}

/** Locks everything a reservation depends on, then checks it is usable now. */
async function openGrant(
  tx: Tx,
  grantId: Id,
  nowUtcHour: number | undefined,
): Promise<{ projectId: Id; limits: AgentLimits }> {
  const [found] = await tx<{ agentId: Id; ownerId: Id; projectId: Id }[]>`
    select agent_id as "agentId", owner_id as "ownerId",
      project_id as "projectId"
    from agent_grants where id = ${grantId}`;
  if (!found) throw new AgentError("not_found");
  const { agentId, ownerId, projectId } = found;
  const actors = await tx<{ suspended: boolean }[]>`
    select suspended_at is not null as suspended from actors
    where id in (${agentId}, ${ownerId}) order by id for share`;
  const membership = await tx`
    select from memberships
    where project_id = ${projectId} and actor_id = ${ownerId} for share`;
  requireLive(await lockGrant(tx, tx`g.id = ${grantId}`));
  if (membership.length === 0 || actors.some(({ suspended }) => suspended)) {
    throw new AgentError("forbidden");
  }
  const [row] = await tx<
    (AgentLimits & { paused: boolean; utcHour: number })[]
  >`
    select l.paused_at is not null as paused, ${limitColumns(tx)},
      extract(hour from clock_timestamp() at time zone 'utc')::int as "utcHour"
    from agent_grant_limits l where l.grant_id = ${grantId}`;
  if (!row) throw new AgentError("not_found");
  if (row.paused) throw new AgentError("grant_paused");
  if (!isInWindow(row, nowUtcHour ?? row.utcHour)) {
    throw new AgentError("outside_time_window");
  }
  return { projectId, limits: pickLimits(row) };
}

/**
 * Rejects when `max` matching slots still count. Each counts until `until`, so
 * the one `max` places from the latest says when a place frees up.
 */
async function requireRoom(
  tx: Tx,
  code: "concurrency_limit" | "quota_exceeded",
  max: number,
  until: postgres.Fragment,
  where: postgres.Fragment,
): Promise<void> {
  const [full] = await tx<{ seconds: number }[]>`
    select greatest(1, ceil(extract(epoch from
      ${until} - clock_timestamp())))::int as seconds
    from agent_capacity_slots
    where ${where} and ${until} > clock_timestamp()
    order by ${until} desc offset ${max - 1} limit 1`;
  if (full) throw new AgentError(code, { retryAfterSeconds: full.seconds });
}

async function requireOpenProject(tx: Tx, projectId: Id): Promise<void> {
  // Serialize concurrent agent submissions for this project so simultaneous
  // bursts cannot slip past maxUnresolvedReviews before review rows commit.
  await tx`
    select pg_advisory_xact_lock(
      hashtext('fw.review_backlog'),
      hashtext(${projectId})
    )`;
  const [controls] = await tx<ProjectAutomationControls[]>`
    select ${controlColumns(tx)} from project_automation_controls
    where project_id = ${projectId} for share`;
  if (controls?.automatedSubmissionsSuspended) {
    throw new AgentError("automation_suspended");
  }
  const { maxUnresolvedReviews = 50, retryAfterSeconds = 300 } = controls ?? {};
  const [counts] = await tx<{ unresolved: number; inFlight: number }[]>`
    select
      (select count(*)::int from reviews
        where project_id = ${projectId}
          and state in ('requested', 'in-progress')) as unresolved,
      (select count(*)::int from agent_capacity_slots
        where project_id = ${projectId}
          and kind = 'submission'
          and state = 'active'
          and expires_at > clock_timestamp()) as "inFlight"`;
  if (
    (counts?.unresolved ?? 0) + (counts?.inFlight ?? 0) >=
    maxUnresolvedReviews
  ) {
    throw new AgentError("review_backlog_full", { retryAfterSeconds });
  }
}

/**
 * Takes one capacity slot, or rejects without writing. Repeating an operation ID
 * returns its slot and counts nothing again.
 */
export async function reserveAgentCapacity(
  sql: postgres.Sql,
  input: ReserveAgentCapacityInput,
): Promise<{ slotId: Id; replayed: boolean }> {
  const { grantId, operationId, kind, leaseSeconds, nowUtcHour } = parse(
    reserveSchema,
    input,
  );
  return transact(sql, async (tx) => {
    const { projectId, limits } = await openGrant(tx, grantId, nowUtcHour);
    const [known] = await tx<{ slotId: Id; kind: string }[]>`
      select id as "slotId", kind from agent_capacity_slots
      where grant_id = ${grantId} and operation_id = ${operationId}`;
    if (known) {
      // Otherwise a request slot would skip the submission checks.
      if (known.kind !== kind) throw new AgentError("invalid_input");
      return { slotId: known.slotId, replayed: true };
    }
    const own = tx`grant_id = ${grantId}`;
    await requireRoom(
      tx,
      "concurrency_limit",
      limits.maxConcurrency,
      tx`expires_at`,
      tx`${own} and state = 'active'`,
    );
    await requireRoom(
      tx,
      "quota_exceeded",
      limits.maxRequestsPerHour,
      tx`(acquired_at + interval '1 hour')`,
      own,
    );
    if (kind === "submission") {
      await requireRoom(
        tx,
        "quota_exceeded",
        limits.maxWorkSubmissionsPerDay,
        tx`(acquired_at + interval '24 hours')`,
        tx`${own} and kind = 'submission'`,
      );
      await requireOpenProject(tx, projectId);
    }
    const slotId = randomUUID();
    await tx`
      insert into agent_capacity_slots
        (id, grant_id, project_id, operation_id, kind, acquired_at, expires_at)
      select ${slotId}, ${grantId}, ${projectId}, ${operationId}, ${kind},
        t.now, t.now + make_interval(secs => ${leaseSeconds})
      from (select clock_timestamp() as now) t`;
    return { slotId, replayed: false };
  });
}

/** Returns false when the slot was already released or is not on this grant. */
export async function releaseAgentCapacity(
  sql: postgres.Sql,
  input: z.input<typeof releaseSchema>,
): Promise<boolean> {
  const { grantId, slotId } = parse(releaseSchema, input);
  return transact(sql, async (tx) => {
    const { count: released } = await tx`
      update agent_capacity_slots
      set state = 'released', released_at = clock_timestamp()
      where id = ${slotId} and grant_id = ${grantId} and state = 'active'`;
    return released > 0;
  });
}

/** Stops or resumes a grant without ending its tokens. */
export async function setAgentGrantPaused(
  sql: postgres.Sql,
  input: z.input<typeof pauseSchema>,
): Promise<void> {
  const { ownerActorId, grantId, paused } = parse(pauseSchema, input);
  await transact(sql, async (tx) => {
    const grant = await lockOwnGrant(tx, ownerActorId, grantId);
    requireLive(grant);
    const { count: changed } = await tx`
      update agent_grant_limits
      set paused_at = case when ${paused} then clock_timestamp() end
      where grant_id = ${grantId} and (paused_at is not null) <> ${paused}`;
    if (changed === 0) return;
    const action = paused ? "agent.grant_paused" : "agent.grant_resumed";
    await recordAuditEvent(tx, ownerActorId, action, grant.projectId, {
      grantId,
    });
  });
}

/** Also ends every token on the grants. Returns how many grants it ended. */
async function revokeGrants(
  tx: Tx,
  ownerActorId: Id,
  where: postgres.Fragment,
): Promise<number> {
  const grants = await tx<{ grantId: Id; projectId: Id }[]>`
    select g.id as "grantId", g.project_id as "projectId" from agent_grants g
    where g.owner_id = ${ownerActorId} and g.revoked_at is null and ${where}
    order by g.id for update`;
  const ids = grants.map(({ grantId }) => grantId);
  await tx`update agent_grants set revoked_at = clock_timestamp()
    where id = any(${ids}::uuid[])`;
  await revokeCredentials(tx, ids);
  for (const { grantId, projectId } of grants) {
    await recordAuditEvent(tx, ownerActorId, "agent.grant_revoked", projectId, {
      grantId,
    });
  }
  return grants.length;
}

/** Returns false when the grant was already revoked. */
export async function revokeAgentGrant(
  sql: postgres.Sql,
  input: z.input<typeof ownedGrantSchema>,
): Promise<boolean> {
  const { ownerActorId, grantId } = parse(ownedGrantSchema, input);
  return transact(sql, async (tx) => {
    await lockOwnGrant(tx, ownerActorId, grantId);
    return (await revokeGrants(tx, ownerActorId, tx`g.id = ${grantId}`)) > 0;
  });
}

/** Ends the owner's grants, or one agent's, and returns how many ended. */
export async function revokeAllOwnerGrants(
  sql: postgres.Sql,
  input: z.input<typeof revokeAllSchema>,
): Promise<number> {
  const { ownerActorId, agentId } = parse(revokeAllSchema, input);
  return transact(sql, async (tx) => {
    await requireOwner(tx, ownerActorId);
    if (agentId) await requireOwnAgent(tx, ownerActorId, agentId);
    return revokeGrants(
      tx,
      ownerActorId,
      agentId ? tx`g.agent_id = ${agentId}` : tx`true`,
    );
  });
}

const controlColumns = (tx: Tx) => tx`
  project_id as "projectId",
  automated_submissions_suspended as "automatedSubmissionsSuspended",
  max_unresolved_reviews as "maxUnresolvedReviews",
  retry_after_seconds as "retryAfterSeconds"`;

/** Changes only the controls that are given. Project owners only. */
export async function setProjectAutomationControls(
  sql: postgres.Sql,
  input: SetProjectAutomationControlsInput,
): Promise<ProjectAutomationControls> {
  const { actorId, projectId, ...changes } = parse(controlsSchema, input);
  return transact(sql, async (tx) => {
    await tx`select from projects where id = ${projectId} for no key update`;
    const { allowed } = await authorizeDbAction(tx, {
      actorId,
      projectId,
      action: "project.policy.update",
    });
    if (!allowed) throw new AgentError("forbidden");
    await tx`insert into project_automation_controls (project_id)
      values (${projectId}) on conflict do nothing`;
    const [controls] = await tx<ProjectAutomationControls[]>`
      update project_automation_controls set
        automated_submissions_suspended = coalesce(
          ${changes.automatedSubmissionsSuspended ?? null},
          automated_submissions_suspended),
        max_unresolved_reviews = coalesce(
          ${changes.maxUnresolvedReviews ?? null}, max_unresolved_reviews),
        retry_after_seconds = coalesce(
          ${changes.retryAfterSeconds ?? null}, retry_after_seconds),
        updated_at = clock_timestamp()
      where project_id = ${projectId}
      returning ${controlColumns(tx)}`;
    if (!controls) throw new AgentError("storage_failure");
    await recordAuditEvent(
      tx,
      actorId,
      "project.automation_updated",
      projectId,
      changes,
    );
    return controls;
  });
}
