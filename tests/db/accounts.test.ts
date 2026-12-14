import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import {
  authenticateSession,
  bootstrapFirstAdmin,
  createInvitation,
  generateBackupRecoveryCodes,
  issueOperatorRecoveryToken,
  listInvitations,
  listSessions,
  redeemRecoveryToken,
  registerWithInvitation,
  revokeAllSessions,
  revokeInvitation,
  revokeSession,
  signIn,
  signOut,
  suspendAccount,
  unsuspendAccount,
} from "../../packages/core/src/access/accounts";
import {
  generateOpaqueToken,
  hashPassword,
  verifyPassword,
} from "../../packages/core/src/access/password";

const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const schemas: string[] = [];
const clients: postgres.Sql[] = [];
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "staple battery horse";
const ROOT = {
  username: "root.admin",
  displayName: "Root Admin",
  password: PASSWORD,
};
let sql: postgres.Sql;
let schema: string;

const failsWith = (code: string) => ({ name: "AccessError", code });
const bootstrap = () => bootstrapFirstAdmin(sql, ROOT);
const actions = async () =>
  (await sql`select action from audit_events order by created_at, action`).map(
    (row) => row.action,
  );

/** Registers a member through a fresh invitation. */
async function register(adminActorId: string, username: string) {
  const { token } = await createInvitation(sql, { adminActorId });
  return registerWithInvitation(sql, {
    inviteToken: token,
    username,
    displayName: username,
    password: PASSWORD,
  });
}

const signInAs = (username: string, password = PASSWORD) =>
  signIn(sql, { username, password });

function outcomes(results: PromiseSettledResult<unknown>[]) {
  return results
    .map((r) => (r.status === "fulfilled" ? "ok" : r.reason.code))
    .sort();
}

beforeEach(async () => {
  schema = `accounts_test_${randomBytes(6).toString("hex")}`;
  await admin.unsafe(`create schema "${schema}"`);
  schemas.push(schema);
  sql = postgres(databaseUrl, {
    max: 4,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  clients.push(sql);
  await migrate(sql, await loadMigrations());
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => {})));
  for (const name of schemas)
    await admin
      .unsafe(`drop schema if exists "${name}" cascade`)
      .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

describe("passwords", () => {
  test("salts hashes, verifies them, and bounds length", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).not.toContain(PASSWORD);
    expect(await hashPassword(PASSWORD)).not.toBe(stored);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword(NEW_PASSWORD, stored)).toBe(false);
    expect(await verifyPassword(PASSWORD, "not a hash")).toBe(false);
    for (const password of ["x".repeat(11), "x".repeat(129)])
      await expect(hashPassword(password)).rejects.toMatchObject(
        failsWith("invalid_password"),
      );
  });
});

describe("first administrator", () => {
  test("is created once, with recovery codes and an audit event", async () => {
    const { account, backupCodes } = await bootstrap();
    expect(account).toEqual({
      actorId: expect.any(String),
      username: ROOT.username,
      displayName: ROOT.displayName,
      isAdmin: true,
    });
    expect(new Set(backupCodes).size).toBe(8);
    const stored = JSON.stringify([
      await sql`select * from local_accounts`,
      await sql`select * from recovery_tokens`,
      await sql`select * from operations`,
    ]);
    for (const secret of [PASSWORD, ...backupCodes])
      expect(stored).not.toContain(secret);
    await expect(
      bootstrapFirstAdmin(sql, { ...ROOT, username: "second" }),
    ).rejects.toMatchObject(failsWith("already_bootstrapped"));
    expect(await actions()).toEqual(["admin.bootstrapped"]);
  });

  test("survives a concurrent bootstrap race with exactly one winner", async () => {
    const results = await Promise.allSettled(
      ["one", "two", "three", "four"].map((username) =>
        bootstrapFirstAdmin(sql, { ...ROOT, username }),
      ),
    );
    expect(outcomes(results)).toEqual([
      ...Array(3).fill("already_bootstrapped"),
      "ok",
    ]);
    expect(await sql`select from local_accounts`).toHaveLength(1);
    expect(await sql`select from actors`).toHaveLength(1);
  });

  test("command succeeds once and never prints secrets", async () => {
    const url = new URL(databaseUrl);
    url.searchParams.set("search_path", schema);
    const run = (args: string[], password: string) =>
      new Promise<{ code: number; output: string }>((resolve) => {
        const child = execFile(
          "bun",
          ["scripts/bootstrap-admin.ts", ...args],
          {
            cwd: fileURLToPath(new URL("../..", import.meta.url)),
            env: {
              PATH: process.env.PATH,
              DATABASE_URL: url.toString(),
              ADMIN_USERNAME: ROOT.username,
              ADMIN_DISPLAY_NAME: ROOT.displayName,
            },
          },
          (error, stdout, stderr) =>
            resolve({ code: error ? 1 : 0, output: stdout + stderr }),
        );
        child.stdin?.end(`${password}\n`);
      });
    const rejected = await run([`--password=${PASSWORD}`], PASSWORD);
    const short = await run([], "short");
    expect([rejected.code, short.code]).toEqual([1, 1]);
    expect(await sql`select from local_accounts`).toHaveLength(0);

    const created = await run(["--username", "operator"], PASSWORD);
    expect(created.code).toBe(0);
    const { account } = await signInAs("operator");
    expect(created.output).toContain(account.actorId);
    const repeated = await run([], PASSWORD);
    expect(repeated).toEqual({
      code: 1,
      output: "The first administrator already exists\n",
    });
    for (const { output } of [rejected, short, created, repeated]) {
      expect(output).not.toContain(PASSWORD);
      expect(output).not.toContain(url.host);
    }
  });
});

