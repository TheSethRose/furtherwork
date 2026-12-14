import type { Role } from "@furtherwork/contracts";
import { describe, expect, it } from "vitest";
import {
  ACCESS_ACTIONS,
  type AccessAction,
  type AccessContext,
  type AccessDecision,
  type AccessDenialReason,
  type AccessPrincipal,
  AGENT_FORBIDDEN_ACTIONS,
  authorizeAction,
  isAgentAllowedAction,
  roleAllowsAction,
} from "./policy";

type HumanPrincipal = Extract<AccessPrincipal, { kind: "human" }>;
type AgentPrincipal = Extract<AccessPrincipal, { kind: "agent" }>;

const human = (
  projectRole: Role | null,
  extra: Partial<HumanPrincipal> = {},
): AccessPrincipal => ({
  kind: "human",
  actorId: "human-1",
  isAdmin: false,
  suspended: false,
  projectRole,
  ...extra,
});

const agent = (
  ownerProjectRole: Role | null,
  extra: Partial<AgentPrincipal> = {},
): AccessPrincipal => ({
  kind: "agent",
  actorId: "agent-1",
  ownerId: "human-1",
  suspended: false,
  ownerSuspended: false,
  ownerProjectRole,
  grantedActions: [],
  grantActive: true,
  ...extra,
});

const ctx = (
  action: AccessAction,
  extra: Partial<AccessContext> = {},
): AccessContext => ({ action, ...extra });

const expectAllowed = (decision: AccessDecision) =>
  expect(decision).toEqual({ allowed: true });

const expectDenied = (decision: AccessDecision, reason: AccessDenialReason) =>
  expect(decision).toEqual({ allowed: false, reason });

const independentAuthor: Partial<AccessContext> = {
  authorId: "author-1",
  authorEffectiveOwnerId: "author-owner-1",
};

const publicTarget: Partial<AccessContext> = {
  targetProjectVisibility: "public",
  targetRecordVisibility: "public",
};

const allRoles: readonly Role[] = [
  "guest",
  "member",
  "reviewer",
  "owner",
  "admin",
];

describe("roleAllowsAction matrix", () => {
  const expected: Record<Role, readonly AccessAction[]> = {
    guest: ["project.read", "record.read"],
    member: [
      "project.read",
      "record.read",
      "record.create",
      "record.revise",
      "revision.link",
      "task.claim",
    ],
    reviewer: [
      "project.read",
      "record.read",
      "record.create",
      "record.revise",
      "revision.link",
      "task.claim",
      "review.decide",
      "conclusion.accept",
    ],
    owner: [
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
    ],
    admin: ["project.read", "record.read"],
  };

  it("matches the explicit per-role matrix for every action", () => {
    for (const role of allRoles) {
      for (const action of ACCESS_ACTIONS) {
        expect(roleAllowsAction(role, action), `${role} ${action}`).toBe(
          expected[role].includes(action),
        );
      }
    }
  });

  it("project admin role never gets writes, reviews, or ownership transfer", () => {
    for (const action of [
      "record.create",
      "record.revise",
      "revision.link",
      "task.claim",
      "review.decide",
      "conclusion.accept",
      "project.ownership.transfer",
      "grant.manage",
    ] satisfies readonly AccessAction[]) {
      expect(roleAllowsAction("admin", action)).toBe(false);
    }
  });
});

describe("agent action bounds", () => {
  it("forbidden set is exact", () => {
    expect([...AGENT_FORBIDDEN_ACTIONS].sort()).toEqual(
      [
        "project.policy.update",
        "project.membership.manage",
        "project.ownership.transfer",
        "review.decide",
        "conclusion.accept",
        "grant.manage",
        "admin.invitations.manage",
        "admin.accounts.suspend",
        "admin.recovery.issue",
      ].sort(),
    );
  });

  it("isAgentAllowedAction is the complement of the forbidden set", () => {
    for (const action of ACCESS_ACTIONS) {
      expect(isAgentAllowedAction(action), action).toBe(
        !AGENT_FORBIDDEN_ACTIONS.has(action),
      );
    }
  });
});

