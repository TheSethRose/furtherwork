import { randomUUID } from "node:crypto";
import {
  type Id,
  idSchema,
  type Role,
  roleSchema,
  type Visibility,
  visibilitySchema,
} from "@furtherwork/contracts";
import { requestDigest, type Tx } from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction } from "./authorize";
import { AccessError } from "./errors";
import type { AccessAction } from "./policy";

export interface ProjectPolicy {
  participationRules: string;
  permittedTools: string[];
  evidenceCriteria: string;
  minIndependentReviewers: number;
  requireHumanDecision: boolean;
}

export interface ProjectRecord {
  id: Id;
  originId: Id;
  title: string;
  visibility: Visibility;
  createdAt: Date;
  policy: ProjectPolicy;
}

export interface VisibleProject extends ProjectRecord {
  /** The viewer's own role. */
  role: Role | null;
}

export interface ProjectMember {
  actorId: Id;
  username: string;
  displayName: string;
  role: Role;
  suspended: boolean;
  createdAt: Date;
}

export interface AccountSummary {
  actorId: Id;
  username: string;
  displayName: string;
  isAdmin: boolean;
  suspended: boolean;
}

/** PostgreSQL text rejects NUL and lone surrogates. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes("\0"));

const settings = {
  title: text(300),
  visibility: visibilitySchema,
  participationRules: text(20_000),
  permittedTools: z
    .array(text(200))
    .max(100)
    .refine((tools) => new Set(tools).size === tools.length),
  evidenceCriteria: text(20_000),
  minIndependentReviewers: z.number().int().min(1).max(100),
  /** People always decide, so false is rejected. */
  requireHumanDecision: z.literal(true),
};
const createSchema = z.strictObject({
  actorId: idSchema,
  ...settings,
  minIndependentReviewers: settings.minIndependentReviewers.default(1),
  requireHumanDecision: settings.requireHumanDecision.default(true),
});
const updateSchema = z
  .strictObject(settings)
  .partial()
  .refine((changes) =>
    Object.values(changes).some((value) => value !== undefined),
  );
const projectActorSchema = z.strictObject({
  actorId: idSchema,
  projectId: idSchema,
});
const viewSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  projectId: idSchema,
});
const rosterSchema = viewSchema.extend({ viewerActorId: idSchema });
const removeSchema = projectActorSchema.extend({ targetActorId: idSchema });
const upsertSchema = removeSchema.extend({ role: roleSchema });
const transferSchema = projectActorSchema
  .extend({
    newOwnerActorId: idSchema,
    previousOwnerRole: z.enum(["member", "reviewer", "remove"]).optional(),
  })
  .refine(({ actorId, newOwnerActorId }) => actorId !== newOwnerActorId);

type ProjectActor = z.output<typeof projectActorSchema>;
export type CreateProjectInput = z.input<typeof createSchema>;
export type UpdateProjectPolicyInput = ProjectActor &
  z.input<typeof updateSchema>;
export type UpsertMembershipInput = z.input<typeof upsertSchema>;
export type RemoveMembershipInput = z.input<typeof removeSchema>;
export type TransferOwnershipInput = z.input<typeof transferSchema>;

function parse<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new AccessError("invalid_input");
  return result.data;
}

function toAccessError(error: unknown): unknown {
  if (!(error instanceof postgres.PostgresError)) return error;
  // restrict_violation: here, only membership_owner_kept can raise it.
  if (error.code === "23001") return new AccessError("last_owner");
  const busy = ["40001", "40P01", "55P03"].includes(error.code);
  return new AccessError(busy ? "busy" : "storage_failure");
}

/** Also maps errors raised at commit, where the last-owner check runs. */
async function transact<Result>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  try {
    return (await sql.begin("isolation level read committed", work)) as Result;
  } catch (error) {
    throw toAccessError(error);
  }
}