describe("sessions", () => {
  test("sign in, authenticate, and sign out", async () => {
    const { account } = await bootstrap();
    const signedIn = await signIn(sql, {
      username: " Root.Admin ",
      password: PASSWORD,
      label: "Laptop",
    });
    expect(signedIn.account).toEqual(account);
    expect(signedIn.session.label).toBe("Laptop");
    await expect(authenticateSession(sql, signedIn.token)).resolves.toEqual({
      account,
      session: { ...signedIn.session, lastSeenAt: expect.any(Date) },
    });
    const stored = await sql`select * from sessions`;
    expect(JSON.stringify(stored)).not.toContain(signedIn.token);
    expect(await signOut(sql, signedIn.token)).toBe(true);
    expect(await signOut(sql, signedIn.token)).toBe(false);
    expect(await authenticateSession(sql, signedIn.token)).toBeNull();
    expect(await authenticateSession(sql, "unknown")).toBeNull();
    await expect(
      sql`update sessions set revoked_at = null`,
    ).rejects.toMatchObject({ code: "23001" });
  });

  test("gives one answer for a wrong password and an unknown user", async () => {
    await bootstrap();
    for (const [username, password] of [
      [ROOT.username, NEW_PASSWORD],
      ["nobody", PASSWORD],
      ["bad\0name", PASSWORD],
    ] as const)
      await expect(signInAs(username, password)).rejects.toMatchObject(
        failsWith("invalid_credentials"),
      );
    expect(await sql`select from sessions`).toHaveLength(0);
  });

  test("rejects an expired session", async () => {
    const { account } = await bootstrap();
    const { token, tokenHash } = generateOpaqueToken();
    await sql`insert into sessions
      (id, actor_id, token_hash, created_at, expires_at) values
      (${randomUUID()}, ${account.actorId}, ${tokenHash},
        now() - interval '2 hours', now() - interval '1 hour')`;
    expect(await authenticateSession(sql, token)).toBeNull();
    expect(await listSessions(sql, account.actorId)).toEqual([]);
  });

  test("revokes one session, then all of them, for their owner only", async () => {
    const { actorId } = (await bootstrap()).account;
    const other = await register(actorId, "member");
    const first = await signInAs(ROOT.username);
    const second = await signInAs(ROOT.username);
    const target = { actorId, sessionId: first.session.id };
    await expect(
      revokeSession(sql, { ...target, actorId: other.account.actorId }),
    ).rejects.toMatchObject(failsWith("not_found"));
    await revokeSession(sql, target);
    expect(await authenticateSession(sql, first.token)).toBeNull();
    expect((await listSessions(sql, actorId)).map(({ id }) => id)).toEqual([
      second.session.id,
    ]);
    await signInAs(ROOT.username);
    expect(await revokeAllSessions(sql, actorId)).toBe(2);
    expect(await authenticateSession(sql, second.token)).toBeNull();
    expect(await authenticateSession(sql, other.token)).not.toBeNull();
  });
});

