import { randomUUID } from "node:crypto";
import { type Id, idSchema } from "@furtherwork/contracts";
import { requestDigest, type Tx } from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import { AccessError, type AccessErrorCode } from "./errors";
import {
  DUMMY_PASSWORD_HASH,
  generateOpaqueToken,
  hashOpaqueToken,
  hashPassword,
  verifyPassword,
} from "./password";

const HOUR = 3600;
const DAY = 24 * HOUR;
const BACKUP_CODE_COUNT = 8;

export interface Account {
  actorId: Id;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export interface Session {
  id: Id;
  label: string | null;
  createdAt: Date;
  expiresAt: Date;
  lastSeenAt: Date;
}

export interface Invitation {
  id: Id;
  createdByActorId: Id;
  note: string | null;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  consumedByActorId: Id | null;
  revokedAt: Date | null;
}

export interface SignedIn {
  account: Account;
  session: Session;
  /** Shown once. Only its hash is stored. */
  token: string;
}

/** PostgreSQL text rejects NUL and lone surrogates. */
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes("\0"));
const ttl = (fallback: number, max: number) =>
  z.number().int().min(1).max(max).default(fallback);
const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/);
const tokenSchema = z.string().trim().min(1).max(200);
const sessionLabel = text(120).optional();
const sessionTtl = ttl(30 * DAY, 90 * DAY);

const newAccountSchema = z.object({
  username: usernameSchema,
  displayName: text(200),
  password: z.string(),
});
const registrationSchema = newAccountSchema.extend({
  inviteToken: tokenSchema,
  label: sessionLabel,
});
const signInSchema = z.object({
  username: z.string(),
  password: z.string(),
  label: sessionLabel,
  ttlSeconds: sessionTtl,
});
const sessionTargetSchema = z.object({
  actorId: idSchema,
  sessionId: idSchema,
});
const invitationSchema = z.object({
  adminActorId: idSchema,
  note: text(200).optional(),
  ttlSeconds: ttl(7 * DAY, 30 * DAY),
});
const invitationTargetSchema = z.object({
  adminActorId: idSchema,
  invitationId: idSchema,
});
const accountTargetSchema = z.object({
  adminActorId: idSchema,
  targetActorId: idSchema,
});
const operatorRecoverySchema = accountTargetSchema.extend({
  ttlSeconds: ttl(HOUR, 7 * DAY),
});
const redemptionSchema = z.object({
  username: usernameSchema,
  recoveryToken: tokenSchema,
  newPassword: z.string(),
});

export type NewAccountInput = z.input<typeof newAccountSchema>;
export type RegistrationInput = z.input<typeof registrationSchema>;
export type SignInInput = z.input<typeof signInSchema>;
export type InvitationInput = z.input<typeof invitationSchema>;
export type AccountTarget = z.input<typeof accountTargetSchema>;

function parse<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  code: AccessErrorCode = "invalid_input",
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new AccessError(code);
  return result.data;
}

function toAccessError(error: unknown): unknown {
  if (!(error instanceof postgres.PostgresError)) return error;
  if (error.constraint_name === "local_accounts_username_key") {
    return new AccessError("username_taken");
  }
  const busy = ["40001", "40P01", "55P03"].includes(error.code);
  return new AccessError(busy ? "busy" : "storage_failure");
}

/** One transaction. A statement that waited on a lock sees what was committed. */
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

/** An audit event must name an operation, so this writes both. */
async function recordAuditEvent(
  tx: Tx,
  actorId: Id,
  action: string,
  projectId: Id | null = null,
): Promise<void> {
  const operationId = randomUUID();
  await tx`insert into operations (actor_id, id, request_sha256)
    values (${actorId}, ${operationId}, ${requestDigest({ action, projectId })})`;
  await tx`insert into audit_events (id, actor_id, operation_id, project_id, action)
    values (${randomUUID()}, ${actorId}, ${operationId}, ${projectId}, ${action})`;
  await tx`update operations set response_status = 201, completed_at = now()
    where actor_id = ${actorId} and id = ${operationId}`;
}

