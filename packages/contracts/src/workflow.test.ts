import { describe, expect, it } from "vitest";
import {
  type Conclusion,
  checkpointReservation,
  claimTask,
  completeTask,
  type Decision,
  type Dissent,
  expireReservation,
  type Principal,
  principalSchema,
  type Reservation,
  type Review,
  releaseReservation,
  renewReservation,
  submitReservation,
  taskStateOf,
  transitionConclusion,
  transitionReview,
} from "./workflow.js";

const id = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUTHOR = id(1);
const AUTHOR_OWNER = id(2);
const AGENT1 = id(3);
const REVIEWER = id(4);
const OTHER = id(5);
const ADMIN = id(6);
const DISSENTER = id(7);
const TASK = id(10);
const RES1 = id(11);
const RES2 = id(12);
const BASE = id(20);
const CHECKPOINT = id(21);
const SUBMITTED = id(22);
const REVIEW_ID = id(30);
const CONCLUSION_ID = id(40);
const DISSENT_ID = id(50);
const REPLACEMENT = id(41);
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T01:00:00.000Z";
const T2 = "2026-01-01T02:00:00.000Z";
const T3 = "2026-01-01T03:00:00.000Z";

const human = (
  actorId: string,
  role: Principal["role"] = "member",
): Principal => ({
  actorId,
  kind: "human",
  effectiveOwnerId: actorId,
  role,
});
const agentOf = (
  ownerId: string,
  agentId: string,
  role: Principal["role"] = "member",
): Principal => ({
  actorId: agentId,
  kind: "agent",
  effectiveOwnerId: ownerId,
  role,
});
const author = human(AUTHOR);
const authorAgent = agentOf(AUTHOR, AGENT1);
const reviewer = human(REVIEWER, "reviewer");
const admin = human(ADMIN, "admin");

const unwrap = <T>(d: Decision<T>): T => {
  if (!d.ok) throw new Error(`${d.code}: ${d.message}`);
  return d.value;
};
const code = <T>(d: Decision<T>): string => (d.ok ? "ok" : d.code);

const claimInput = (over: Partial<Parameters<typeof claimTask>[0]> = {}) => ({
  principal: authorAgent,
  taskId: TASK,
  reservationId: RES1,
  baseRevisionId: BASE,
  generation: 1,
  expiresAt: T1,
  now: T0,
  existing: null,
  ...over,
});

const makeReview = (over: Partial<Review> = {}): Review => ({
  reviewId: REVIEW_ID,
  subjectRevisionId: SUBMITTED,
  authorId: AUTHOR,
  authorEffectiveOwnerId: AUTHOR,
  assignedReviewerId: REVIEWER,
  reviewerId: null,
  state: "in-progress",
  dissents: [],
  ...over,
});
const makeConclusion = (over: Partial<Conclusion> = {}): Conclusion => ({
  conclusionId: CONCLUSION_ID,
  subjectRevisionId: SUBMITTED,
  authorId: AUTHOR,
  authorEffectiveOwnerId: AUTHOR,
  state: "under-review",
  acceptedReviewId: null,
  replacementConclusionId: null,
  dissents: [],
  ...over,
});
const approve = (review: Review): Review =>
  unwrap(
    transitionReview({
      review,
      action: "accept",
      principal: reviewer,
      subjectRevisionId: review.subjectRevisionId,
    }),
  );

describe("principal schema", () => {
  it("rejects a second spelling of the same actor ID", () => {
    const actor = "a0000000-0000-4000-8000-000000000001";
    expect(principalSchema.safeParse(human(actor)).success).toBe(true);
    expect(principalSchema.safeParse(human(actor.toUpperCase())).success).toBe(
      false,
    );
  });

  it("rejects a human whose effective owner is someone else, and non-UUID ids", () => {
    expect(
      principalSchema.safeParse({ ...human(AUTHOR), effectiveOwnerId: OTHER })
        .success,
    ).toBe(false);
    expect(
      principalSchema.safeParse({ ...human(AUTHOR), actorId: "nope" }).success,
    ).toBe(false);
    expect(principalSchema.safeParse(agentOf(AUTHOR, AGENT1)).success).toBe(
      true,
    );
  });
});

