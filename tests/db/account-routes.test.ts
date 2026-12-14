import { randomUUID } from "node:crypto";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { GET as me } from "../../apps/web/app/api/account/me/route";
import { POST as recover } from "../../apps/web/app/api/account/recover/route";
import { POST as recoveryCodes } from "../../apps/web/app/api/account/recovery-codes/route";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { DELETE as revokeSession } from "../../apps/web/app/api/account/sessions/[sessionId]/route";
import { GET as listSessions } from "../../apps/web/app/api/account/sessions/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import { POST as signOut } from "../../apps/web/app/api/account/sign-out/route";
import { DELETE as revokeInvitation } from "../../apps/web/app/api/admin/invitations/[invitationId]/route";
import {
  POST as createInvitation,
  GET as listInvitations,
} from "../../apps/web/app/api/admin/invitations/route";
import { DELETE as removeMember } from "../../apps/web/app/api/projects/[projectId]/members/[actorId]/route";
import {
  GET as listMembers,
  POST as setMember,
} from "../../apps/web/app/api/projects/[projectId]/members/route";
import { POST as transfer } from "../../apps/web/app/api/projects/[projectId]/transfer-ownership/route";
import {
  POST as createProject,
  GET as listProjects,
} from "../../apps/web/app/api/projects/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import { bootstrapFirstAdmin } from "../../packages/core/src/access";

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });

interface Options {
  method?: string;
  cookie?: string;
  body?: unknown;
  headers?: Record<string, string>;
}
interface Person {
  cookie: string;
  actorId: string;
  codes: string[];
}
// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted, not typed.
type Reply = { status: number; body: any; setCookie: string; headers: Headers };

const GET: Options = { method: "GET" };
const DELETE: Options = { method: "DELETE" };
const params = <T>(value: T) => ({ params: Promise.resolve(value) });
const failure = (code: string) => ({
  error: { code, message: expect.any(String) },
});