describe("anonymous principal", () => {
  const anon: AccessPrincipal = { kind: "anonymous" };

  it("may read public projects and public records only", () => {
    expectAllowed(
      authorizeAction(
        anon,
        ctx("project.read", { projectVisibility: "public" }),
      ),
    );
    expectAllowed(
      authorizeAction(
        anon,
        ctx("record.read", {
          projectVisibility: "public",
          recordVisibility: "public",
        }),
      ),
    );
  });

  it("is denied private or mixed-visibility reads", () => {
    expectDenied(
      authorizeAction(
        anon,
        ctx("project.read", { projectVisibility: "private" }),
      ),
      "unauthenticated",
    );
    expectDenied(
      authorizeAction(
        anon,
        ctx("record.read", {
          projectVisibility: "public",
          recordVisibility: "private",
        }),
      ),
      "unauthenticated",
    );
    expectDenied(
      authorizeAction(
        anon,
        ctx("record.read", {
          projectVisibility: "private",
          recordVisibility: "public",
        }),
      ),
      "unauthenticated",
    );
    expectDenied(authorizeAction(anon, ctx("project.read")), "unauthenticated");
  });

  it("is denied every non-read action", () => {
    for (const action of ACCESS_ACTIONS) {
      if (action === "project.read" || action === "record.read") continue;
      expectDenied(
        authorizeAction(anon, {
          action,
          projectVisibility: "public",
          recordVisibility: "public",
          targetProjectVisibility: "public",
          targetRecordVisibility: "public",
          ...independentAuthor,
        }),
        "unauthenticated",
      );
    }
  });
});

describe("human project roles", () => {
  it("guest may read (including private) but may not write", () => {
    const guest = human("guest");
    expectAllowed(
      authorizeAction(
        guest,
        ctx("record.read", {
          projectVisibility: "private",
          recordVisibility: "private",
        }),
      ),
    );
    for (const action of [
      "record.create",
      "record.revise",
      "task.claim",
    ] satisfies readonly AccessAction[]) {
      expectDenied(
        authorizeAction(guest, ctx(action, { projectVisibility: "private" })),
        "insufficient_role",
      );
    }
  });

  it("member may write and claim, but may not review or manage", () => {
    const member = human("member");
    for (const action of [
      "record.create",
      "record.revise",
      "task.claim",
    ] satisfies readonly AccessAction[]) {
      expectAllowed(
        authorizeAction(member, ctx(action, { projectVisibility: "private" })),
      );
    }
    for (const action of [
      "review.decide",
      "conclusion.accept",
      "project.policy.update",
      "project.membership.manage",
      "project.ownership.transfer",
      "grant.manage",
    ] satisfies readonly AccessAction[]) {
      expectDenied(
        authorizeAction(member, ctx(action, independentAuthor)),
        "insufficient_role",
      );
    }
  });

  it("reviewer may decide independently, but may not manage", () => {
    const reviewer = human("reviewer");
    for (const action of ["review.decide", "conclusion.accept"] as const) {
      expectAllowed(authorizeAction(reviewer, ctx(action, independentAuthor)));
    }
    for (const action of [
      "project.policy.update",
      "project.membership.manage",
      "project.ownership.transfer",
      "grant.manage",
    ] satisfies readonly AccessAction[]) {
      expectDenied(authorizeAction(reviewer, ctx(action)), "insufficient_role");
    }
  });

  it("owner may manage policy, membership, ownership, and grants", () => {
    const owner = human("owner");
    for (const action of [
      "project.policy.update",
      "project.membership.manage",
      "project.ownership.transfer",
      "grant.manage",
    ] satisfies readonly AccessAction[]) {
      expectAllowed(authorizeAction(owner, ctx(action)));
    }
    expectAllowed(
      authorizeAction(owner, ctx("review.decide", independentAuthor)),
    );
  });

  it("project admin role reads only, with no write/review/conclusion rights", () => {
    const projectAdmin = human("admin");
    expectAllowed(
      authorizeAction(
        projectAdmin,
        ctx("project.read", { projectVisibility: "private" }),
      ),
    );
    expectAllowed(
      authorizeAction(
        projectAdmin,
        ctx("record.read", {
          projectVisibility: "private",
          recordVisibility: "private",
        }),
      ),
    );
    for (const action of ACCESS_ACTIONS) {
      if (action === "project.read" || action === "record.read") continue;
      if (action.startsWith("admin.")) continue;
      expectDenied(
        authorizeAction(projectAdmin, {
          action,
          projectVisibility: "private",
          recordVisibility: "private",
          ...publicTarget,
          ...independentAuthor,
        }),
        "insufficient_role",
      );
    }
  });
});