describe("task handoff (02.10)", () => {
  it("claim, checkpoint, expire, resume under a new actor, submit against the checkpoint", () => {
    const r1 = unwrap(claimTask(claimInput()));
    expect(taskStateOf(r1)).toBe("claimed");

    const cp = unwrap(
      checkpointReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        checkpointRevisionId: CHECKPOINT,
        now: T0,
      }),
    );
    expect(taskStateOf(cp)).toBe("checkpointed");

    const expired = unwrap(expireReservation({ reservation: cp, now: T2 }));
    expect(expired.state).toBe("expired");
    expect(taskStateOf(expired)).toBe("checkpointed");

    // New actor (a human) resumes: generation 2, fresh reservation, checkpoint carried over.
    const r2 = unwrap(
      claimTask({
        principal: human(OTHER),
        taskId: TASK,
        reservationId: RES2,
        baseRevisionId: BASE,
        generation: 2,
        expiresAt: T3,
        now: T2,
        existing: expired,
      }),
    );
    expect(r2.checkpointRevisionId).toBe(CHECKPOINT);
    expect(r2.claimantId).toBe(OTHER);

    const submitted = unwrap(
      submitReservation({
        principal: human(OTHER),
        reservation: r2,
        expectedReservationId: RES2,
        expectedGeneration: 2,
        basedOnRevisionId: CHECKPOINT,
        submittedRevisionId: SUBMITTED,
        now: T2,
      }),
    );
    expect(submitted.state).toBe("consumed");
    expect(taskStateOf(submitted)).toBe("submitted");
    expect(
      unwrap(completeTask({ principal: human(OTHER), reservation: submitted })),
    ).toBe("completed");
  });

  it("rejects stale, replayed and expired attempts", () => {
    const r1 = unwrap(claimTask(claimInput()));
    const attempt = (
      over: Partial<Parameters<typeof checkpointReservation>[0]>,
    ) =>
      checkpointReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        checkpointRevisionId: CHECKPOINT,
        now: T0,
        ...over,
      });
    // Wrong generation / reservation / actor / after expiry.
    expect(code(attempt({ expectedGeneration: 2 }))).toBe("stale-generation");
    expect(code(attempt({ expectedReservationId: RES2 }))).toBe(
      "reservation-mismatch",
    );
    expect(code(attempt({ principal: human(OTHER) }))).toBe("not-claimant");
    expect(code(attempt({ now: T2 }))).toBe("reservation-expired");
    expect(code(attempt({ now: "not-a-date" }))).toBe("invalid-time");

    // Resume must advance the generation exactly and use a fresh reservation id.
    const expired = unwrap(expireReservation({ reservation: r1, now: T2 }));
    const resume = (over: Partial<Parameters<typeof claimTask>[0]>) =>
      claimTask(
        claimInput({
          principal: human(OTHER),
          existing: expired,
          generation: 2,
          reservationId: RES2,
          now: T2,
          expiresAt: T3,
          ...over,
        }),
      );
    expect(code(resume({ generation: 1 }))).toBe("stale-generation");
    expect(code(resume({ reservationId: RES1 }))).toBe("replayed");

    // A consumed reservation cannot be submitted or checkpointed again.
    const submitted = unwrap(
      submitReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        basedOnRevisionId: BASE,
        submittedRevisionId: SUBMITTED,
        now: T0,
      }),
    );
    expect(
      code(
        submitReservation({
          principal: authorAgent,
          reservation: submitted,
          expectedReservationId: RES1,
          expectedGeneration: 1,
          basedOnRevisionId: BASE,
          submittedRevisionId: SUBMITTED,
          now: T0,
        }),
      ),
    ).toBe("replayed");

    // Live claim blocks a second claimant; an unexpired claim cannot expire.
    expect(
      code(
        claimTask(
          claimInput({
            principal: human(OTHER),
            reservationId: RES2,
            generation: 1,
            existing: r1,
          }),
        ),
      ),
    ).toBe("already-claimed");
    expect(code(expireReservation({ reservation: r1, now: T0 }))).toBe(
      "not-yet-expired",
    );
  });

  it("rejects guest/admin claims, wrong submit base, and completes only for claimant side", () => {
    expect(
      code(claimTask(claimInput({ principal: human(OTHER, "guest") }))),
    ).toBe("forbidden-role");
    expect(code(claimTask(claimInput({ principal: admin })))).toBe(
      "forbidden-role",
    );
    expect(code(claimTask(claimInput({ expiresAt: T0 })))).toBe(
      "invalid-expiry",
    );

    const r1 = unwrap(claimTask(claimInput()));
    expect(
      code(
        submitReservation({
          principal: authorAgent,
          reservation: r1,
          expectedReservationId: RES1,
          expectedGeneration: 1,
          basedOnRevisionId: CHECKPOINT,
          submittedRevisionId: SUBMITTED,
          now: T0,
        }),
      ),
    ).toBe("based-on-mismatch");

    const renewed = unwrap(
      renewReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        newExpiresAt: T2,
        now: T0,
      }),
    );
    expect(renewed.expiresAt).toBe(T2);
    expect(
      unwrap(
        releaseReservation({
          principal: authorAgent,
          reservation: renewed,
          expectedReservationId: RES1,
          expectedGeneration: 1,
          now: T0,
        }),
      ).state,
    ).toBe("released");

    const submitted = unwrap(
      submitReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        basedOnRevisionId: BASE,
        submittedRevisionId: SUBMITTED,
        now: T0,
      }),
    );
    expect(
      code(completeTask({ principal: human(OTHER), reservation: submitted })),
    ).toBe("not-claimant");
    expect(
      code(completeTask({ principal: authorAgent, reservation: r1 })),
    ).toBe("invalid-state");
    expect(completeTask({ principal: author, reservation: submitted })).toEqual(
      { ok: true, value: "completed" },
    );
  });
});