/** Runs a change inside an open operation, with the audit event it produces. */
async function recordChange(
  tx: Tx,
  { actorId, projectId }: ProjectActor,
  action: string,
  request: object,
  change: (operationId: Id) => Promise<unknown>,
): Promise<void> {
  const operationId = randomUUID();
  await tx`insert into operations (actor_id, id, request_sha256)
    values (${actorId}, ${operationId},
      ${requestDigest({ action, projectId, ...request })})`;
  await change(operationId);
  await tx`insert into audit_events (id, actor_id, operation_id, project_id, action)
    values (${randomUUID()}, ${actorId}, ${operationId}, ${projectId}, ${action})`;
  await tx`update operations set response_status = 201, completed_at = now()
    where actor_id = ${actorId} and id = ${operationId}`;
}

/** Locks the project, so permission changes and record writes take turns. */
async function requireProjectAction(
  tx: Tx,
  { actorId, projectId }: ProjectActor,
  action: AccessAction,
): Promise<void> {
  await tx`select from projects where id = ${projectId} for no key update`;
  const decision = await authorizeDbAction(tx, { actorId, projectId, action });
  if (!decision.allowed) throw new AccessError("forbidden");
}

/** Holds the account, so a suspension waits for this transaction or stops it. */
async function findAccount(
  tx: Tx,
  actorId: Id,
): Promise<{ suspended: boolean } | undefined> {
  const [account] = await tx<{ suspended: boolean }[]>`
    select p.suspended_at is not null as suspended
    from local_accounts a join actors p on p.id = a.actor_id
    where a.actor_id = ${actorId} for share`;
  return account;
}

async function setRole(
  tx: Tx,
  projectId: Id,
  actorId: Id,
  role: Role,
): Promise<void> {
  await tx`insert into memberships (project_id, actor_id, role)
    values (${projectId}, ${actorId}, ${role})
    on conflict (project_id, actor_id) do update set role = excluded.role`;
}

/** Returns false when there was no membership. The person's grants go with it. */
async function deleteMembership(
  tx: Tx,
  projectId: Id,
  actorId: Id,
): Promise<boolean> {
  const { count } = await tx`delete from memberships
    where project_id = ${projectId} and actor_id = ${actorId}`;
  return count > 0;
}

type ProjectRow = Omit<ProjectRecord, "policy"> & ProjectPolicy;

const projectColumns = (sql: postgres.ISql) => sql`
  p.id, p.origin_id as "originId", p.title, p.visibility,
  p.created_at as "createdAt", s.participation_rules as "participationRules",
  s.permitted_tools as "permittedTools",
  s.evidence_criteria as "evidenceCriteria",
  s.min_independent_reviewers as "minIndependentReviewers",
  s.require_human_decision as "requireHumanDecision"`;

function toProject(row: ProjectRow): ProjectRecord {
  const { id, originId, title, visibility, createdAt, ...policy } = row;
  return { id, originId, title, visibility, createdAt, policy };
}

async function loadProject(tx: Tx, projectId: Id): Promise<ProjectRecord> {
  const [row] = await tx<ProjectRow[]>`
    select ${projectColumns(tx)}
    from projects p join project_policies s on s.project_id = p.id
    where p.id = ${projectId}`;
  if (!row) throw new AccessError("storage_failure");
  return toProject(row);
}