const accountColumns = (sql: postgres.ISql) => sql`
  a.actor_id as "actorId", a.username, p.display_name as "displayName",
  a.is_admin as "isAdmin"`;
const sessionColumns = (sql: postgres.ISql) => sql`
  s.id, s.label, s.created_at as "createdAt", s.expires_at as "expiresAt",
  s.last_seen_at as "lastSeenAt"`;
const invitationColumns = (sql: postgres.ISql) => sql`
  id, created_by_actor_id as "createdByActorId", note,
  created_at as "createdAt", expires_at as "expiresAt",
  consumed_at as "consumedAt", consumed_by_actor_id as "consumedByActorId",
  revoked_at as "revokedAt"`;

/** Holds the rows, so a suspension waits for this transaction or stops it. */
async function requireAdmin(tx: Tx, actorId: Id): Promise<void> {
  const rows = await tx`select from local_accounts a
    join actors p on p.id = a.actor_id
    where a.actor_id = ${actorId} and a.is_admin and p.suspended_at is null
    for share`;
  if (rows.length === 0) throw new AccessError("access_denied");
}

async function insertAccount(
  tx: Tx,
  input: z.output<typeof newAccountSchema>,
  isFirstAdmin: boolean,
): Promise<Account> {
  const { username, displayName } = input;
  const passwordHash = await hashPassword(input.password);
  const actorId = randomUUID();
  await tx`insert into actors (id, kind, display_name)
    values (${actorId}, 'human', ${displayName})`;
  await tx`insert into local_accounts
    (actor_id, username, password_hash, is_admin, bootstrap_singleton)
    values (${actorId}, ${username}, ${passwordHash}, ${isFirstAdmin},
      ${isFirstAdmin || null})`;
  return { actorId, username, displayName, isAdmin: isFirstAdmin };
}

async function insertSession(
  tx: Tx,
  actorId: Id,
  label: string | undefined,
  ttlSeconds: number,
): Promise<{ session: Session; token: string }> {
  const { token, tokenHash } = generateOpaqueToken();
  const [session] = await tx<Session[]>`
    insert into sessions as s (id, actor_id, token_hash, label, expires_at)
    values (${randomUUID()}, ${actorId}, ${tokenHash}, ${label ?? null},
      now() + make_interval(secs => ${ttlSeconds}))
    returning ${sessionColumns(tx)}`;
  if (!session) throw new AccessError("storage_failure");
  return { session, token };
}

async function replaceBackupCodes(tx: Tx, actorId: Id): Promise<string[]> {
  await tx`update recovery_tokens set revoked_at = now()
    where actor_id = ${actorId} and kind = 'backup_code'
      and consumed_at is null and revoked_at is null`;
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, generateOpaqueToken);
  const rows = codes.map(({ tokenHash }) => ({
    id: randomUUID(),
    actor_id: actorId,
    token_hash: tokenHash,
    kind: "backup_code",
  }));
  await tx`insert into recovery_tokens ${tx(rows)}`;
  return codes.map(({ token }) => token);
}

async function revokeSessions(
  sql: postgres.ISql,
  actorId: Id,
): Promise<number> {
  const { count } = await sql`update sessions set revoked_at = now()
    where actor_id = ${actorId} and revoked_at is null`;
  return count;
}