describe("reviews", () => {
  it("forbids member, guest, admin, agent and assigned-reviewer switches from deciding", () => {
    const review = makeReview();
    const decide = (principal: Principal) =>
      transitionReview({
        review,
        action: "accept",
        principal,
        subjectRevisionId: SUBMITTED,
      });
    expect(code(decide(human(OTHER, "member")))).toBe("forbidden-role");
    expect(code(decide(human(OTHER, "guest")))).toBe("forbidden-role");
    expect(code(decide(admin))).toBe("forbidden-role");
    expect(code(decide(agentOf(OTHER, id(8), "reviewer")))).toBe(
      "agent-principal",
    );
    expect(code(decide(human(id(9), "reviewer")))).toBe(
      "assigned-reviewer-mismatch",
    );
    expect(approve(review).state).toBe("approved");
  });

  it("rejects self-review and approval by another agent of the same effective owner", () => {
    const review = makeReview({ assignedReviewerId: null });
    const decide = (principal: Principal) =>
      transitionReview({
        review,
        action: "accept",
        principal,
        subjectRevisionId: SUBMITTED,
      });
    expect(code(decide(human(AUTHOR, "reviewer")))).toBe("self-review");
    expect(code(decide(agentOf(AUTHOR, AGENT1, "reviewer")))).toBe(
      "agent-principal",
    );
    // Work authored through an agent owned by REVIEWER: that owner is not
    // independent even though a different actor id did the work.
    const agentAuthored = makeReview({
      assignedReviewerId: null,
      authorEffectiveOwnerId: REVIEWER,
    });
    expect(
      code(
        transitionReview({
          review: agentAuthored,
          action: "accept",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
        }),
      ),
    ).toBe("same-effective-owner");
    expect(decide(human(REVIEWER, "owner")).ok).toBe(true);
    void AUTHOR_OWNER;
    void authorAgent;
  });

  it("rejects decisions against a changed revision", () => {
    const review = makeReview();
    expect(
      code(
        transitionReview({
          review,
          action: "accept",
          principal: reviewer,
          subjectRevisionId: BASE,
        }),
      ),
    ).toBe("revision-mismatch");
    expect(
      code(
        transitionReview({
          review,
          action: "request-changes",
          principal: reviewer,
          subjectRevisionId: BASE,
        }),
      ),
    ).toBe("revision-mismatch");
  });

  it("preserves dissent, blocks acceptance while open, and lets an independent reviewer resolve it", () => {
    const dissenter = human(DISSENTER, "member");
    const withDissent = unwrap(
      transitionReview({
        review: makeReview(),
        action: "dissent",
        principal: dissenter,
        subjectRevisionId: SUBMITTED,
        dissentId: DISSENT_ID,
      }),
    );
    expect(withDissent.dissents).toHaveLength(1);
    expect(withDissent.state).toBe("in-progress");
    expect(
      code(
        transitionReview({
          review: withDissent,
          action: "accept",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
        }),
      ),
    ).toBe("dissent-open");
    expect(
      code(
        transitionReview({
          review: withDissent,
          action: "resolve-dissent",
          principal: dissenter,
          subjectRevisionId: SUBMITTED,
          dissentToResolveId: DISSENT_ID,
        }),
      ),
    ).not.toBe("ok");

    const resolved = unwrap(
      transitionReview({
        review: withDissent,
        action: "resolve-dissent",
        principal: reviewer,
        subjectRevisionId: SUBMITTED,
        dissentToResolveId: DISSENT_ID,
      }),
    );
    expect(resolved.dissents[0]?.status).toBe("resolved");
    const approved = approve(resolved);
    expect(approved.dissents).toHaveLength(1); // preserved through acceptance
  });

  it("handles begin, appeal, withdraw and reopen without losing dissents", () => {
    const requested = makeReview({ state: "requested" });
    expect(
      unwrap(
        transitionReview({
          review: requested,
          action: "begin",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
        }),
      ).state,
    ).toBe("in-progress");
    expect(
      code(
        transitionReview({
          review: requested,
          action: "appeal",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
        }),
      ),
    ).toBe("not-author");

    const rejected = unwrap(
      transitionReview({
        review: makeReview(),
        action: "reject",
        principal: reviewer,
        subjectRevisionId: SUBMITTED,
      }),
    );
    const appealed = unwrap(
      transitionReview({
        review: rejected,
        action: "appeal",
        principal: authorAgent,
        subjectRevisionId: SUBMITTED,
      }),
    );
    expect(appealed.state).toBe("requested");
    expect(
      unwrap(
        transitionReview({
          review: makeReview(),
          action: "withdraw",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
        }),
      ).state,
    ).toBe("withdrawn");
    const reopened = unwrap(
      transitionReview({
        review: approve(makeReview()),
        action: "reopen",
        principal: reviewer,
        subjectRevisionId: SUBMITTED,
      }),
    );
    expect(reopened.state).toBe("in-progress");
  });
});