describe("review independence", () => {
  it("denies self-review by authorId", () => {
    expectDenied(
      authorizeAction(
        human("reviewer"),
        ctx("review.decide", {
          authorId: "human-1",
          authorEffectiveOwnerId: "author-owner-1",
        }),
      ),
      "self_review",
    );
  });

  it("denies review when actor is the author's effective owner", () => {
    expectDenied(
      authorizeAction(
        human("owner"),
        ctx("conclusion.accept", {
          authorId: "author-1",
          authorEffectiveOwnerId: "human-1",
        }),
      ),
      "same_effective_owner",
    );
  });

  it("denies review with missing author context (default deny)", () => {
    expectDenied(
      authorizeAction(human("reviewer"), ctx("review.decide")),
      "missing_context",
    );
    expectDenied(
      authorizeAction(
        human("reviewer"),
        ctx("review.decide", { authorId: "author-1" }),
      ),
      "missing_context",
    );
  });

  it("member and project admin may not review even when independent", () => {
    expectDenied(
      authorizeAction(human("member"), ctx("review.decide", independentAuthor)),
      "insufficient_role",
    );
    expectDenied(
      authorizeAction(human("admin"), ctx("review.decide", independentAuthor)),
      "insufficient_role",
    );
  });
});

describe("instance admin (isAdmin)", () => {
  it("authorizes only admin.* actions without a project role", () => {
    const instanceAdmin = human(null, { isAdmin: true });
    for (const action of [
      "admin.invitations.manage",
      "admin.accounts.suspend",
      "admin.recovery.issue",
    ] satisfies readonly AccessAction[]) {
      expectAllowed(authorizeAction(instanceAdmin, ctx(action)));
    }
  });

  it("confers no project rights without membership", () => {
    const instanceAdmin = human(null, { isAdmin: true });
    // Public reads still work via the authenticated public fallback.
    expectAllowed(
      authorizeAction(
        instanceAdmin,
        ctx("project.read", { projectVisibility: "public" }),
      ),
    );
    expectAllowed(
      authorizeAction(
        instanceAdmin,
        ctx("record.read", {
          projectVisibility: "public",
          recordVisibility: "public",
        }),
      ),
    );
    // Private reads, writes, reviews, conclusions, and management do not.
    expectDenied(
      authorizeAction(
        instanceAdmin,
        ctx("project.read", { projectVisibility: "private" }),
      ),
      "insufficient_role",
    );
    expectDenied(
      authorizeAction(
        instanceAdmin,
        ctx("record.read", {
          projectVisibility: "private",
          recordVisibility: "private",
        }),
      ),
      "insufficient_role",
    );
    for (const action of [
      "record.create",
      "record.revise",
      "task.claim",
      "review.decide",
      "conclusion.accept",
      "project.policy.update",
      "project.membership.manage",
      "project.ownership.transfer",
      "grant.manage",
    ] satisfies readonly AccessAction[]) {
      expectDenied(
        authorizeAction(instanceAdmin, {
          action,
          projectVisibility: "private",
          ...publicTarget,
          ...independentAuthor,
        }),
        "insufficient_role",
      );
    }
  });

  it("non-admin humans are denied admin.* actions", () => {
    expectDenied(
      authorizeAction(human("owner"), ctx("admin.invitations.manage")),
      "admin_required",
    );
    expectDenied(
      authorizeAction(human(null), ctx("admin.recovery.issue")),
      "admin_required",
    );
  });

  it("instance admin with a member role gets member rights plus admin.*", () => {
    const adminMember = human("member", { isAdmin: true });
    expectAllowed(authorizeAction(adminMember, ctx("record.create")));
    expectAllowed(authorizeAction(adminMember, ctx("admin.accounts.suspend")));
    expectDenied(
      authorizeAction(adminMember, ctx("review.decide", independentAuthor)),
      "insufficient_role",
    );
  });

  it("non-member authenticated human gets public reads only", () => {
    const outsider = human(null);
    expectAllowed(
      authorizeAction(
        outsider,
        ctx("record.read", {
          projectVisibility: "public",
          recordVisibility: "public",
        }),
      ),
    );
    expectDenied(
      authorizeAction(
        outsider,
        ctx("record.read", {
          projectVisibility: "public",
          recordVisibility: "private",
        }),
      ),
      "insufficient_role",
    );
    expectDenied(
      authorizeAction(outsider, ctx("record.read")),
      "missing_context",
    );
    expectDenied(
      authorizeAction(outsider, ctx("record.create")),
      "insufficient_role",
    );
  });
});