/** Creates a project owned by the person who made it. */
export async function createProject(
  sql: postgres.Sql,
  input: CreateProjectInput,
): Promise<ProjectRecord> {
  const { actorId, ...values } = parse(createSchema, input);
  const projectId = randomUUID();
  return transact(sql, async (tx) => {
    const account = await findAccount(tx, actorId);
    if (!account || account.suspended) throw new AccessError("forbidden");
    await recordChange(
      tx,
      { actorId, projectId },
      "project.created",
      values,
      async (operationId) => {
        const inserted = await tx`insert into projects
          (id, origin_id, title, visibility, write_actor_id, write_operation_id)
          select ${projectId}, id, ${values.title}, ${values.visibility},
            ${actorId}, ${operationId}
          from installation`;
        if (inserted.count === 0) throw new AccessError("storage_failure");
        await tx`insert into project_policies
          (project_id, participation_rules, permitted_tools, evidence_criteria,
            min_independent_reviewers, require_human_decision,
            write_actor_id, write_operation_id)
          values (${projectId}, ${values.participationRules},
            ${values.permittedTools}, ${values.evidenceCriteria},
            ${values.minIndependentReviewers}, ${values.requireHumanDecision},
            ${actorId}, ${operationId})`;
        await setRole(tx, projectId, actorId, "owner");
      },
    );
    return loadProject(tx, projectId);
  });
}

/** Returns null for a missing project and for one the viewer may not read. */
export async function getProject(
  sql: postgres.Sql,
  input: z.input<typeof viewSchema>,
): Promise<ProjectRecord | null> {
  const { viewerActorId, projectId } = parse(viewSchema, input);
  return transact(sql, async (tx) => {
    const { allowed } = await authorizeDbAction(tx, {
      actorId: viewerActorId,
      projectId,
      action: "project.read",
    });
    return allowed ? loadProject(tx, projectId) : null;
  });
}

/** Public projects, plus private ones the viewer belongs to, newest first. */
export async function listVisibleProjects(
  sql: postgres.Sql,
  viewerActorId: Id | null,
): Promise<VisibleProject[]> {
  const viewer = parse(idSchema.nullable(), viewerActorId);
  return transact(sql, async (tx) => {
    const rows = await tx<(ProjectRow & { role: Role | null })[]>`
      select ${projectColumns(tx)}, m.role
      from projects p
      join project_policies s on s.project_id = p.id
      left join (
        select m.project_id, m.role from memberships m
        join actors a on a.id = m.actor_id and a.suspended_at is null
        where m.actor_id = ${viewer}
      ) m on m.project_id = p.id
      where p.visibility = 'public' or m.role is not null
      order by p.created_at desc, p.id`;
    return rows.map(({ role, ...row }) => ({ ...toProject(row), role }));
  });
}

/** Changes only the settings that are given. Owners only. */
export async function updateProjectPolicy(
  sql: postgres.Sql,
  input: UpdateProjectPolicyInput,
): Promise<ProjectRecord> {
  const { actorId, projectId, ...rest } = input;
  const scope = parse(projectActorSchema, { actorId, projectId });
  const changes = parse(updateSchema, rest);
  return transact(sql, async (tx) => {
    await requireProjectAction(tx, scope, "project.policy.update");
    const current = await loadProject(tx, scope.projectId);
    const title = changes.title ?? current.title;
    const visibility = changes.visibility ?? current.visibility;
    const { policy } = current;
    await recordChange(
      tx,
      scope,
      "project.policy_updated",
      changes,
      async (operationId) => {
        await tx`update projects
          set title = ${title}, visibility = ${visibility}
          where id = ${scope.projectId}`;
        await tx`update project_policies set
          participation_rules = ${changes.participationRules ?? policy.participationRules},
          permitted_tools = ${changes.permittedTools ?? policy.permittedTools},
          evidence_criteria = ${changes.evidenceCriteria ?? policy.evidenceCriteria},
          min_independent_reviewers = ${changes.minIndependentReviewers ?? policy.minIndependentReviewers},
          require_human_decision = ${changes.requireHumanDecision ?? policy.requireHumanDecision},
          write_actor_id = ${scope.actorId}, write_operation_id = ${operationId},
          updated_at = now()
          where project_id = ${scope.projectId}`;
      },
    );
    return loadProject(tx, scope.projectId);
  });
}