/** Creates the only bootstrap administrator. Every later call is rejected. */
export async function bootstrapFirstAdmin(
  sql: postgres.Sql,
  input: NewAccountInput,
): Promise<{ account: Account; backupCodes: string[] }> {
  const values = parse(newAccountSchema, input);
  return transact(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('furtherwork.bootstrap_admin'))`;
    const existing = await tx`select from local_accounts limit 1`;
    if (existing.length > 0) throw new AccessError("already_bootstrapped");
    const account = await insertAccount(tx, values, true);
    const backupCodes = await replaceBackupCodes(tx, account.actorId);
    await recordAuditEvent(tx, account.actorId, "admin.bootstrapped");
    return { account, backupCodes };
  });
}

export async function signIn(
  sql: postgres.Sql,
  input: SignInInput,
): Promise<SignedIn> {
  const { password, label, ttlSeconds, ...values } = parse(signInSchema, input);
  const username = usernameSchema.safeParse(values.username).data ?? "";
  // Verified before the transaction, so a slow hash never holds row locks.
  const [found] = await sql<{ actorId: Id; passwordHash: string }[]>`
    select actor_id as "actorId", password_hash as "passwordHash"
    from local_accounts where username = ${username}`.catch((error) => {
    throw toAccessError(error);
  });
  const matches = await verifyPassword(
    password,
    found?.passwordHash ?? DUMMY_PASSWORD_HASH,
  );
  if (!found || !matches) throw new AccessError("invalid_credentials");
  return transact(sql, async (tx) => {
    // A password reset since the check above changes the hash.
    const [row] = await tx<(Account & { suspended: boolean })[]>`
      select ${accountColumns(tx)}, p.suspended_at is not null as suspended
      from local_accounts a join actors p on p.id = a.actor_id
      where a.actor_id = ${found.actorId}
        and a.password_hash = ${found.passwordHash}
      for share`;
    if (!row) throw new AccessError("invalid_credentials");
    const { suspended, ...account } = row;
    if (suspended) throw new AccessError("account_suspended");
    const created = await insertSession(tx, account.actorId, label, ttlSeconds);
    return { account, ...created };
  });
}

/** Returns null for any token that is unknown, expired, revoked, or suspended. */
export async function authenticateSession(
  sql: postgres.Sql,
  token: string,
): Promise<{ account: Account; session: Session } | null> {
  return transact(sql, async (tx) => {
    const [row] = await tx<(Account & Session)[]>`
      update sessions s set last_seen_at = now()
      from local_accounts a join actors p on p.id = a.actor_id
      where s.token_hash = ${hashOpaqueToken(token)}
        and a.actor_id = s.actor_id and s.revoked_at is null
        and s.expires_at > now() and p.suspended_at is null
      returning ${accountColumns(tx)}, ${sessionColumns(tx)}`;
    if (!row) return null;
    const { actorId, username, displayName, isAdmin, ...session } = row;
    return { account: { actorId, username, displayName, isAdmin }, session };
  });
}

/** Returns false when the session had already ended. */
export async function signOut(
  sql: postgres.Sql,
  token: string,
): Promise<boolean> {
  return transact(sql, async (tx) => {
    const { count } = await tx`update sessions set revoked_at = now()
      where token_hash = ${hashOpaqueToken(token)} and revoked_at is null`;
    return count > 0;
  });
}

/** Lists sessions that can still be used, newest first. */
export async function listSessions(
  sql: postgres.Sql,
  actorId: Id,
): Promise<Session[]> {
  const id = parse(idSchema, actorId);
  return transact(sql, async (tx) => [
    ...(await tx<Session[]>`select ${sessionColumns(tx)} from sessions s
      where s.actor_id = ${id} and s.revoked_at is null and s.expires_at > now()
      order by s.created_at desc, s.id`),
  ]);
}

export async function revokeSession(
  sql: postgres.Sql,
  input: { actorId: Id; sessionId: Id },
): Promise<void> {
  const { actorId, sessionId } = parse(sessionTargetSchema, input);
  await transact(sql, async (tx) => {
    const { count } = await tx`update sessions set revoked_at = now()
      where id = ${sessionId} and actor_id = ${actorId} and revoked_at is null`;
    if (count === 0) throw new AccessError("not_found");
  });
}

/** Returns how many sessions were revoked. */
export async function revokeAllSessions(
  sql: postgres.Sql,
  actorId: Id,
): Promise<number> {
  const id = parse(idSchema, actorId);
  return transact(sql, (tx) => revokeSessions(tx, id));
}

export async function createInvitation(
  sql: postgres.Sql,
  input: InvitationInput,
): Promise<{ invitation: Invitation; token: string }> {
  const { adminActorId, note, ttlSeconds } = parse(invitationSchema, input);
  return transact(sql, async (tx) => {
    await requireAdmin(tx, adminActorId);
    const { token, tokenHash } = generateOpaqueToken();
    const [invitation] = await tx<Invitation[]>`
      insert into invitations
        (id, token_hash, created_by_actor_id, note, expires_at)
      values (${randomUUID()}, ${tokenHash}, ${adminActorId}, ${note ?? null},
        now() + make_interval(secs => ${ttlSeconds}))
      returning ${invitationColumns(tx)}`;
    if (!invitation) throw new AccessError("storage_failure");
    await recordAuditEvent(tx, adminActorId, "invitation.created");
    return { invitation, token };
  });
}

export async function listInvitations(
  sql: postgres.Sql,
  adminActorId: Id,
): Promise<Invitation[]> {
  const id = parse(idSchema, adminActorId);
  return transact(sql, async (tx) => {
    await requireAdmin(tx, id);
    return [
      ...(await tx<Invitation[]>`select ${invitationColumns(tx)}
        from invitations order by created_at desc, id`),
    ];
  });
}

export async function revokeInvitation(
  sql: postgres.Sql,
  input: { adminActorId: Id; invitationId: Id },
): Promise<void> {
  const { adminActorId, invitationId } = parse(invitationTargetSchema, input);
  await transact(sql, async (tx) => {
    await requireAdmin(tx, adminActorId);
    const { count } = await tx`update invitations set revoked_at = now()
      where id = ${invitationId} and consumed_at is null and revoked_at is null`;
    if (count === 0) throw new AccessError("not_found");
  });
}

/** A failure rolls back the claim, so the invitation can be tried again. */
export async function registerWithInvitation(
  sql: postgres.Sql,
  input: RegistrationInput,
): Promise<SignedIn & { backupCodes: string[] }> {
  const values = parse(registrationSchema, input);
  return transact(sql, async (tx) => {
    // A concurrent claim waits here, then finds the invitation consumed.
    const [invitation] = await tx<{ id: Id }[]>`
      select id from invitations
      where token_hash = ${hashOpaqueToken(values.inviteToken)}
        and consumed_at is null and revoked_at is null and expires_at > now()
      for update`;
    if (!invitation) throw new AccessError("invalid_invitation");
    const account = await insertAccount(tx, values, false);
    const { actorId } = account;
    await tx`update invitations
      set consumed_at = now(), consumed_by_actor_id = ${actorId}
      where id = ${invitation.id}`;
    const backupCodes = await replaceBackupCodes(tx, actorId);
    const created = await insertSession(
      tx,
      actorId,
      values.label,
      sessionTtl.parse(undefined),
    );
    await recordAuditEvent(tx, actorId, "account.registered");
    return { account, ...created, backupCodes };
  });
}

/** Replaces every unused backup code. The new codes are returned once. */
export async function generateBackupRecoveryCodes(
  sql: postgres.Sql,
  actorId: Id,
): Promise<string[]> {
  const id = parse(idSchema, actorId);
  return transact(sql, async (tx) => {
    const locked = await tx`select from local_accounts a
      join actors p on p.id = a.actor_id
      where a.actor_id = ${id} and p.suspended_at is null
      for update of a`;
    if (locked.length === 0) throw new AccessError("not_found");
    return replaceBackupCodes(tx, id);
  });
}

export async function issueOperatorRecoveryToken(
  sql: postgres.Sql,
  input: z.input<typeof operatorRecoverySchema>,
): Promise<{ token: string; expiresAt: Date }> {
  const values = parse(operatorRecoverySchema, input);
  const { adminActorId, targetActorId, ttlSeconds } = values;
  return transact(sql, async (tx) => {
    await requireAdmin(tx, adminActorId);
    const { token, tokenHash } = generateOpaqueToken();
    const [issued] = await tx<{ expiresAt: Date }[]>`
      insert into recovery_tokens
        (id, actor_id, token_hash, kind, created_by_actor_id, expires_at)
      select ${randomUUID()}, actor_id, ${tokenHash}, 'operator_reset',
        ${adminActorId}, now() + make_interval(secs => ${ttlSeconds})
      from local_accounts where actor_id = ${targetActorId}
      returning expires_at as "expiresAt"`;
    if (!issued) throw new AccessError("not_found");
    await recordAuditEvent(tx, adminActorId, "recovery.issued");
    return { token, expiresAt: issued.expiresAt };
  });
}

/** Sets a new password and ends every session. Suspended accounts cannot recover. */
export async function redeemRecoveryToken(
  sql: postgres.Sql,
  input: z.input<typeof redemptionSchema>,
): Promise<void> {
  const values = parse(redemptionSchema, input, "invalid_recovery");
  await transact(sql, async (tx) => {
    const [claim] = await tx<{ id: Id; actorId: Id }[]>`
      select r.id, r.actor_id as "actorId"
      from recovery_tokens r
      join local_accounts a on a.actor_id = r.actor_id
      join actors p on p.id = a.actor_id
      where r.token_hash = ${hashOpaqueToken(values.recoveryToken)}
        and a.username = ${values.username} and p.suspended_at is null
        and r.consumed_at is null and r.revoked_at is null
        and (r.expires_at is null or r.expires_at > now())
      for update of r, a`;
    if (!claim) throw new AccessError("invalid_recovery");
    const passwordHash = await hashPassword(values.newPassword);
    await tx`update recovery_tokens set consumed_at = now()
      where id = ${claim.id}`;
    await tx`update local_accounts
      set password_hash = ${passwordHash}, password_updated_at = now()
      where actor_id = ${claim.actorId}`;
    await revokeSessions(tx, claim.actorId);
    await recordAuditEvent(tx, claim.actorId, "account.recovered");
  });
}

/** Serializes suspensions, so two administrators cannot suspend each other. */
async function lockSuspensions(tx: Tx): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtext('furtherwork.suspensions'))`;
}