describe("invitations", () => {
  const join = (inviteToken: string, username: string) =>
    registerWithInvitation(sql, {
      inviteToken,
      username,
      displayName: "Member",
      password: PASSWORD,
    });

  test("admit one member each and need an administrator", async () => {
    const { actorId } = (await bootstrap()).account;
    const { invitation, token } = await createInvitation(sql, {
      adminActorId: actorId,
      note: "For a reviewer",
    });
    await expect(join(token, ROOT.username)).rejects.toMatchObject(
      failsWith("username_taken"),
    );
    const member = await join(token, "member");
    expect(member.account.isAdmin).toBe(false);
    expect(member.backupCodes).toHaveLength(8);
    expect(await authenticateSession(sql, member.token)).not.toBeNull();
    await expect(join(token, "another")).rejects.toMatchObject(
      failsWith("invalid_invitation"),
    );
    const memberId = member.account.actorId;
    expect(await listInvitations(sql, actorId)).toEqual([
      {
        ...invitation,
        consumedAt: expect.any(Date),
        consumedByActorId: memberId,
      },
    ]);
    const denied = failsWith("access_denied");
    await expect(
      createInvitation(sql, { adminActorId: memberId }),
    ).rejects.toMatchObject(denied);
    await expect(listInvitations(sql, memberId)).rejects.toMatchObject(denied);
    expect(await actions()).toEqual([
      "admin.bootstrapped",
      "invitation.created",
      "account.registered",
    ]);
  });

  test("yield one account when claimed concurrently", async () => {
    const { actorId } = (await bootstrap()).account;
    const { token } = await createInvitation(sql, { adminActorId: actorId });
    const results = await Promise.allSettled(
      ["one", "two", "three"].map((name) => join(token, name)),
    );
    expect(outcomes(results)).toEqual([
      "invalid_invitation",
      "invalid_invitation",
      "ok",
    ]);
    expect(await sql`select from local_accounts`).toHaveLength(2);
  });

  test("stop working once expired or revoked", async () => {
    const { actorId } = (await bootstrap()).account;
    const { token: expired, tokenHash } = generateOpaqueToken();
    await sql`insert into invitations
      (id, token_hash, created_by_actor_id, created_at, expires_at) values
      (${randomUUID()}, ${tokenHash}, ${actorId},
        now() - interval '2 hours', now() - interval '1 hour')`;
    const revoked = await createInvitation(sql, { adminActorId: actorId });
    const target = {
      adminActorId: actorId,
      invitationId: revoked.invitation.id,
    };
    await revokeInvitation(sql, target);
    await expect(revokeInvitation(sql, target)).rejects.toMatchObject(
      failsWith("not_found"),
    );
    for (const token of [expired, revoked.token, "unknown"])
      await expect(join(token, "member")).rejects.toMatchObject(
        failsWith("invalid_invitation"),
      );
  });
});

describe("recovery without email", () => {
  const redeem = (username: string, recoveryToken: string) =>
    redeemRecoveryToken(sql, {
      username,
      recoveryToken,
      newPassword: NEW_PASSWORD,
    });
  const invalid = failsWith("invalid_recovery");

  test("a backup code resets the password, ends sessions, and works once", async () => {
    const { account, backupCodes } = await bootstrap();
    const [code = "", spare = ""] = backupCodes;
    const session = await signInAs(ROOT.username);
    await register(account.actorId, "member");
    await expect(redeem("member", code)).rejects.toMatchObject(invalid);
    const results = await Promise.allSettled([
      redeem(ROOT.username, code),
      redeem(ROOT.username, code),
    ]);
    expect(outcomes(results)).toEqual(["invalid_recovery", "ok"]);
    expect(await authenticateSession(sql, session.token)).toBeNull();
    await expect(signInAs(ROOT.username)).rejects.toMatchObject(
      failsWith("invalid_credentials"),
    );
    await signInAs(ROOT.username, NEW_PASSWORD);
    expect(await actions()).toContain("account.recovered");

    const fresh = await generateBackupRecoveryCodes(sql, account.actorId);
    expect(fresh).toHaveLength(8);
    await expect(redeem(ROOT.username, spare)).rejects.toMatchObject(invalid);
    await redeem(ROOT.username, fresh[0] ?? "");
  });

  test("an operator reset token does the same and expires", async () => {
    const { actorId: adminActorId } = (await bootstrap()).account;
    const member = await register(adminActorId, "member");
    const targetActorId = member.account.actorId;
    await expect(
      issueOperatorRecoveryToken(sql, {
        adminActorId: targetActorId,
        targetActorId: adminActorId,
      }),
    ).rejects.toMatchObject(failsWith("access_denied"));
    const { token } = await issueOperatorRecoveryToken(sql, {
      adminActorId,
      targetActorId,
    });
    await redeem("member", token);
    expect(await authenticateSession(sql, member.token)).toBeNull();
    await signInAs("member", NEW_PASSWORD);
    await expect(redeem("member", token)).rejects.toMatchObject(invalid);

    const expired = generateOpaqueToken();
    await sql`insert into recovery_tokens
      (id, actor_id, token_hash, kind, created_at, expires_at) values
      (${randomUUID()}, ${targetActorId}, ${expired.tokenHash},
        'operator_reset', now() - interval '2 hours', now() - interval '1 hour')`;
    await expect(redeem("member", expired.token)).rejects.toMatchObject(
      invalid,
    );
    expect(await actions()).toContain("recovery.issued");
  });
});