/** Members only, even when the project is public. */
export async function listMemberships(
  sql: postgres.Sql,
  input: z.input<typeof rosterSchema>,
): Promise<ProjectMember[]> {
  const { viewerActorId, projectId } = parse(rosterSchema, input);
  return transact(sql, async (tx) => {
    const { allowed } = await authorizeDbAction(tx, {
      actorId: viewerActorId,
      projectId,
      action: "project.read",
    });
    const own = await tx`select from memberships
      where project_id = ${projectId} and actor_id = ${viewerActorId} for share`;
    if (!allowed || own.length === 0) throw new AccessError("forbidden");
    return [
      ...(await tx<ProjectMember[]>`
        select m.actor_id as "actorId", a.username,
          p.display_name as "displayName", m.role,
          p.suspended_at is not null as suspended, m.created_at as "createdAt"
        from memberships m
        join actors p on p.id = m.actor_id
        join local_accounts a on a.actor_id = m.actor_id
        where m.project_id = ${projectId}
        order by m.created_at, a.username`),
    ];
  });
}

/** Adds a person or changes their role. Owners only. */
export async function upsertMembership(
  sql: postgres.Sql,
  input: UpsertMembershipInput,
): Promise<void> {
  const { targetActorId, role, ...scope } = parse(upsertSchema, input);
  await transact(sql, async (tx) => {
    await requireProjectAction(tx, scope, "project.membership.manage");
    if (!(await findAccount(tx, targetActorId))) {
      throw new AccessError("not_found");
    }
    const existing = await tx`select from memberships
      where project_id = ${scope.projectId} and actor_id = ${targetActorId}`;
    await recordChange(
      tx,
      scope,
      existing.length > 0 ? "membership.updated" : "membership.granted",
      { targetActorId, role },
      () => setRole(tx, scope.projectId, targetActorId, role),
    );
  });
}

/** Ends a membership and every agent grant that depends on it. Owners only. */
export async function removeMembership(
  sql: postgres.Sql,
  input: RemoveMembershipInput,
): Promise<void> {
  const { targetActorId, ...scope } = parse(removeSchema, input);
  await transact(sql, async (tx) => {
    await requireProjectAction(tx, scope, "project.membership.manage");
    await recordChange(
      tx,
      scope,
      "membership.removed",
      { targetActorId },
      async () => {
        if (!(await deleteMembership(tx, scope.projectId, targetActorId))) {
          throw new AccessError("not_found");
        }
      },
    );
  });
}

/** Hands the caller's ownership to another active person in one step. */
export async function transferOwnership(
  sql: postgres.Sql,
  input: TransferOwnershipInput,
): Promise<void> {
  const {
    newOwnerActorId,
    previousOwnerRole = "member",
    ...scope
  } = parse(transferSchema, input);
  await transact(sql, async (tx) => {
    await requireProjectAction(tx, scope, "project.ownership.transfer");
    const account = await findAccount(tx, newOwnerActorId);
    if (!account) throw new AccessError("not_found");
    if (account.suspended) throw new AccessError("account_suspended");
    await recordChange(
      tx,
      scope,
      "project.ownership_transferred",
      { newOwnerActorId, previousOwnerRole },
      async () => {
        await setRole(tx, scope.projectId, newOwnerActorId, "owner");
        if (previousOwnerRole === "remove") {
          await deleteMembership(tx, scope.projectId, scope.actorId);
        } else {
          await setRole(tx, scope.projectId, scope.actorId, previousOwnerRole);
        }
      },
    );
  });
}

/** For adding members by name. Callers must check who is asking first. */
export async function findAccountByUsername(
  sql: postgres.Sql,
  username: string,
): Promise<AccountSummary | null> {
  const name = text(64).safeParse(username);
  if (!name.success) return null;
  return transact(sql, async (tx) => {
    const [account] = await tx<AccountSummary[]>`
      select a.actor_id as "actorId", a.username,
        p.display_name as "displayName", a.is_admin as "isAdmin",
        p.suspended_at is not null as suspended
      from local_accounts a join actors p on p.id = a.actor_id
      where a.username = ${name.data.toLowerCase()}`;
    return account ?? null;
  });
}