export async function suspendAccount(
  sql: postgres.Sql,
  input: AccountTarget,
): Promise<void> {
  const { adminActorId, targetActorId } = parse(accountTargetSchema, input);
  await transact(sql, async (tx) => {
    await lockSuspensions(tx);
    await requireAdmin(tx, adminActorId);
    const otherAdmins = await tx`select from local_accounts a
      join actors p on p.id = a.actor_id
      where a.is_admin and p.suspended_at is null
        and a.actor_id <> ${targetActorId}
      limit 1`;
    if (otherAdmins.length === 0) throw new AccessError("last_admin");
    if (targetActorId === adminActorId) {
      throw new AccessError("self_suspension");
    }
    const { count } = await tx`update actors p set suspended_at = now()
      from local_accounts a
      where p.id = ${targetActorId} and a.actor_id = p.id
        and p.suspended_at is null`;
    if (count === 0) throw new AccessError("not_found");
    await revokeSessions(tx, targetActorId);
    await recordAuditEvent(tx, adminActorId, "account.suspended");
  });
}

export async function unsuspendAccount(
  sql: postgres.Sql,
  input: AccountTarget,
): Promise<void> {
  const { adminActorId, targetActorId } = parse(accountTargetSchema, input);
  await transact(sql, async (tx) => {
    await lockSuspensions(tx);
    await requireAdmin(tx, adminActorId);
    const { count } = await tx`update actors p set suspended_at = null
      from local_accounts a
      where p.id = ${targetActorId} and a.actor_id = p.id
        and p.suspended_at is not null`;
    if (count === 0) throw new AccessError("not_found");
    await recordAuditEvent(tx, adminActorId, "account.unsuspended");
  });
}