describe("conclusions", () => {
  it("never auto-accepts on task completion: acceptance needs the approved exact-revision review", () => {
    const conclusion = makeConclusion();
    // Task side completed first — conclusion is untouched.
    const r1: Reservation = unwrap(claimTask(claimInput()));
    const submitted = unwrap(
      submitReservation({
        principal: authorAgent,
        reservation: r1,
        expectedReservationId: RES1,
        expectedGeneration: 1,
        basedOnRevisionId: BASE,
        submittedRevisionId: SUBMITTED,
        now: T0,
      }),
    );
    expect(
      unwrap(completeTask({ principal: author, reservation: submitted })),
    ).toBe("completed");
    expect(conclusion.state).toBe("under-review");

    const accept = (
      over: Partial<Parameters<typeof transitionConclusion>[0]>,
    ) =>
      transitionConclusion({
        conclusion,
        action: "accept",
        principal: reviewer,
        ...over,
      });
    expect(code(accept({}))).toBe("missing-approved-review");
    expect(code(accept({ review: makeReview() }))).toBe(
      "missing-approved-review",
    );

    const accepted = unwrap(accept({ review: approve(makeReview()) }));
    expect(accepted.state).toBe("accepted");
    expect(accepted.acceptedReviewId).toBe(REVIEW_ID);
  });

  it("rejects admin/agent/wrong-reviewer acceptance and a review of a changed revision", () => {
    const conclusion = makeConclusion();
    const approved = approve(makeReview());
    const accept = (principal: Principal, review: Review = approved) =>
      transitionConclusion({ conclusion, action: "accept", principal, review });
    expect(code(accept(admin))).toBe("forbidden-role");
    expect(code(accept(agentOf(OTHER, id(8), "reviewer")))).toBe(
      "agent-principal",
    );
    expect(code(accept(human(OTHER, "reviewer")))).toBe(
      "assigned-reviewer-mismatch",
    );
    // Agent of the author approving a review of a different revision.
    const staleApproved = approve(makeReview({ subjectRevisionId: BASE }));
    expect(code(accept(reviewer, staleApproved))).toBe("revision-mismatch");
  });

  it("carries dissent into the accepted conclusion and blocks acceptance while open", () => {
    const reviewWithDissent = approve(
      makeReview({
        dissents: [
          {
            dissentId: DISSENT_ID,
            actorId: DISSENTER,
            effectiveOwnerId: DISSENTER,
            kind: "human",
            subjectRevisionId: SUBMITTED,
            status: "resolved",
          },
        ],
      }),
    );
    const accepted = unwrap(
      transitionConclusion({
        conclusion: makeConclusion(),
        action: "accept",
        principal: reviewer,
        review: reviewWithDissent,
      }),
    );
    expect(accepted.dissents.map((d) => d.dissentId)).toEqual([DISSENT_ID]);

    const openReview = makeReview({
      state: "approved",
      reviewerId: REVIEWER,
      dissents: [
        {
          dissentId: DISSENT_ID,
          actorId: DISSENTER,
          effectiveOwnerId: DISSENTER,
          kind: "human",
          subjectRevisionId: SUBMITTED,
          status: "open",
        },
      ],
    });
    expect(
      code(
        transitionConclusion({
          conclusion: makeConclusion(),
          action: "accept",
          principal: reviewer,
          review: openReview,
        }),
      ),
    ).toBe("dissent-open");
  });

  it("separates author actions (submit, withdraw, supersede) from reviewer actions", () => {
    const draft = makeConclusion({ state: "draft" });
    expect(
      code(
        transitionConclusion({
          conclusion: draft,
          action: "submit-for-review",
          principal: reviewer,
        }),
      ),
    ).toBe("not-author");
    expect(
      unwrap(
        transitionConclusion({
          conclusion: draft,
          action: "submit-for-review",
          principal: authorAgent,
        }),
      ).state,
    ).toBe("under-review");
    expect(
      unwrap(
        transitionConclusion({
          conclusion: draft,
          action: "withdraw",
          principal: author,
        }),
      ).state,
    ).toBe("withdrawn");
    expect(
      code(
        transitionConclusion({
          conclusion: makeConclusion(),
          action: "reject",
          principal: human(AUTHOR, "reviewer"),
        }),
      ),
    ).toBe("self-review");

    const accepted = makeConclusion({ state: "accepted" });
    expect(
      code(
        transitionConclusion({
          conclusion: accepted,
          action: "supersede",
          principal: author,
          replacementConclusionId: CONCLUSION_ID,
        }),
      ),
    ).toBe("invalid-state");
    expect(
      unwrap(
        transitionConclusion({
          conclusion: accepted,
          action: "supersede",
          principal: author,
          replacementConclusionId: REPLACEMENT,
        }),
      ).replacementConclusionId,
    ).toBe(REPLACEMENT);
  });
});