describe("suspension", () => {
  test("ends sessions and blocks sign-in until it is lifted", async () => {
    const { actorId: adminActorId } = (await bootstrap()).account;
    const member = await register(adminActorId, "member");
    const target = { adminActorId, targetActorId: member.account.actorId };
    await suspendAccount(sql, target);
    const suspended = failsWith("account_suspended");
    expect(await authenticateSession(sql, member.token)).toBeNull();
    await expect(signInAs("member")).rejects.toMatchObject(suspended);
    await expect(signInAs("member", NEW_PASSWORD)).rejects.toMatchObject(
      failsWith("invalid_credentials"),
    );
    await unsuspendAccount(sql, target);
    expect(await authenticateSession(sql, member.token)).toBeNull();
    await signInAs("member");
    const recorded = await actions();
    expect(recorded).toContain("account.suspended");
    expect(recorded).toContain("account.unsuspended");
  });

  test("never removes the last active administrator", async () => {
    const { actorId: first } = (await bootstrap()).account;
    const second = (await register(first, "second")).account.actorId;
    const suspend = (adminActorId: string, targetActorId: string) =>
      suspendAccount(sql, { adminActorId, targetActorId });
    await expect(suspend(second, first)).rejects.toMatchObject(
      failsWith("access_denied"),
    );
    await expect(suspend(first, first)).rejects.toMatchObject(
      failsWith("last_admin"),
    );
    await sql`update local_accounts set is_admin = true
      where actor_id = ${second}`;
    await expect(suspend(first, first)).rejects.toMatchObject(
      failsWith("self_suspension"),
    );
    const results = await Promise.allSettled([
      suspend(first, second),
      suspend(second, first),
    ]);
    expect(outcomes(results)).toEqual(["access_denied", "ok"]);
  });
});

describe("last project owner", () => {
  const blocked = {
    code: "23001",
    message: "project must keep at least one owner",
  };

  async function projectWithOwner() {
    const alice = (await bootstrap()).account.actorId;
    const bob = (await register(alice, "bob")).account.actorId;
    const project = randomUUID();
    const operation = randomUUID();
    await sql.begin(async (tx) => {
      await tx`insert into operations (actor_id, id, request_sha256)
        values (${alice}, ${operation}, ${"a".repeat(64)})`;
      await tx`insert into projects
        (id, origin_id, title, visibility, write_actor_id, write_operation_id)
        values (${project}, ${randomUUID()}, 'Project', 'private', ${alice}, ${operation})`;
      await tx`update operations set completed_at = now(), response_status = 201
        where actor_id = ${alice} and id = ${operation}`;
    });
    await sql`insert into memberships (project_id, actor_id, role) values
      (${project}, ${alice}, 'owner'), (${project}, ${bob}, 'member')`;
    const setRole = (db: postgres.ISql, actorId: string, role: string) =>
      db`update memberships set role = ${role}
        where project_id = ${project} and actor_id = ${actorId}`;
    const remove = (actorId: string) =>
      sql`delete from memberships
        where project_id = ${project} and actor_id = ${actorId}`;
    return { alice, bob, setRole, remove };
  }

  test("cannot leave or be demoted, but can hand over atomically", async () => {
    const { alice, bob, setRole, remove } = await projectWithOwner();
    await expect(remove(alice)).rejects.toMatchObject(blocked);
    await expect(setRole(sql, alice, "member")).rejects.toMatchObject(blocked);
    await sql.begin(async (tx) => {
      await setRole(tx, alice, "member");
      await setRole(tx, bob, "owner");
    });
    await remove(alice);
    expect(await sql`select actor_id, role from memberships`).toEqual([
      { actor_id: bob, role: "owner" },
    ]);
  });

  test("survives two owners stepping down at once", async () => {
    const { alice, bob, setRole } = await projectWithOwner();
    await setRole(sql, bob, "owner");
    const changed = Promise.withResolvers<void>();
    let waiting = 2;
    const results = await Promise.allSettled(
      [alice, bob].map((actorId) =>
        sql.begin(async (tx) => {
          await setRole(tx, actorId, "member");
          waiting -= 1;
          if (waiting === 0) changed.resolve();
          await changed.promise;
        }),
      ),
    );
    expect(outcomes(results)).toEqual(["23001", "ok"]);
  });
});