describe("suspension", () => {
  it("suspended humans are always denied, including instance admins", () => {
    const suspendedAdmin = human("owner", {
      isAdmin: true,
      suspended: true,
    });
    for (const action of [
      "project.read",
      "record.create",
      "review.decide",
      "admin.invitations.manage",
    ] satisfies readonly AccessAction[]) {
      expectDenied(
        authorizeAction(suspendedAdmin, {
          action,
          projectVisibility: "public",
          recordVisibility: "public",
          ...independentAuthor,
        }),
        "account_suspended",
      );
    }
    expectDenied(
      authorizeAction(human("member", { suspended: true }), ctx("task.claim")),
      "account_suspended",
    );
  });

  it("suspended agents and agents of suspended owners are always denied", () => {
    const granted: Partial<AgentPrincipal> = {
      grantedActions: ["record.create", "project.read"],
    };
    expectDenied(
      authorizeAction(
        agent("member", { ...granted, suspended: true }),
        ctx("record.create"),
      ),
      "account_suspended",
    );
    expectDenied(
      authorizeAction(
        agent("member", { ...granted, ownerSuspended: true }),
        ctx("project.read", { projectVisibility: "public" }),
      ),
      "account_suspended",
    );
  });
});

describe("delegated agents", () => {
  it("allows the intersection of grant and owner role", () => {
    const memberAgent = agent("member", {
      grantedActions: ["record.create", "record.revise", "task.claim"],
    });
    for (const action of [
      "record.create",
      "record.revise",
      "task.claim",
    ] as const) {
      expectAllowed(authorizeAction(memberAgent, ctx(action)));
    }
    const guestAgent = agent("guest", {
      grantedActions: ["project.read", "record.read"],
    });
    expectAllowed(
      authorizeAction(
        guestAgent,
        ctx("record.read", {
          projectVisibility: "private",
          recordVisibility: "private",
        }),
      ),
    );
  });

  it("denies when the owner role does not allow a granted action", () => {
    expectDenied(
      authorizeAction(
        agent("guest", { grantedActions: ["record.create"] }),
        ctx("record.create"),
      ),
      "insufficient_role",
    );
  });

  it("denies when the grant does not list an owner-allowed action", () => {
    expectDenied(
      authorizeAction(
        agent("member", { grantedActions: [] }),
        ctx("record.create"),
      ),
      "grant_not_permitted",
    );
    expectDenied(
      authorizeAction(
        agent("member", { grantedActions: ["record.create"] }),
        ctx("record.revise"),
      ),
      "grant_not_permitted",
    );
  });

  it("denies inactive grants and self-owned agents", () => {
    expectDenied(
      authorizeAction(
        agent("member", {
          grantedActions: ["record.create"],
          grantActive: false,
        }),
        ctx("record.create"),
      ),
      "grant_inactive",
    );
    expectDenied(
      authorizeAction(
        agent("member", {
          grantedActions: ["record.create"],
          ownerId: "agent-1",
        }),
        ctx("record.create"),
      ),
      "grant_not_permitted",
    );
  });

  it("denies forbidden actions even when granted and the owner role allows", () => {
    const powerfulAgent = agent("owner", {
      grantedActions: [...ACCESS_ACTIONS],
      grantActive: true,
    });
    for (const action of AGENT_FORBIDDEN_ACTIONS) {
      expectDenied(
        authorizeAction(powerfulAgent, { action, ...independentAuthor }),
        "agent_forbidden",
      );
    }
  });

  it("public reads still require grant and owner role (no public shortcut)", () => {
    // Granted + active, but owner has no project role: intersection fails.
    expectDenied(
      authorizeAction(
        agent(null, { grantedActions: ["project.read"], grantActive: true }),
        ctx("project.read", { projectVisibility: "public" }),
      ),
      "insufficient_role",
    );
    // Owner role allows, but the grant does not list the read.
    expectDenied(
      authorizeAction(
        agent("guest", { grantedActions: [], grantActive: true }),
        ctx("project.read", { projectVisibility: "public" }),
      ),
      "grant_not_permitted",
    );
  });
});

