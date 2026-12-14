import { randomUUID } from "node:crypto";
import type { RevisionRef, Role } from "@furtherwork/contracts";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import {
  type AccessAction,
  authorizeDbAction,
  bootstrapFirstAdmin,
  type CreateProjectInput,
  createDbRevisionAuthorizer,
  createInvitation,
  createProject,
  type DbAuthRequest,
  findAccountByUsername,
  getProject,
  listMemberships,
  listVisibleProjects,
  type ProjectRecord,
  registerWithInvitation,
  removeMembership,
  suspendAccount,
  transferOwnership,
  unsuspendAccount,
  updateProjectPolicy,
  upsertMembership,
} from "../../packages/core/src/access";
import type { WriteIdentity } from "../../packages/db/src/operations";
import {
  type AppendRevisionInput,
  appendRevision,
  type CreateRecordInput,
  createRecord,
} from "../../packages/db/src/revisions";

const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const schemas: string[] = [];
const clients: postgres.Sql[] = [];
const authorize = createDbRevisionAuthorizer();

let sql: postgres.Sql;
let root: string;
let alice: string;
let bob: string;
let carol: string;
let dave: string;
let agent: string;
let p1: ProjectRecord;
let p2: ProjectRecord;

const failsWith = (code: string) => ({ name: "AccessError", code });
const denied = { name: "CommandError", code: "access_denied" };
const allowed = { allowed: true };
const no = (reason: string) => ({ allowed: false, reason });
const check = (
  actorId: string | null,
  action: AccessAction,
  rest: Partial<DbAuthRequest> = {},
) => authorizeDbAction(sql, { actorId, action, projectId: p1.id, ...rest });

const policy = {
  participationRules: "Be specific and cite sources.",
  permittedTools: ["search", "python"],
  evidenceCriteria: "At least one primary source.",
  minIndependentReviewers: 2,
  requireHumanDecision: true as const,
};
const projectInput = (
  actorId: string,
  overrides: Partial<CreateProjectInput> = {},
): CreateProjectInput => ({
  actorId,
  title: "Project",
  visibility: "public",
  ...policy,
  ...overrides,
});

const draft = (
  overrides: Partial<CreateRecordInput> = {},
): CreateRecordInput => ({
  operationId: randomUUID(),
  projectId: p1.id,
  content: { kind: "question", title: "Title", body: "Body" },
  visibility: "private",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
  ...overrides,
});
const person = (actorId: string): WriteIdentity => ({
  type: "person",
  actorId,
});
const asAgent = (): WriteIdentity => ({
  type: "agent",
  actorId: agent,
  model: "model-1",
});
const create = (
  identity: WriteIdentity,
  overrides: Partial<CreateRecordInput> = {},
) => createRecord(sql, { identity, authorize }, draft(overrides));
const revise = (
  identity: WriteIdentity,
  { recordId, revisionId }: RevisionRef,
  overrides: Partial<AppendRevisionInput> = {},
) =>
  appendRevision(
    sql,
    { identity, authorize },
    { ...draft(), recordId, baseRevisionId: revisionId, ...overrides },
  );

const setRole = (targetActorId: string, role: Role, project = p1) =>
  upsertMembership(sql, {
    actorId: project === p1 ? alice : bob,
    projectId: project.id,
    targetActorId,
    role,
  });
const remove = (targetActorId: string) =>
  removeMembership(sql, { actorId: alice, projectId: p1.id, targetActorId });
const roleOf = async (actorId: string, projectId = p1.id) =>
  (
    await sql`select role from memberships
      where project_id = ${projectId} and actor_id = ${actorId}`
  )[0]?.role;
const auditActions = async (projectId = p1.id) =>
  (
    await sql`select action from audit_events where project_id = ${projectId}
      order by created_at`
  ).map((row) => row.action);

async function grant(
  actions: string[],
  project = p1,
  expired = false,
  ownerId = alice,
) {
  const id = randomUUID();
  await sql`insert into agent_grants
    (id, project_id, agent_id, owner_id, actions, created_at, expires_at)
    values (${id}, ${project.id}, ${agent}, ${ownerId}, ${actions},
      now() - interval '2 hours',
      now() + ${expired ? "-1 hour" : "1 hour"}::interval)`;
  return id;
}