describe("regression counterexamples", () => {
  const OTHER_REV = id(23);
  const OTHER_TASK = id(24);
  const r1 = () => unwrap(claimTask(claimInput()));
  const checkpointed = () =>
    unwrap(
      checkpointReservation({
        principal: authorAgent,
        reservation: r1(),
        expectedReservationId: RES1,
        expectedGeneration: 1,
        checkpointRevisionId: CHECKPOINT,
        now: T0,
      }),
    );
  const consumed = () =>
    unwrap(
      submitReservation({
        principal: authorAgent,
        reservation: r1(),
        expectedReservationId: RES1,
        expectedGeneration: 1,
        basedOnRevisionId: BASE,
        submittedRevisionId: SUBMITTED,
        now: T0,
      }),
    );
  const resume = (existing: Reservation, over = {}) =>
    claimTask({
      principal: human(OTHER),
      taskId: TASK,
      reservationId: RES2,
      baseRevisionId: BASE,
      generation: 2,
      expiresAt: T3,
      now: T2,
      existing,
      ...over,
    });

  it.each([
    ["consumed", () => consumed(), {}, "invalid-state"],
    [
      "superseded",
      () => ({ ...checkpointed(), state: "superseded" as const }),
      {},
      "invalid-state",
    ],
    [
      "another task",
      () => checkpointed(),
      { taskId: OTHER_TASK },
      "reservation-mismatch",
    ],
    [
      "checkpoint on different base",
      () => checkpointed(),
      { baseRevisionId: OTHER_REV },
      "based-on-mismatch",
    ],
  ])("claimTask refuses to resume %s work", (_label, make, over, expected) => {
    const base = make();
    const existing =
      base.state === "consumed" || base.state === "superseded"
        ? base
        : unwrap(expireReservation({ reservation: base, now: T2 }));
    expect(code(resume(existing, over))).toBe(expected);
  });

  it("allows release and expiry resumption with the saved checkpoint", () => {
    const released = unwrap(
      releaseReservation({
        principal: authorAgent,
        reservation: checkpointed(),
        expectedReservationId: RES1,
        expectedGeneration: 1,
        now: T0,
      }),
    );
    expect(resume(released).ok).toBe(true);
    const expired = unwrap(
      expireReservation({ reservation: checkpointed(), now: T2 }),
    );
    expect(code(resume(expired))).toBe("ok");
  });

  it.each([
    ["second agent of same owner", agentOf(AUTHOR, id(9)), "not-claimant"],
    ["same actor, human kind", human(AGENT1), "not-claimant"],
    ["same actor, wrong owner", agentOf(OTHER, AGENT1), "not-claimant"],
    [
      "exact claimant, guest role",
      { ...authorAgent, role: "guest" as const },
      "forbidden-role",
    ],
    [
      "exact claimant, admin role",
      { ...authorAgent, role: "admin" as const },
      "forbidden-role",
    ],
  ])("checkpoint by %s is rejected", (_label, principal, expected) => {
    expect(
      code(
        checkpointReservation({
          principal,
          reservation: r1(),
          expectedReservationId: RES1,
          expectedGeneration: 1,
          checkpointRevisionId: CHECKPOINT,
          now: T0,
        }),
      ),
    ).toBe(expected);
    expect(code(completeTask({ principal, reservation: consumed() }))).not.toBe(
      "ok",
    );
  });

  it.each([
    ["2026-01-01", { now: "2026-01-01" }, "invalid-time"],
    ["date-only expiry", { expiresAt: "2026-02-01" }, "invalid-expiry"],
    [
      "malformed human owner",
      { principal: { ...human(OTHER), effectiveOwnerId: AUTHOR } },
      "forbidden-role",
    ],
  ])("claimTask rejects %s", (_label, over, expected) => {
    expect(code(claimTask(claimInput(over)))).toBe(expected);
  });

  it("enforces ISO time on renew, expire and checkpoint", () => {
    const base = r1();
    const attempt = (over = {}) => ({
      principal: authorAgent,
      reservation: base,
      expectedReservationId: RES1,
      expectedGeneration: 1,
      now: T0,
      ...over,
    });
    expect(
      code(
        checkpointReservation({
          ...attempt(),
          checkpointRevisionId: CHECKPOINT,
          now: "Thu Jan 01 2026",
        }),
      ),
    ).toBe("invalid-time");
    expect(
      code(renewReservation({ ...attempt(), newExpiresAt: "2026-02-01" })),
    ).toBe("invalid-expiry");
    expect(
      code(expireReservation({ reservation: base, now: "2026-01-01" })),
    ).toBe("invalid-time");
  });

  const open = (status: "open" | "resolved") => ({
    dissentId: DISSENT_ID,
    actorId: DISSENTER,
    effectiveOwnerId: DISSENTER,
    kind: "human" as const,
    subjectRevisionId: SUBMITTED,
    status,
  });

  it.each([
    [
      "review author differs",
      { authorId: OTHER, authorEffectiveOwnerId: OTHER },
      "invalid-state",
    ],
    [
      "review owner differs",
      { authorEffectiveOwnerId: OTHER },
      "invalid-state",
    ],
  ])(
    "conclusion accept rejects forged review: %s",
    (_label, over, expected) => {
      const review = approve(makeReview(over));
      expect(
        code(
          transitionConclusion({
            conclusion: makeConclusion(),
            action: "accept",
            principal: reviewer,
            review,
          }),
        ),
      ).toBe(expected);
    },
  );

  it("conclusion accept enforces independence from the conclusion author", () => {
    const forged: Review = {
      ...makeReview({
        authorId: OTHER,
        authorEffectiveOwnerId: OTHER,
        assignedReviewerId: AUTHOR,
      }),
      state: "approved",
      reviewerId: AUTHOR,
    };
    expect(
      code(
        transitionConclusion({
          conclusion: makeConclusion(),
          action: "accept",
          principal: human(AUTHOR, "reviewer"),
          review: forged,
        }),
      ),
    ).toBe("self-review");
  });

  it.each([
    ["open review + resolved conclusion, same id", "resolved", "open"],
    ["open conclusion + resolved review, same id", "open", "resolved"],
  ])("duplicate dissent id still blocks: %s", (_l, cStatus, rStatus) => {
    const review: Review = {
      ...makeReview(),
      state: "approved",
      reviewerId: REVIEWER,
      dissents: [open(rStatus as "open" | "resolved")],
    };
    expect(
      code(
        transitionConclusion({
          conclusion: makeConclusion({
            dissents: [open(cStatus as "open" | "resolved")],
          }),
          action: "accept",
          principal: reviewer,
          review,
        }),
      ),
    ).toBe("dissent-open");
  });

  it.each([
    [
      "admin author appeals",
      () =>
        transitionReview({
          review: { ...makeReview(), state: "rejected" },
          action: "appeal",
          principal: human(AUTHOR, "admin"),
          subjectRevisionId: SUBMITTED,
        }),
    ],
    [
      "admin author submits conclusion",
      () =>
        transitionConclusion({
          conclusion: makeConclusion({ state: "draft" }),
          action: "submit-for-review",
          principal: human(AUTHOR, "admin"),
        }),
    ],
    [
      "guest author withdraws conclusion",
      () =>
        transitionConclusion({
          conclusion: makeConclusion({ state: "draft" }),
          action: "withdraw",
          principal: human(AUTHOR, "guest"),
        }),
    ],
    [
      "guest author supersedes",
      () =>
        transitionConclusion({
          conclusion: makeConclusion({ state: "accepted" }),
          action: "supersede",
          principal: human(AUTHOR, "guest"),
          replacementConclusionId: REPLACEMENT,
        }),
    ],
    [
      "guest assigned reviewer withdraws review",
      () =>
        transitionReview({
          review: makeReview({ assignedReviewerId: ADMIN }),
          action: "withdraw",
          principal: human(ADMIN, "guest"),
          subjectRevisionId: SUBMITTED,
        }),
    ],
    [
      "agent assigned reviewer withdraws review",
      () =>
        transitionReview({
          review: makeReview(),
          action: "withdraw",
          principal: agentOf(OTHER, REVIEWER, "reviewer"),
          subjectRevisionId: SUBMITTED,
        }),
    ],
    [
      "agent records dissent",
      () =>
        transitionReview({
          review: makeReview(),
          action: "dissent",
          principal: agentOf(OTHER, id(8)),
          subjectRevisionId: SUBMITTED,
          dissentId: DISSENT_ID,
        }),
    ],
  ])("%s is forbidden", (_label, run) => {
    expect(code(run() as Decision<unknown>)).toBe("forbidden-role");
  });

  it("dissenter's owner cannot resolve their own dissent", () => {
    const dissentByAgent: Dissent = {
      dissentId: DISSENT_ID,
      actorId: AGENT1,
      effectiveOwnerId: REVIEWER,
      kind: "agent",
      subjectRevisionId: SUBMITTED,
      status: "open",
    };
    expect(
      code(
        transitionReview({
          review: makeReview({ dissents: [dissentByAgent] }),
          action: "resolve-dissent",
          principal: reviewer,
          subjectRevisionId: SUBMITTED,
          dissentToResolveId: DISSENT_ID,
        }),
      ),
    ).toBe("same-effective-owner");
  });
});