describe("cross-project revision.link", () => {
  const member = human("member");

  it("allows linking to a public target without target membership", () => {
    expectAllowed(authorizeAction(member, ctx("revision.link", publicTarget)));
  });

  it("allows a human linking to a private target they can read", () => {
    expectAllowed(
      authorizeAction(
        member,
        ctx("revision.link", {
          targetProjectVisibility: "private",
          targetRecordVisibility: "private",
          targetProjectRole: "guest",
        }),
      ),
    );
  });

  it("denies linking to a private target without readability", () => {
    expectDenied(
      authorizeAction(
        member,
        ctx("revision.link", {
          targetProjectVisibility: "private",
          targetRecordVisibility: "private",
          targetProjectRole: null,
        }),
      ),
      "target_not_readable",
    );
  });

  it("denies linking with missing target context (default deny)", () => {
    expectDenied(
      authorizeAction(member, ctx("revision.link")),
      "missing_context",
    );
    expectDenied(
      authorizeAction(
        member,
        ctx("revision.link", { targetProjectVisibility: "public" }),
      ),
      "missing_context",
    );
  });

  it("requires source write permission before target checks", () => {
    expectDenied(
      authorizeAction(human("guest"), ctx("revision.link", publicTarget)),
      "insufficient_role",
    );
    expectDenied(
      authorizeAction(human("admin"), ctx("revision.link", publicTarget)),
      "insufficient_role",
    );
  });

  it("allows an agent linking to a public target with source permission", () => {
    const linkingAgent = agent("member", {
      grantedActions: ["revision.link", "record.read"],
    });
    expectAllowed(
      authorizeAction(linkingAgent, ctx("revision.link", publicTarget)),
    );
  });

  it("allows an agent linking to a private target with target grant + role", () => {
    const linkingAgent = agent("member", {
      grantedActions: ["revision.link", "record.read"],
    });
    expectAllowed(
      authorizeAction(
        linkingAgent,
        ctx("revision.link", {
          targetProjectVisibility: "private",
          targetRecordVisibility: "private",
          targetProjectRole: "member",
          targetGrantActive: true,
          targetGrantedActions: ["record.read"],
        }),
      ),
    );
  });

  it("denies an agent linking to a private target without full target grant", () => {
    const linkingAgent = agent("member", {
      grantedActions: ["revision.link", "record.read"],
    });
    const privateTarget = {
      targetProjectVisibility: "private",
      targetRecordVisibility: "private",
      targetProjectRole: "member",
    } as const;
    expectDenied(
      authorizeAction(
        linkingAgent,
        ctx("revision.link", {
          ...privateTarget,
          targetGrantActive: false,
          targetGrantedActions: ["record.read"],
        }),
      ),
      "target_not_readable",
    );
    expectDenied(
      authorizeAction(
        linkingAgent,
        ctx("revision.link", {
          ...privateTarget,
          targetGrantActive: true,
          targetGrantedActions: ["record.create"],
        }),
      ),
      "target_not_readable",
    );
    expectDenied(
      authorizeAction(
        linkingAgent,
        ctx("revision.link", {
          ...privateTarget,
          targetProjectRole: null,
          targetGrantActive: true,
          targetGrantedActions: ["record.read"],
        }),
      ),
      "target_not_readable",
    );
  });
});