async function register(username: string) {
  const { token } = await createInvitation(sql, { adminActorId: root });
  const { account } = await registerWithInvitation(sql, {
    inviteToken: token,
    username,
    displayName: username,
    password: "correct horse battery",
  });
  return account.actorId;
}

beforeEach(async () => {
  const schema = `access_projects_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create schema "${schema}"`);
  schemas.push(schema);
  sql = postgres(databaseUrl, {
    max: 4,
    onnotice: () => {},
    connection: { search_path: schema },
  });
  clients.push(sql);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${randomUUID()})`;
  const first = await bootstrapFirstAdmin(sql, {
    username: "root.admin",
    displayName: "Root",
    password: "correct horse battery",
  });
  root = first.account.actorId;
  alice = await register("alice");
  bob = await register("bob");
  carol = await register("carol");
  dave = await register("dave");
  agent = randomUUID();
  await sql`insert into actors (id, kind, display_name, owner_id)
    values (${agent}, 'agent', 'Helper', ${alice})`;
  p1 = await createProject(sql, projectInput(alice, { title: "P1" }));
  p2 = await createProject(
    sql,
    projectInput(bob, { title: "P2", visibility: "private" }),
  );
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => {})));
  for (const name of schemas)
    await admin
      .unsafe(`drop schema if exists "${name}" cascade`)
      .catch(() => {});
  await admin.end({ timeout: 5 }).catch(() => {});
});

describe("projects", () => {
  test("stores the full policy, an owner, and an audit event", async () => {
    const [installation] = await sql`select id from installation`;
    expect(p1).toEqual({
      id: expect.any(String),
      originId: installation?.id,
      title: "P1",
      visibility: "public",
      createdAt: expect.any(Date),
      policy,
    });
    expect(
      await getProject(sql, { viewerActorId: alice, projectId: p1.id }),
    ).toEqual(p1);
    expect(await roleOf(alice)).toBe("owner");
    expect(await auditActions()).toEqual(["project.created"]);
    const { minIndependentReviewers, requireHumanDecision, ...required } =
      projectInput(alice);
    expect([minIndependentReviewers, requireHumanDecision]).toEqual([2, true]);
    expect((await createProject(sql, required)).policy).toMatchObject({
      minIndependentReviewers: 1,
      requireHumanDecision: true,
    });
  });

  test("only active people with accounts create projects", async () => {
    await suspendAccount(sql, { adminActorId: root, targetActorId: carol });
    for (const actorId of [carol, agent, randomUUID()])
      await expect(
        createProject(sql, projectInput(actorId)),
      ).rejects.toMatchObject(failsWith("forbidden"));
    const bad: object[] = [
      { title: " " },
      { title: "a\0b" },
      { participationRules: "" },
      { permittedTools: ["x", "x"] },
      { minIndependentReviewers: 0 },
      { requireHumanDecision: false },
    ];
    for (const overrides of bad)
      await expect(
        createProject(sql, { ...projectInput(alice), ...overrides }),
      ).rejects.toMatchObject(failsWith("invalid_input"));
  });

  test("anonymous visitors read the public project only", async () => {
    const view = (projectId: string, viewerActorId: string | null = null) =>
      getProject(sql, { viewerActorId, projectId });
    expect(await view(p1.id)).toEqual(p1);
    expect(await view(p2.id)).toBeNull();
    expect(await view(randomUUID())).toBeNull();
    expect(await view(p2.id, alice)).toBeNull();
    expect(await view(p2.id, bob)).toEqual(p2);

    expect(await check(null, "project.read")).toEqual(allowed);
    expect(
      await check(null, "record.read", { recordVisibility: "public" }),
    ).toEqual(allowed);
    expect(
      await check(null, "record.read", { recordVisibility: "private" }),
    ).toEqual(no("unauthenticated"));
    expect(
      await check(null, "project.read", { projectId: randomUUID() }),
    ).toEqual(no("missing_context"));
    for (const projectId of [p1.id, p2.id])
      for (const action of [
        "record.create",
        "record.revise",
        "project.policy.update",
      ] as const)
        expect(await check(null, action, { projectId })).toEqual(
          no("unauthenticated"),
        );
  });

  test("lists public projects and the viewer's own private ones", async () => {
    const titles = async (viewer: string | null) =>
      (await listVisibleProjects(sql, viewer)).map(({ title, role }) => [
        title,
        role,
      ]);
    expect(await titles(null)).toEqual([["P1", null]]);
    expect(await titles(alice)).toEqual([["P1", "owner"]]);
    expect(await titles(root)).toEqual([["P1", null]]);
    expect(await titles(bob)).toEqual([
      ["P2", "owner"],
      ["P1", null],
    ]);
    expect((await listVisibleProjects(sql, null))[0]).toEqual({
      ...p1,
      role: null,
    });
    await suspendAccount(sql, { adminActorId: root, targetActorId: bob });
    expect(await titles(bob)).toEqual([["P1", null]]);
  });

  test("owners alone update the policy, and only what they name", async () => {
    await setRole(carol, "reviewer");
    await setRole(dave, "admin");
    const change = (actorId: string, projectId = p1.id) =>
      updateProjectPolicy(sql, {
        actorId,
        projectId,
        visibility: "private",
        permittedTools: [],
      });
    for (const actorId of [carol, dave, bob, root, agent])
      await expect(change(actorId)).rejects.toMatchObject(
        failsWith("forbidden"),
      );
    await expect(change(alice, randomUUID())).rejects.toMatchObject(
      failsWith("forbidden"),
    );
    await expect(
      updateProjectPolicy(sql, { actorId: alice, projectId: p1.id }),
    ).rejects.toMatchObject(failsWith("invalid_input"));
    expect(await change(alice)).toEqual({
      ...p1,
      visibility: "private",
      policy: { ...policy, permittedTools: [] },
    });
    expect((await auditActions()).at(-1)).toBe("project.policy_updated");
    expect(
      await getProject(sql, { viewerActorId: null, projectId: p1.id }),
    ).toBeNull();
  });
});

describe("live authorization", () => {
  const matrix: [Role, boolean, boolean, boolean][] = [
    // role, writes, reviews, manages
    ["guest", false, false, false],
    ["member", true, false, false],
    ["reviewer", true, true, false],
    ["owner", true, true, true],
    ["admin", false, false, false],
  ];
  test.each(matrix)("%s", async (role, writes, reviews, manages) => {
    const { revision } = await create(person(alice));
    await setRole(carol, role);
    const others = { authorId: alice, authorEffectiveOwnerId: alice };
    const can = async (action: AccessAction) =>
      (await check(carol, action, { recordVisibility: "private", ...others }))
        .allowed;
    expect(await can("project.read")).toBe(true);
    expect(await can("record.read")).toBe(true);
    expect(await can("record.create")).toBe(writes);
    expect(await can("record.revise")).toBe(writes);
    expect(await can("review.decide")).toBe(reviews);
    expect(await can("conclusion.accept")).toBe(reviews);
    expect(await can("project.membership.manage")).toBe(manages);
    expect(await can("project.ownership.transfer")).toBe(manages);

    const attempts = [
      () => create(person(carol)),
      () => revise(person(carol), revision.ref),
    ];
    for (const attempt of attempts)
      if (writes) expect((await attempt()).replayed).toBe(false);
      else await expect(attempt()).rejects.toMatchObject(denied);
    // A role in one project gives nothing in the other.
    await expect(
      create(person(carol), { projectId: p2.id }),
    ).rejects.toMatchObject(denied);
  });

  test("a review needs an author who is someone else", async () => {
    await setRole(carol, "reviewer");
    expect(await check(carol, "review.decide")).toEqual(no("missing_context"));
    expect(
      await check(carol, "review.decide", {
        authorId: carol,
        authorEffectiveOwnerId: carol,
      }),
    ).toEqual(no("self_review"));
    expect(
      await check(alice, "review.decide", {
        authorId: agent,
        authorEffectiveOwnerId: alice,
      }),
    ).toEqual(no("same_effective_owner"));
  });

  test("links need write access here and read access there", async () => {
    const hidden = await create(person(bob), { projectId: p2.id });
    const link = (identity: WriteIdentity) =>
      create(identity, {
        links: [{ relation: "inspired_by", to: hidden.revision.ref }],
      });
    await expect(link(person(alice))).rejects.toMatchObject(denied);
    await setRole(alice, "guest", p2);
    expect((await link(person(alice))).links).toHaveLength(1);
    // Reading the target is not enough without write access to the source.
    await expect(link(person(bob))).rejects.toMatchObject(denied);

    await grant(["record.create", "revision.link"]);
    await expect(link(asAgent())).rejects.toMatchObject(denied);
    const target = await grant(["record.read"], p2);
    expect((await link(asAgent())).links).toHaveLength(1);
    await sql`update agent_grants set revoked_at = now() where id = ${target}`;
    await expect(link(asAgent())).rejects.toMatchObject(denied);
  });

  test("an unknown actor is refused", async () => {
    expect(await check(randomUUID(), "project.read")).toEqual(
      no("unauthenticated"),
    );
  });
});

describe("revocation at use time", () => {
  test("a removed member loses reads, writes, and replays", async () => {
    await setRole(carol, "member", p2);
    const operationId = randomUUID();
    const input = { operationId, projectId: p2.id };
    const { revision } = await create(person(carol), input);
    expect((await create(person(carol), input)).replayed).toBe(true);

    await removeMembership(sql, {
      actorId: bob,
      projectId: p2.id,
      targetActorId: carol,
    });
    await expect(create(person(carol), input)).rejects.toMatchObject(denied);
    await expect(
      create(person(carol), { projectId: p2.id }),
    ).rejects.toMatchObject(denied);
    await expect(
      revise(person(carol), revision.ref, { projectId: p2.id }),
    ).rejects.toMatchObject(denied);
    expect(
      await getProject(sql, { viewerActorId: carol, projectId: p2.id }),
    ).toBeNull();
    expect(
      await check(carol, "record.read", {
        projectId: p2.id,
        recordVisibility: "private",
      }),
    ).toEqual(no("insufficient_role"));
    expect(await listVisibleProjects(sql, carol)).toHaveLength(1);
  });

  test("a removal waits for a write that was already authorized", async () => {
    await setRole(carol, "member");
    const removal = await sql.begin(async (tx) => {
      expect(
        await authorizeDbAction(tx, {
          actorId: carol,
          projectId: p1.id,
          action: "record.create",
        }),
      ).toEqual(allowed);
      let settled = false;
      const pending = remove(carol).finally(() => {
        settled = true;
      });
      await expect
        .poll(
          async () =>
            (await sql`select from pg_locks where not granted`).length,
          { timeout: 5_000, interval: 10 },
        )
        .toBeGreaterThan(0);
      expect(settled).toBe(false);
      return { pending };
    });
    await removal.pending;
    expect((await check(carol, "record.create")).allowed).toBe(false);
  });

  test("a suspended member is refused until restored", async () => {
    await setRole(carol, "member");
    const target = { adminActorId: root, targetActorId: carol };
    await suspendAccount(sql, target);
    expect(await check(carol, "project.read")).toEqual(no("account_suspended"));
    await expect(create(person(carol))).rejects.toMatchObject({
      code: "identity_rejected",
    });
    await unsuspendAccount(sql, target);
    expect(await check(carol, "record.create")).toEqual(allowed);
  });
});

describe("administrators without research rights", () => {
  const authored = () => ({ authorId: bob, authorEffectiveOwnerId: bob });

  test("an instance administrator manages accounts, not research", async () => {
    for (const action of [
      "admin.invitations.manage",
      "admin.accounts.suspend",
      "admin.recovery.issue",
    ] as const) {
      expect(await authorizeDbAction(sql, { actorId: root, action })).toEqual(
        allowed,
      );
      expect(await authorizeDbAction(sql, { actorId: alice, action })).toEqual(
        no("admin_required"),
      );
    }
    await createInvitation(sql, { adminActorId: root });
    await suspendAccount(sql, { adminActorId: root, targetActorId: dave });

    expect(
      await getProject(sql, { viewerActorId: root, projectId: p2.id }),
    ).toBeNull();
    for (const project of [p1, p2]) {
      for (const action of [
        "record.create",
        "review.decide",
        "conclusion.accept",
        "project.membership.manage",
      ] as const)
        expect(
          await check(root, action, { projectId: project.id, ...authored() }),
        ).toEqual(no("insufficient_role"));
      await expect(
        create(person(root), { projectId: project.id }),
      ).rejects.toMatchObject(denied);
    }
  });

  test("a project admin reads, but neither writes nor reviews", async () => {
    await setRole(carol, "admin", p2);
    const scope = { projectId: p2.id, ...authored() };
    expect(await check(carol, "project.read", scope)).toEqual(allowed);
    for (const action of [
      "record.create",
      "record.revise",
      "review.decide",
      "conclusion.accept",
      "project.membership.manage",
    ] as const)
      expect(await check(carol, action, scope)).toEqual(
        no("insufficient_role"),
      );
    await expect(
      create(person(carol), { projectId: p2.id }),
    ).rejects.toMatchObject(denied);
  });
});

describe("delegated agents", () => {
  test("act only where the grant and the owner's role overlap", async () => {
    expect(await check(agent, "record.create")).toEqual(no("grant_inactive"));
    await grant([
      "record.create",
      "review.decide",
      "project.membership.manage",
      "project.policy.update",
      "not.an.action",
    ]);
    const { revision } = await create(asAgent());
    expect(revision.contributors[0]).toMatchObject({
      type: "agent",
      operator: { actorId: alice },
    });
    await expect(revise(asAgent(), revision.ref)).rejects.toMatchObject(denied);
    expect(await check(agent, "record.revise")).toEqual(
      no("grant_not_permitted"),
    );
    for (const action of [
      "review.decide",
      "project.membership.manage",
      "project.policy.update",
    ] as const)
      expect(
        await check(agent, action, {
          authorId: bob,
          authorEffectiveOwnerId: bob,
        }),
      ).toEqual(no("agent_forbidden"));
    expect(await check(agent, "record.create", { projectId: p2.id })).toEqual(
      no("grant_inactive"),
    );
  });

  test("stop when the grant is revoked or has expired", async () => {
    await grant(["record.create"], p1, true);
    expect(await check(agent, "record.create")).toEqual(no("grant_inactive"));
    const id = await grant(["record.create"]);
    const input = { operationId: randomUUID() };
    await create(asAgent(), input);
    await sql`update agent_grants set revoked_at = now() where id = ${id}`;
    await expect(create(asAgent(), input)).rejects.toMatchObject(denied);
    await expect(create(asAgent())).rejects.toMatchObject(denied);
  });

  test("stop when the owner is demoted, removed, or suspended", async () => {
    await setRole(bob, "owner");
    await grant(["record.create"]);
    await setRole(alice, "guest");
    expect(await check(agent, "record.create")).toEqual(
      no("insufficient_role"),
    );
    const asBob = { actorId: bob, projectId: p1.id, targetActorId: alice };
    await upsertMembership(sql, { ...asBob, role: "member" });
    expect(await check(agent, "record.create")).toEqual(allowed);
    await suspendAccount(sql, { adminActorId: root, targetActorId: alice });
    expect(await check(agent, "record.create")).toEqual(
      no("account_suspended"),
    );
    await unsuspendAccount(sql, { adminActorId: root, targetActorId: alice });
    await removeMembership(sql, asBob);
    expect(await check(agent, "record.create")).toEqual(no("grant_inactive"));
    // Rejoining does not revive the old grant.
    await upsertMembership(sql, { ...asBob, role: "member" });
    expect(await check(agent, "record.create")).toEqual(no("grant_inactive"));
  });
});

describe("memberships", () => {
  test("grants, updates, lists, and removes, with an audit trail", async () => {
    const found = await findAccountByUsername(sql, " Carol ");
    expect(found).toEqual({
      actorId: carol,
      username: "carol",
      displayName: "carol",
      isAdmin: false,
      suspended: false,
    });
    expect(await findAccountByUsername(sql, "nobody")).toBeNull();
    expect(await findAccountByUsername(sql, "a\0b")).toBeNull();

    await setRole(carol, "guest");
    await setRole(carol, "reviewer");
    const roster = await listMemberships(sql, {
      viewerActorId: carol,
      projectId: p1.id,
    });
    expect(roster).toEqual([
      expect.objectContaining({ actorId: alice, role: "owner" }),
      {
        actorId: carol,
        username: "carol",
        displayName: "carol",
        role: "reviewer",
        suspended: false,
        createdAt: expect.any(Date),
      },
    ]);
    await remove(carol);
    await expect(remove(carol)).rejects.toMatchObject(failsWith("not_found"));
    for (const target of [agent, randomUUID()])
      await expect(setRole(target, "member")).rejects.toMatchObject(
        failsWith("not_found"),
      );
    expect(await auditActions()).toEqual([
      "project.created",
      "membership.granted",
      "membership.updated",
      "membership.removed",
    ]);
  });

  test("outsiders cannot see the roster or change it", async () => {
    await setRole(carol, "reviewer");
    for (const viewerActorId of [bob, root, agent])
      await expect(
        listMemberships(sql, { viewerActorId, projectId: p1.id }),
      ).rejects.toMatchObject(failsWith("forbidden"));
    for (const actorId of [bob, root, carol, agent]) {
      const target = { actorId, projectId: p1.id, targetActorId: carol };
      await expect(
        upsertMembership(sql, { ...target, role: "owner" }),
      ).rejects.toMatchObject(failsWith("forbidden"));
      await expect(removeMembership(sql, target)).rejects.toMatchObject(
        failsWith("forbidden"),
      );
    }
    expect(await roleOf(carol)).toBe("reviewer");
  });

  test("the last owner can be neither removed nor demoted", async () => {
    await setRole(carol, "member");
    const before = await auditActions();
    await expect(remove(alice)).rejects.toMatchObject(failsWith("last_owner"));
    await expect(setRole(alice, "member")).rejects.toMatchObject(
      failsWith("last_owner"),
    );
    expect(await roleOf(alice)).toBe("owner");
    expect(await auditActions()).toEqual(before);
    await setRole(carol, "owner");
    await remove(alice);
    expect(await roleOf(alice)).toBeUndefined();
  });

  test("two owners who leave at once still leave one behind", async () => {
    await setRole(carol, "owner");
    const leave = (id: string) =>
      removeMembership(sql, {
        actorId: id,
        projectId: p1.id,
        targetActorId: id,
      });
    const results = await Promise.allSettled([leave(alice), leave(carol)]);
    expect(
      results
        .map((r) => (r.status === "fulfilled" ? "ok" : r.reason.code))
        .sort(),
    ).toEqual(["last_owner", "ok"]);
    const owners = await sql`select from memberships
      where project_id = ${p1.id} and role = 'owner'`;
    expect(owners).toHaveLength(1);
  });
});

describe("ownership transfer", () => {
  const transfer = (
    newOwnerActorId: string,
    previousOwnerRole?: "member" | "reviewer" | "remove",
    actorId = alice,
  ) =>
    transferOwnership(sql, {
      actorId,
      projectId: p1.id,
      newOwnerActorId,
      ...(previousOwnerRole && { previousOwnerRole }),
    });

  test.each([
    [undefined, "member"],
    ["reviewer", "reviewer"],
    ["remove", undefined],
  ] as const)("previous owner choice %s leaves %s", async (choice, role) => {
    await setRole(carol, "guest");
    await transfer(carol, choice);
    expect(await roleOf(carol)).toBe("owner");
    expect(await roleOf(alice)).toBe(role);
    expect((await auditActions()).at(-1)).toBe("project.ownership_transferred");
    await expect(transfer(dave)).rejects.toMatchObject(failsWith("forbidden"));
    expect(await check(carol, "project.policy.update")).toEqual(allowed);
  });

  test("needs an owner and a different, active person", async () => {
    await setRole(carol, "reviewer");
    for (const actorId of [carol, bob, root])
      await expect(transfer(dave, "member", actorId)).rejects.toMatchObject(
        failsWith("forbidden"),
      );
    await expect(transfer(alice)).rejects.toMatchObject(
      failsWith("invalid_input"),
    );
    await expect(transfer(agent)).rejects.toMatchObject(failsWith("not_found"));
    await suspendAccount(sql, { adminActorId: root, targetActorId: dave });
    await expect(transfer(dave)).rejects.toMatchObject(
      failsWith("account_suspended"),
    );
    expect(await roleOf(alice)).toBe("owner");
    expect(await roleOf(dave)).toBeUndefined();
  });
});