const request = ({
  method = "POST",
  cookie,
  body,
  headers = { origin: ORIGIN },
}: Options) =>
  new Request(`${ORIGIN}/api`, {
    method,
    headers: { ...headers, ...(cookie && { cookie }) },
    ...(body !== undefined && {
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  });

async function call<Rest extends unknown[]>(
  handler: (request: Request, ...rest: Rest) => Promise<Response>,
  options: Options,
  ...rest: Rest
): Promise<Reply> {
  const response = await handler(request(options), ...rest);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return {
    status: response.status,
    body: await response.json(),
    setCookie: response.headers.get("set-cookie") ?? "",
    headers: response.headers,
  };
}

const cookieOf = (reply: Reply) => reply.setCookie.split(";")[0] ?? "";
const login = (username: string, password = PASSWORD) =>
  call(signIn, { body: { username, password, label: "Test" } });
const whoami = async (cookie: string) =>
  (await call(me, { ...GET, cookie })).body.account?.username ?? null;

let schema: string;
let root: string;

async function join(username: string): Promise<Person> {
  const invite = await call(createInvitation, { cookie: root, body: {} });
  const reply = await call(register, {
    body: {
      inviteToken: invite.body.token,
      username,
      displayName: username,
      password: PASSWORD,
    },
  });
  expect(reply.status).toBe(201);
  return {
    cookie: cookieOf(reply),
    actorId: reply.body.account.actorId,
    codes: reply.body.recoveryCodes,
  };
}

async function newProject(
  { cookie }: Person,
  visibility: string,
): Promise<string> {
  const reply = await call(createProject, {
    cookie,
    body: {
      title: `A ${visibility} project`,
      visibility,
      participationRules: "Cite sources.",
      permittedTools: ["search"],
      evidenceCriteria: "One primary source.",
    },
  });
  expect(reply).toMatchObject({
    status: 201,
    body: { role: "owner", policy: { minIndependentReviewers: 1 } },
  });
  return reply.body.project.id;
}

beforeEach(async () => {
  schema = `account_routes_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create schema "${schema}"`);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("search_path", schema);
  vi.stubEnv("DATABASE_URL", scoped.toString());
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("FILE_ROOT", "/tmp/account-routes");
  vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
  vi.spyOn(console, "log").mockImplementation(() => {});
  await migrate(getWebSql(), await loadMigrations());
  await getWebSql()`insert into installation (id) values (${randomUUID()})`;
  await bootstrapFirstAdmin(getWebSql(), {
    username: "root.admin",
    displayName: "Root",
    password: PASSWORD,
  });
  root = cookieOf(await login("root.admin"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWebSql();
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
});

afterAll(() => admin.end({ timeout: 5 }));

describe("sessions", () => {
  test("the cookie signs in and out, and the token stays out of the body", async () => {
    const reply = await login("root.admin");
    expect(reply.status).toBe(200);
    expect(reply.setCookie).toMatch(
      /^fw_session=[\w-]{43}; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const maxAge = Number(/Max-Age=(\d+)/.exec(reply.setCookie)?.[1]);
    expect(Math.abs(maxAge - 30 * 24 * 3600)).toBeLessThan(60);
    const cookie = cookieOf(reply);
    expect(Object.keys(reply.body).sort()).toEqual(["account", "session"]);
    expect(JSON.stringify(reply.body)).not.toContain(cookie.split("=")[1]);
    expect(await whoami(`other=1; ${cookie}`)).toBe("root.admin");

    const out = await call(signOut, { cookie });
    expect(out).toMatchObject({ status: 200, body: { ok: true } });
    expect(out.setCookie).toContain("fw_session=; Max-Age=0");
    expect((await call(me, { ...GET, cookie })).body).toEqual({
      account: null,
      session: null,
    });
    expect((await call(signOut, {})).status).toBe(200);
  });

  test("an https site sets a Secure cookie and rejects cross-origin sign-in", async () => {
    vi.stubEnv("PUBLIC_URL", "https://research.example");
    expect(await login("root.admin")).toMatchObject({
      status: 403,
      body: failure("forbidden"),
      setCookie: "",
    });
    const reply = await call(signIn, {
      headers: { origin: "https://research.example" },
      body: { username: "root.admin", password: PASSWORD },
    });
    expect(reply.status).toBe(200);
    expect(reply.setCookie).toMatch(/; Secure$/);
  });

  test("bad credentials, bad JSON, and no session are rejected safely", async () => {
    expect(await login("root.admin", "wrong password here")).toMatchObject({
      status: 401,
      body: failure("invalid_credentials"),
      setCookie: "",
    });
    for (const body of ["{", "[]", "null", "", { username: 1 }]) {
      expect(await call(signIn, { body })).toMatchObject({
        status: 400,
        body: failure("invalid_input"),
      });
    }
    for (const cookie of ["", "fw_session=unknown"]) {
      expect(await call(listSessions, { ...GET, cookie })).toMatchObject({
        status: 401,
        body: failure("unauthenticated"),
      });
    }
  });

  test("an unexpected failure returns a generic 500", async () => {
    await getWebSql()`drop table sessions cascade`;
    expect(await call(me, { ...GET, cookie: root })).toMatchObject({
      status: 500,
      body: {
        error: { code: "internal_error", message: "Something went wrong" },
      },
    });
  });

  test("sessions can be listed and revoked one by one or all at once", async () => {
    const alice = await join("alice");
    const second = cookieOf(await login("alice"));
    const third = cookieOf(await login("alice"));
    const { body } = await call(listSessions, { ...GET, cookie: second });
    expect(body.sessions).toHaveLength(3);
    const current = body.currentSessionId;
    const { body: own } = await call(me, { ...GET, cookie: second });
    expect(own.session.id).toBe(current);

    const revoke = (sessionId: string, cookie: string) =>
      call(revokeSession, { ...DELETE, cookie }, params({ sessionId }));
    expect(await revoke(current, root)).toMatchObject({ status: 404 });
    expect(await revoke("nope", third)).toMatchObject({ status: 400 });
    const other = await revoke(current, third);
    expect(other).toMatchObject({ status: 200, setCookie: "" });
    expect(await whoami(second)).toBeNull();

    const { body: mine } = await call(me, { ...GET, cookie: third });
    const self = await revoke(mine.session.id, third);
    expect(self.setCookie).toContain("Max-Age=0");

    const fourth = cookieOf(await login("alice"));
    const all = await revoke("all", fourth);
    expect(all).toMatchObject({ status: 200, body: { ok: true } });
    expect(all.setCookie).toContain("Max-Age=0");
    expect(await whoami(alice.cookie)).toBeNull();
    expect(await whoami(fourth)).toBeNull();
    expect(await whoami(root)).toBe("root.admin");
  });
});

describe("same-origin check", () => {
  const rejected = {
    status: 403,
    body: {
      error: { code: "forbidden", message: "Cross-origin request rejected" },
    },
  };

  test("foreign, null, and missing origins are rejected", async () => {
    const bad = [
      {},
      { origin: "https://evil.example" },
      { origin: "null", referer: `${ORIGIN}/account` },
      { origin: "https://evil.example", referer: `${ORIGIN}/account` },
      { referer: `${ORIGIN}.evil.example/` },
      { referer: "not a url" },
    ] as Record<string, string>[];
    for (const headers of bad) {
      const options = { cookie: root, headers };
      expect(await call(signOut, options)).toMatchObject(rejected);
      expect(await call(createInvitation, options)).toMatchObject(rejected);
    }
    expect(await whoami(root)).toBe("root.admin");
  });

  test("every cookie-authenticated change is covered", async () => {
    const options = { cookie: root, headers: {} };
    const id = randomUUID();
    const remove = { ...options, ...DELETE };
    const replies = await Promise.all([
      call(recoveryCodes, options),
      call(createProject, options),
      call(revokeSession, remove, params({ sessionId: "all" })),
      call(revokeInvitation, remove, params({ invitationId: id })),
      call(setMember, options, params({ projectId: id })),
      call(removeMember, remove, params({ projectId: id, actorId: id })),
      call(transfer, options, params({ projectId: id })),
    ]);
    for (const reply of replies) expect(reply).toMatchObject(rejected);
  });

  test("a Referer or an extra allowed origin is accepted", async () => {
    const referer = { referer: `${ORIGIN}/account?tab=1` };
    expect(
      (await call(recoveryCodes, { cookie: root, headers: referer })).status,
    ).toBe(200);
    vi.stubEnv("ALLOWED_ORIGINS", `${ORIGIN},https://alt.example`);
    const alt = { origin: "https://alt.example" };
    expect(
      (await call(recoveryCodes, { cookie: root, headers: alt })).status,
    ).toBe(200);
  });
});

describe("invitations and recovery", () => {
  test("an administrator creates, lists, and revokes invitations", async () => {
    const created = await call(createInvitation, {
      cookie: root,
      body: { note: "For Alice", ttlSeconds: 3600 },
    });
    expect(created.status).toBe(201);
    const { invitation, token } = created.body;
    const listed = await call(listInvitations, { ...GET, cookie: root });
    expect(listed.body.invitations).toEqual([invitation]);
    expect(JSON.stringify(listed.body)).not.toContain(token);

    const revoke = () =>
      call(
        revokeInvitation,
        { ...DELETE, cookie: root },
        params({ invitationId: invitation.id }),
      );
    expect(await revoke()).toMatchObject({ status: 200, body: { ok: true } });
    expect(await revoke()).toMatchObject({ status: 404 });
    const body = {
      inviteToken: token,
      username: "alice",
      displayName: "Alice",
      password: PASSWORD,
    };
    expect(await call(register, { body })).toMatchObject({
      status: 400,
      body: failure("invalid_invitation"),
      setCookie: "",
    });
  });

  test("other people cannot manage invitations", async () => {
    const { cookie } = await join("alice");
    const target = params({ invitationId: randomUUID() });
    const denied = { status: 403, body: failure("access_denied") };
    for (const reply of [
      await call(listInvitations, { ...GET, cookie }),
      await call(createInvitation, { cookie, body: {} }),
      await call(revokeInvitation, { ...DELETE, cookie }, target),
    ]) {
      expect(reply).toMatchObject(denied);
    }
    expect((await call(listInvitations, GET)).status).toBe(401);
  });

  test("registration signs in, returns codes once, and rejects bad details", async () => {
    const alice = await join("alice");
    expect(await whoami(alice.cookie)).toBe("alice");
    expect(alice.codes).toHaveLength(8);
    const { body } = await call(createInvitation, { cookie: root, body: {} });
    const attempt = (overrides: object) =>
      call(register, {
        body: {
          inviteToken: body.token,
          username: "alice",
          displayName: "Other",
          password: PASSWORD,
          ...overrides,
        },
      });
    expect(await attempt({})).toMatchObject({
      status: 409,
      body: failure("username_taken"),
    });
    expect(await attempt({ username: "bob", password: "short" })).toMatchObject(
      { status: 400, body: failure("invalid_password") },
    );
    expect((await attempt({ username: "bob" })).status).toBe(201);
    expect(await attempt({ username: "carol" })).toMatchObject({
      status: 400,
      body: failure("invalid_invitation"),
    });
  });

  test("a recovery code resets the password without email", async () => {
    const alice = await join("alice");
    const newPassword = "a brand new password";
    const redeem = (recoveryToken: string | undefined) =>
      call(recover, {
        body: { username: "alice", recoveryToken, newPassword },
      });
    const done = await redeem(alice.codes[0]);
    expect(done).toMatchObject({ status: 200, body: { ok: true } });
    expect(done.setCookie).toContain("Max-Age=0");
    expect(await whoami(alice.cookie)).toBeNull();
    expect((await login("alice")).status).toBe(401);
    const cookie = cookieOf(await login("alice", newPassword));
    expect(await redeem(alice.codes[0])).toMatchObject({
      status: 400,
      body: failure("invalid_recovery"),
    });

    const replaced = await call(recoveryCodes, { cookie });
    expect(replaced.body.recoveryCodes).toHaveLength(8);
    expect((await redeem(alice.codes[1])).status).toBe(400);
    expect((await redeem(replaced.body.recoveryCodes[0])).status).toBe(200);
  });
});

describe("projects and members", () => {
  let alice: Person;
  let bob: Person;
  let open: string;
  let closed: string;

  const members = (cookie: string, projectId: string) =>
    call(listMembers, { ...GET, cookie }, params({ projectId }));
  const assign = (
    cookie: string,
    projectId: string,
    username: string,
    role: string,
  ) =>
    call(
      setMember,
      { cookie, body: { username, role } },
      params({ projectId }),
    );
  const remove = (cookie: string, projectId: string, actorId: string) =>
    call(removeMember, { ...DELETE, cookie }, params({ projectId, actorId }));
  const visible = async (cookie = "") =>
    (await call(listProjects, { ...GET, cookie })).body.projects.map(
      (project: { id: string }) => project.id,
    );

  beforeEach(async () => {
    alice = await join("alice");
    bob = await join("bob");
    open = await newProject(alice, "public");
    closed = await newProject(alice, "private");
  });

  test("anonymous visitors see public projects only", async () => {
    expect(await visible()).toEqual([open]);
    expect(await visible(bob.cookie)).toEqual([open]);
    expect(await visible(root)).toEqual([open]);
    expect(await visible(alice.cookie)).toEqual([closed, open]);
    expect((await members("", open)).status).toBe(401);
    expect((await call(createProject, { body: {} })).status).toBe(401);
  });

  test("a body cannot name another person as the creator", async () => {
    const body = {
      actorId: alice.actorId,
      title: "Mine",
      visibility: "private",
      participationRules: "Rules",
      permittedTools: [],
      evidenceCriteria: "Evidence",
    };
    const { cookie } = bob;
    const reply = await call(createProject, { cookie, body });
    const roster = await members(cookie, reply.body.project.id);
    expect(roster.body.members).toMatchObject([{ actorId: bob.actorId }]);
  });

  test("an instance administrator without membership is denied", async () => {
    const denied = { status: 403, body: failure("forbidden") };
    expect(await members(root, closed)).toMatchObject(denied);
    expect(await members(root, open)).toMatchObject(denied);
    expect(await members(root, randomUUID())).toMatchObject(denied);
    expect(await assign(root, closed, "root.admin", "owner")).toMatchObject(
      denied,
    );
    expect(await remove(root, closed, alice.actorId)).toMatchObject(denied);
  });

  test("owners add, change, and remove members", async () => {
    const added = await assign(alice.cookie, closed, "Bob", "member");
    expect(added).toMatchObject({
      status: 200,
      body: { member: { actorId: bob.actorId, role: "member" } },
    });
    expect(await members(bob.cookie, closed)).toMatchObject({
      status: 200,
      body: {
        project: { id: closed },
        members: [{ username: "alice" }, { username: "bob" }],
        currentActorId: bob.actorId,
        currentRole: "member",
      },
    });
    const changed = await assign(alice.cookie, closed, "bob", "reviewer");
    expect(changed.body.member.role).toBe("reviewer");
    expect((await assign(alice.cookie, closed, "bob", "king")).status).toBe(
      400,
    );
    expect(
      await assign(alice.cookie, closed, "nobody", "member"),
    ).toMatchObject({ status: 404, body: failure("not_found") });
    expect((await assign(alice.cookie, "nope", "bob", "member")).status).toBe(
      400,
    );

    expect(await remove(alice.cookie, closed, bob.actorId)).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    expect((await members(bob.cookie, closed)).status).toBe(403);
    expect(await visible(bob.cookie)).toEqual([open]);
    expect((await remove(alice.cookie, closed, bob.actorId)).status).toBe(404);
  });

  test("people who are not owners cannot probe usernames", async () => {
    await assign(alice.cookie, closed, "bob", "member");
    const handOver = (username: string) =>
      call(
        transfer,
        { cookie: bob.cookie, body: { username } },
        params({ projectId: closed }),
      );
    const replies = [
      await assign(bob.cookie, closed, "alice", "member"),
      await assign(bob.cookie, closed, "nobody", "member"),
      await handOver("alice"),
      await handOver("nobody"),
    ];
    for (const { status, body } of replies) {
      expect({ status, body }).toEqual({
        status: 403,
        body: replies[0]?.body,
      });
    }
  });

  test("the last owner cannot leave or step down", async () => {
    const blocked = { status: 409, body: failure("last_owner") };
    expect(await remove(alice.cookie, closed, alice.actorId)).toMatchObject(
      blocked,
    );
    expect(await assign(alice.cookie, closed, "alice", "member")).toMatchObject(
      blocked,
    );
    expect((await members(alice.cookie, closed)).body.currentRole).toBe(
      "owner",
    );
  });

  test("ownership moves to another person", async () => {
    const handOver = (person: Person, body: object) =>
      call(
        transfer,
        { cookie: person.cookie, body },
        params({ projectId: closed }),
      );
    expect((await handOver(alice, {})).status).toBe(400);
    expect((await handOver(alice, { username: "alice" })).status).toBe(400);
    expect((await handOver(alice, { username: "nobody" })).status).toBe(404);
    expect(
      await handOver(alice, { username: "bob", previousOwnerRole: "reviewer" }),
    ).toMatchObject({ status: 200, body: { ok: true } });
    const roles = async (person: Person) =>
      (await members(person.cookie, closed)).body.currentRole;
    expect(await roles(bob)).toBe("owner");
    expect(await roles(alice)).toBe("reviewer");
    expect(
      (
        await handOver(bob, {
          username: "alice",
          previousOwnerRole: "remove",
        })
      ).status,
    ).toBe(200);
    expect((await members(bob.cookie, closed)).status).toBe(403);
  });
});
