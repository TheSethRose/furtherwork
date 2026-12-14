import { z } from "zod";
import { idSchema, timestampSchema } from "./records";

// Furtherwork 02.05 / 02.10 / 02.11 (with 07, 08, 12): separate, deterministic
// transition policies for tasks, reviews and conclusions. Pure contracts and
// validation only — no DB, no server, no wall clock. Every function takes an
// explicit `now` (ISO instant) so decisions are reproducible offline.

export const uuidSchema = idSchema;
export const isoInstantSchema = timestampSchema;
export const roleSchema = z.enum([
  "guest",
  "member",
  "reviewer",
  "owner",
  "admin",
]);
export type Role = z.infer<typeof roleSchema>;
export type Uuid = z.infer<typeof uuidSchema>;

export const principalSchema = z
  .strictObject({
    actorId: uuidSchema,
    kind: z.enum(["human", "agent"]),
    // The human accountable for this operation. For a human principal this is
    // themselves; for an agent it is the agent's owner (TODO 12.02).
    effectiveOwnerId: uuidSchema,
    role: roleSchema,
  })
  .superRefine((p, ctx) => {
    if (p.kind === "human" && p.effectiveOwnerId !== p.actorId) {
      ctx.addIssue({
        code: "custom",
        path: ["effectiveOwnerId"],
        message: "a human principal's effective owner must be themselves",
      });
    }
    if (p.kind === "agent" && p.effectiveOwnerId === p.actorId) {
      ctx.addIssue({
        code: "custom",
        path: ["effectiveOwnerId"],
        message:
          "an agent principal's effective owner must be a different (human) identity",
      });
    }
  });
export type Principal = z.infer<typeof principalSchema>;

export type DecisionCode =
  | "invalid-time"
  | "invalid-expiry"
  | "forbidden-role"
  | "agent-principal"
  | "self-review"
  | "same-effective-owner"
  | "assigned-reviewer-mismatch"
  | "not-author"
  | "not-claimant"
  | "already-claimed"
  | "reservation-expired"
  | "reservation-mismatch"
  | "stale-generation"
  | "replayed"
  | "not-yet-expired"
  | "revision-mismatch"
  | "based-on-mismatch"
  | "dissent-open"
  | "missing-approved-review"
  | "invalid-state";

export type Decision<T> =
  | { ok: true; value: T }
  | { ok: false; code: DecisionCode; message: string };

const ok = <T>(value: T): Decision<T> => ({ ok: true, value });
const fail = (code: DecisionCode, message: string): Decision<never> => ({
  ok: false,
  code,
  message,
});

// Roles are explicit per transition. There is no role hierarchy and no
// implicit admin right: "admin" alone confers no claim, review or decision
// power (05.08, 08.05). A principal who may act as a contributor holds one of
// these roles; a reviewer/owner decides reviews.
const contributorRoles: ReadonlySet<Role> = new Set([
  "member",
  "reviewer",
  "owner",
]);
const reviewerRoles: ReadonlySet<Role> = new Set(["reviewer", "owner"]);

// ---------------------------------------------------------------------------
// Shared identity helpers

const isAuthorSide = (
  p: Principal,
  authorId: Uuid,
  authorEffectiveOwnerId: Uuid,
): boolean =>
  p.actorId === authorId || p.effectiveOwnerId === authorEffectiveOwnerId;

const parseIso = (value: string): number | null =>
  isoInstantSchema.safeParse(value).success ? Date.parse(value) : null;

const requireCurrentTime = (now: string): Decision<number> => {
  const ms = parseIso(now);
  return ms === null
    ? fail("invalid-time", `now is not a valid ISO instant: ${now}`)
    : ok(ms);
};

const isValidPrincipal = (p: Principal): boolean =>
  principalSchema.safeParse(p).success;

const requireContributor = (p: Principal, action: string): Decision<true> =>
  isValidPrincipal(p) && contributorRoles.has(p.role)
    ? ok(true)
    : fail("forbidden-role", `role ${p.role} cannot ${action}`);

// Eligibility for a review/conclusion decision: an independent *human* with
// the reviewer or owner role. Agents never decide, whoever owns them, and a
// second agent of the author is the author for this purpose (08.05).
const requireIndependentHumanReviewer = (
  principal: Principal,
  target: {
    authorId: Uuid;
    authorEffectiveOwnerId: Uuid;
    assignedReviewerId?: Uuid | null;
  },
): Decision<true> => {
  if (!isValidPrincipal(principal)) {
    return fail("forbidden-role", "invalid principal");
  }
  if (principal.kind !== "human") {
    return fail(
      "agent-principal",
      "only a human can approve, accept or reject",
    );
  }
  if (!reviewerRoles.has(principal.role)) {
    return fail(
      "forbidden-role",
      `role ${principal.role} cannot decide reviews (reviewer or owner required; admin confers no review right)`,
    );
  }
  if (
    target.assignedReviewerId &&
    principal.actorId !== target.assignedReviewerId
  ) {
    return fail(
      "assigned-reviewer-mismatch",
      "only the assigned reviewer may decide this review",
    );
  }
  if (principal.actorId === target.authorId) {
    return fail("self-review", "the author cannot review their own work");
  }
  if (principal.effectiveOwnerId === target.authorEffectiveOwnerId) {
    return fail(
      "same-effective-owner",
      "a principal sharing the author's effective owner is not independent",
    );
  }
  return ok(true);
};

// ---------------------------------------------------------------------------
// Tasks and reservations (02.10, 07.04–07.05)

export const taskStateSchema = z.enum([
  "open",
  "claimed",
  "checkpointed",
  "submitted",
  "completed",
]);
export type TaskState = z.infer<typeof taskStateSchema>;

export const reservationSchema = z.strictObject({
  taskId: uuidSchema,
  reservationId: uuidSchema,
  claimantId: uuidSchema,
  claimantKind: z.enum(["human", "agent"]),
  effectiveOwnerId: uuidSchema,
  // Monotonic per task; claim N+1 replaces claim N after release/expiry.
  generation: z.int().positive(),
  state: z.enum(["active", "released", "expired", "superseded", "consumed"]),
  // Revision the task was claimed against, and the last saved checkpoint a
  // successor resumes from (02.10).
  baseRevisionId: uuidSchema,
  checkpointRevisionId: uuidSchema.nullable(),
  submittedRevisionId: uuidSchema.nullable(),
  claimedAt: isoInstantSchema,
  expiresAt: isoInstantSchema,
});
export type Reservation = z.infer<typeof reservationSchema>;

export const isReservationLiveAt = (r: Reservation, now: string): boolean => {
  const at = parseIso(now);
  const expiresAt = parseIso(r.expiresAt);
  return (
    r.state === "active" && at !== null && expiresAt !== null && at < expiresAt
  );
};

export const taskStateOf = (r: Reservation | null): TaskState => {
  if (!r) return "open";
  if (r.state === "consumed") return "submitted";
  if (r.state === "active" || r.checkpointRevisionId) {
    return r.state === "active"
      ? r.checkpointRevisionId
        ? "checkpointed"
        : "claimed"
      : "checkpointed";
  }
  return "open";
};

export interface ClaimTaskInput {
  principal: Principal;
  taskId: Uuid;
  reservationId: Uuid;
  baseRevisionId: Uuid;
  // 1 for a first claim; existing.generation + 1 when resuming.
  generation: number;
  expiresAt: string;
  now: string;
  existing: Reservation | null;
}

export const claimTask = (input: ClaimTaskInput): Decision<Reservation> => {
  const { principal, existing } = input;
  const now = requireCurrentTime(input.now);
  if (!now.ok) return now;
  const expiresAt = parseIso(input.expiresAt);
  if (expiresAt === null || expiresAt <= now.value) {
    return fail(
      "invalid-expiry",
      "expiresAt must be a valid instant after now",
    );
  }
  const eligible = requireContributor(principal, "claim tasks");
  if (!eligible.ok) return eligible;
  if (existing) {
    if (existing.taskId !== input.taskId) {
      return fail(
        "reservation-mismatch",
        "an existing reservation for another task cannot be resumed here",
      );
    }
    if (existing.state === "consumed" || existing.state === "superseded") {
      return fail(
        "invalid-state",
        `a ${existing.state} reservation cannot be resumed`,
      );
    }
    if (
      existing.checkpointRevisionId &&
      input.baseRevisionId !== existing.baseRevisionId
    ) {
      return fail(
        "based-on-mismatch",
        "a saved checkpoint cannot be resumed against a different base revision",
      );
    }
    if (isReservationLiveAt(existing, input.now)) {
      return fail(
        "already-claimed",
        `task is held by reservation ${existing.reservationId}`,
      );
    }
  }
  const expected = existing ? existing.generation + 1 : 1;
  if (input.generation !== expected || input.generation < 1) {
    return fail(
      "stale-generation",
      `expected generation ${expected}, got ${input.generation}`,
    );
  }
  if (existing && input.reservationId === existing.reservationId) {
    return fail("replayed", "a resume must use a fresh reservationId");
  }
  return ok({
    taskId: input.taskId,
    reservationId: input.reservationId,
    claimantId: principal.actorId,
    claimantKind: principal.kind,
    effectiveOwnerId: principal.effectiveOwnerId,
    generation: input.generation,
    state: "active",
    baseRevisionId: input.baseRevisionId,
    // A resuming claimant inherits the saved checkpoint (02.10 handoff).
    checkpointRevisionId: existing?.checkpointRevisionId ?? null,
    submittedRevisionId: null,
    claimedAt: input.now,
    expiresAt: input.expiresAt,
  });
};

interface ReservationAttempt {
  principal: Principal;
  reservation: Reservation;
  expectedReservationId: Uuid;
  expectedGeneration: number;
  now: string;
}

// Gate for checkpoint / renew / release / submit: the live claimant, holding
// this exact reservation at this exact generation, before expiry. Anything
// else is a stale or replayed attempt and is rejected (07.05).
const requireCurrentClaim = (a: ReservationAttempt): Decision<number> => {
  const now = requireCurrentTime(a.now);
  if (!now.ok) return now;
  const r = a.reservation;
  if (r.state === "consumed")
    return fail(
      "replayed",
      "this reservation was already consumed by a submission",
    );
  if (r.state !== "active")
    return fail("invalid-state", `reservation is ${r.state}`);
  if (a.expectedReservationId !== r.reservationId) {
    return fail(
      "reservation-mismatch",
      "attempt names a different reservation",
    );
  }
  if (a.expectedGeneration !== r.generation) {
    return fail(
      "stale-generation",
      `expected generation ${r.generation}, got ${a.expectedGeneration}`,
    );
  }
  // Exact claimant only: same actor, kind and effective owner. A second
  // agent of the same owner, or a principal matching on owner alone, is not
  // the claimant.
  if (
    !isValidPrincipal(a.principal) ||
    a.principal.actorId !== r.claimantId ||
    a.principal.kind !== r.claimantKind ||
    a.principal.effectiveOwnerId !== r.effectiveOwnerId
  ) {
    return fail(
      "not-claimant",
      "only the claimant may act on this reservation",
    );
  }
  if (!contributorRoles.has(a.principal.role)) {
    return fail(
      "forbidden-role",
      `role ${a.principal.role} cannot act on a reservation`,
    );
  }
  const expiresAt = parseIso(r.expiresAt);
  if (expiresAt === null) {
    return fail(
      "invalid-time",
      "reservation expiresAt is not a valid ISO instant",
    );
  }
  if (now.value >= expiresAt) {
    return fail(
      "reservation-expired",
      "the claim has expired; resume with a new claim instead",
    );
  }
  return now;
};

export const checkpointReservation = (
  a: ReservationAttempt & { checkpointRevisionId: Uuid },
): Decision<Reservation> => {
  const gate = requireCurrentClaim(a);
  if (!gate.ok) return gate;
  return ok({ ...a.reservation, checkpointRevisionId: a.checkpointRevisionId });
};

export const renewReservation = (
  a: ReservationAttempt & { newExpiresAt: string },
): Decision<Reservation> => {
  const gate = requireCurrentClaim(a);
  if (!gate.ok) return gate;
  const next = parseIso(a.newExpiresAt);
  const currentExpiry = parseIso(a.reservation.expiresAt);
  if (
    next === null ||
    currentExpiry === null ||
    next <= gate.value ||
    next <= currentExpiry
  ) {
    return fail(
      "invalid-expiry",
      "newExpiresAt must extend the current expiry and be after now",
    );
  }
  return ok({ ...a.reservation, expiresAt: a.newExpiresAt });
};

export const releaseReservation = (
  a: ReservationAttempt,
): Decision<Reservation> => {
  const gate = requireCurrentClaim(a);
  if (!gate.ok) return gate;
  return ok({ ...a.reservation, state: "released" });
};

export const expireReservation = (input: {
  reservation: Reservation;
  now: string;
}): Decision<Reservation> => {
  const now = requireCurrentTime(input.now);
  if (!now.ok) return now;
  const r = input.reservation;
  if (r.state !== "active")
    return fail("invalid-state", `reservation is ${r.state}`);
  const expiresAt = parseIso(r.expiresAt);
  if (expiresAt === null) {
    return fail(
      "invalid-time",
      "reservation expiresAt is not a valid ISO instant",
    );
  }
  if (now.value < expiresAt) {
    return fail("not-yet-expired", "the claim is still live until expiresAt");
  }
  return ok({ ...r, state: "expired" });
};

// Submitting consumes the reservation, so the same attempt cannot be replayed.
// The submission must build on the checkpoint it resumed from (or the base
// revision when there is none) — never on a silently changed version.
export const submitReservation = (
  a: ReservationAttempt & {
    basedOnRevisionId: Uuid;
    submittedRevisionId: Uuid;
  },
): Decision<Reservation> => {
  const gate = requireCurrentClaim(a);
  if (!gate.ok) return gate;
  const expectedBase =
    a.reservation.checkpointRevisionId ?? a.reservation.baseRevisionId;
  if (a.basedOnRevisionId !== expectedBase) {
    return fail(
      "based-on-mismatch",
      "submission must be based on the current checkpoint (or base revision)",
    );
  }
  return ok({
    ...a.reservation,
    state: "consumed",
    submittedRevisionId: a.submittedRevisionId,
  });
};

// Completing a submitted task is a task transition only. It never accepts a
// conclusion: conclusions change solely via transitionConclusion below.
export const completeTask = (input: {
  principal: Principal;
  reservation: Reservation;
}): Decision<TaskState> => {
  if (input.reservation.state !== "consumed") {
    return fail("invalid-state", "only a submitted task can be completed");
  }
  const p = input.principal;
  const r = input.reservation;
  // The exact claimant, or the human effective owner themselves. Another
  // agent sharing the owner is neither.
  const isClaimant =
    isValidPrincipal(p) &&
    p.actorId === r.claimantId &&
    p.kind === r.claimantKind &&
    p.effectiveOwnerId === r.effectiveOwnerId;
  const isHumanOwner = p.kind === "human" && p.actorId === r.effectiveOwnerId;
  if (!isClaimant && !isHumanOwner) {
    return fail(
      "not-claimant",
      "only the claimant or their effective owner may complete the task",
    );
  }
  if (!isValidPrincipal(p) || !contributorRoles.has(p.role)) {
    return fail("forbidden-role", `role ${p.role} cannot complete tasks`);
  }
  return ok("completed");
};

// ---------------------------------------------------------------------------
// Reviews (02.05, 08)

export const dissentSchema = z.strictObject({
  dissentId: uuidSchema,
  actorId: uuidSchema,
  effectiveOwnerId: uuidSchema,
  kind: z.enum(["human", "agent"]),
  subjectRevisionId: uuidSchema,
  status: z.enum(["open", "resolved"]),
});
export type Dissent = z.infer<typeof dissentSchema>;

export const reviewStateSchema = z.enum([
  "requested",
  "in-progress",
  "approved",
  "changes-requested",
  "rejected",
  "withdrawn",
]);
export type ReviewState = z.infer<typeof reviewStateSchema>;

export const reviewSchema = z.strictObject({
  reviewId: uuidSchema,
  subjectRevisionId: uuidSchema,
  authorId: uuidSchema,
  authorEffectiveOwnerId: uuidSchema,
  assignedReviewerId: uuidSchema.nullable(),
  reviewerId: uuidSchema.nullable(),
  state: reviewStateSchema,
  dissents: z.array(dissentSchema),
});
export type Review = z.infer<typeof reviewSchema>;

export const reviewActionSchema = z.enum([
  "begin",
  "accept",
  "request-changes",
  "reject",
  "dissent",
  "resolve-dissent",
  "appeal",
  "withdraw",
  "reopen",
]);
export type ReviewAction = z.infer<typeof reviewActionSchema>;

export interface ReviewTransitionInput {
  review: Review;
  action: ReviewAction;
  principal: Principal;
  // Exact revision the decision is about; must match the review's subject.
  subjectRevisionId: Uuid;
  dissentId?: Uuid;
  dissentToResolveId?: Uuid;
}

const revisionGate = (expected: Uuid, actual: Uuid): Decision<true> =>
  expected === actual
    ? ok(true)
    : fail(
        "revision-mismatch",
        "decision names a different revision than the one under review",
      );

const hasOpenDissent = (dissents: readonly Dissent[]): boolean =>
  dissents.some((d) => d.status === "open");

export const transitionReview = (
  input: ReviewTransitionInput,
): Decision<Review> => {
  const { review, action, principal } = input;
  const subject = {
    authorId: review.authorId,
    authorEffectiveOwnerId: review.authorEffectiveOwnerId,
  };

  switch (action) {
    case "begin": {
      const eligible = requireIndependentHumanReviewer(principal, {
        ...subject,
        assignedReviewerId: review.assignedReviewerId,
      });
      if (!eligible.ok) return eligible;
      if (review.state !== "requested")
        return fail("invalid-state", `cannot begin a ${review.state} review`);
      return ok({
        ...review,
        state: "in-progress",
        reviewerId: principal.actorId,
      });
    }
    case "accept":
    case "request-changes":
    case "reject": {
      const eligible = requireIndependentHumanReviewer(principal, {
        ...subject,
        assignedReviewerId: review.assignedReviewerId,
      });
      if (!eligible.ok) return eligible;
      const rev = revisionGate(
        review.subjectRevisionId,
        input.subjectRevisionId,
      );
      if (!rev.ok) return rev;
      if (review.state !== "requested" && review.state !== "in-progress") {
        return fail("invalid-state", `cannot decide a ${review.state} review`);
      }
      if (action === "accept" && hasOpenDissent(review.dissents)) {
        return fail(
          "dissent-open",
          "an open dissent must be resolved before acceptance",
        );
      }
      const state =
        action === "accept"
          ? "approved"
          : action === "request-changes"
            ? "changes-requested"
            : "rejected";
      return ok({ ...review, state, reviewerId: principal.actorId });
    }
    case "dissent": {
      if (!input.dissentId)
        return fail(
          "invalid-state",
          "recording a dissent requires a dissentId",
        );
      if (
        !isValidPrincipal(principal) ||
        principal.kind !== "human" ||
        !contributorRoles.has(principal.role)
      ) {
        return fail(
          "forbidden-role",
          "only a human contributor may record dissent",
        );
      }
      if (principal.actorId === review.authorId)
        return fail(
          "self-review",
          "the author cannot dissent on their own review",
        );
      if (principal.effectiveOwnerId === review.authorEffectiveOwnerId) {
        return fail(
          "same-effective-owner",
          "the author's side cannot record dissent here",
        );
      }
      const rev = revisionGate(
        review.subjectRevisionId,
        input.subjectRevisionId,
      );
      if (!rev.ok) return rev;
      if (review.state === "withdrawn")
        return fail("invalid-state", "cannot dissent on a withdrawn review");
      const dissent: Dissent = {
        dissentId: input.dissentId,
        actorId: principal.actorId,
        effectiveOwnerId: principal.effectiveOwnerId,
        kind: principal.kind,
        subjectRevisionId: input.subjectRevisionId,
        status: "open",
      };
      // Dissent is appended, never overwritten; state is unchanged.
      return ok({ ...review, dissents: [...review.dissents, dissent] });
    }
    case "resolve-dissent": {
      const eligible = requireIndependentHumanReviewer(principal, subject);
      if (!eligible.ok) return eligible;
      const target = review.dissents.find(
        (d) => d.dissentId === input.dissentToResolveId,
      );
      if (target?.status !== "open") {
        return fail("invalid-state", "no such open dissent on this review");
      }
      if (principal.actorId === target.actorId) {
        return fail(
          "self-review",
          "the dissenter cannot resolve their own dissent",
        );
      }
      if (principal.effectiveOwnerId === target.effectiveOwnerId) {
        return fail(
          "same-effective-owner",
          "the dissenter's effective owner cannot resolve their dissent",
        );
      }
      const rev = revisionGate(
        review.subjectRevisionId,
        input.subjectRevisionId,
      );
      if (!rev.ok) return rev;
      return ok({
        ...review,
        dissents: review.dissents.map((d) =>
          d.dissentId === target.dissentId
            ? { ...d, status: "resolved" as const }
            : d,
        ),
      });
    }
    case "appeal": {
      if (
        !isAuthorSide(principal, review.authorId, review.authorEffectiveOwnerId)
      ) {
        return fail("not-author", "only the author's side may appeal");
      }
      const contributor = requireContributor(principal, "appeal reviews");
      if (!contributor.ok) return contributor;
      if (review.state !== "rejected" && review.state !== "changes-requested") {
        return fail("invalid-state", `cannot appeal a ${review.state} review`);
      }
      // Reopening for appeal keeps dissents and clears the prior decision.
      return ok({ ...review, state: "requested", reviewerId: null });
    }
    case "withdraw": {
      const byReviewer =
        review.assignedReviewerId === principal.actorId &&
        principal.kind === "human" &&
        reviewerRoles.has(principal.role);
      const byAuthor =
        isAuthorSide(
          principal,
          review.authorId,
          review.authorEffectiveOwnerId,
        ) && contributorRoles.has(principal.role);
      if (!isValidPrincipal(principal) || (!byReviewer && !byAuthor)) {
        return fail(
          "forbidden-role",
          "only the assigned reviewer or the author's side may withdraw",
        );
      }
      if (review.state !== "requested" && review.state !== "in-progress") {
        return fail(
          "invalid-state",
          `cannot withdraw a ${review.state} review`,
        );
      }
      return ok({ ...review, state: "withdrawn" });
    }
    case "reopen": {
      const eligible = requireIndependentHumanReviewer(principal, subject);
      if (!eligible.ok) return eligible;
      const rev = revisionGate(
        review.subjectRevisionId,
        input.subjectRevisionId,
      );
      if (!rev.ok) return rev;
      if (
        review.state === "requested" ||
        review.state === "in-progress" ||
        review.state === "withdrawn"
      ) {
        return fail("invalid-state", `cannot reopen a ${review.state} review`);
      }
      return ok({
        ...review,
        state: "in-progress",
        reviewerId: principal.actorId,
      });
    }
  }
};

// ---------------------------------------------------------------------------
// Conclusions (02.05, 08.06–08.07) — deliberately separate from tasks/reviews.
// A completed task accepts nothing; acceptance needs an approved review of
// the exact same revision, decided by its independent human reviewer.

export const conclusionStateSchema = z.enum([
  "draft",
  "under-review",
  "accepted",
  "rejected",
  "withdrawn",
  "superseded",
]);
export type ConclusionState = z.infer<typeof conclusionStateSchema>;

export const conclusionSchema = z.strictObject({
  conclusionId: uuidSchema,
  subjectRevisionId: uuidSchema,
  authorId: uuidSchema,
  authorEffectiveOwnerId: uuidSchema,
  state: conclusionStateSchema,
  acceptedReviewId: uuidSchema.nullable(),
  replacementConclusionId: uuidSchema.nullable(),
  dissents: z.array(dissentSchema),
});
export type Conclusion = z.infer<typeof conclusionSchema>;

export const conclusionActionSchema = z.enum([
  "submit-for-review",
  "accept",
  "reject",
  "withdraw",
  "supersede",
]);
export type ConclusionAction = z.infer<typeof conclusionActionSchema>;

export interface ConclusionTransitionInput {
  conclusion: Conclusion;
  action: ConclusionAction;
  principal: Principal;
  review?: Review | null;
  replacementConclusionId?: Uuid;
}

export const transitionConclusion = (
  input: ConclusionTransitionInput,
): Decision<Conclusion> => {
  const { conclusion, action, principal } = input;
  const subject = {
    authorId: conclusion.authorId,
    authorEffectiveOwnerId: conclusion.authorEffectiveOwnerId,
  };

  switch (action) {
    case "submit-for-review": {
      if (
        !isAuthorSide(
          principal,
          conclusion.authorId,
          conclusion.authorEffectiveOwnerId,
        )
      ) {
        return fail(
          "not-author",
          "only the author's side may submit a conclusion for review",
        );
      }
      const contributor = requireContributor(principal, "submit conclusions");
      if (!contributor.ok) return contributor;
      if (conclusion.state !== "draft" && conclusion.state !== "rejected") {
        return fail(
          "invalid-state",
          `cannot submit a ${conclusion.state} conclusion`,
        );
      }
      return ok({ ...conclusion, state: "under-review" });
    }
    case "accept": {
      if (conclusion.state !== "under-review") {
        return fail(
          "invalid-state",
          `cannot accept a ${conclusion.state} conclusion`,
        );
      }
      const review = input.review ?? null;
      if (review?.state !== "approved") {
        return fail(
          "missing-approved-review",
          "acceptance requires an approved review of this exact revision",
        );
      }
      const rev = revisionGate(
        conclusion.subjectRevisionId,
        review.subjectRevisionId,
      );
      if (!rev.ok) return rev;
      // Independence is owed to the conclusion's author, and the approving
      // reviewer must be that same human. A review whose author metadata
      // does not match the conclusion proves nothing about this conclusion.
      const eligible = requireIndependentHumanReviewer(principal, {
        ...subject,
        assignedReviewerId: review.reviewerId ?? review.assignedReviewerId,
      });
      if (!eligible.ok) return eligible;
      if (principal.actorId !== review.reviewerId) {
        return fail(
          "assigned-reviewer-mismatch",
          "only the human who approved the review may accept the conclusion",
        );
      }
      if (
        review.authorId !== conclusion.authorId ||
        review.authorEffectiveOwnerId !== conclusion.authorEffectiveOwnerId
      ) {
        return fail(
          "invalid-state",
          "approved review author does not match conclusion author",
        );
      }
      const reviewEligible = requireIndependentHumanReviewer(principal, {
        authorId: review.authorId,
        authorEffectiveOwnerId: review.authorEffectiveOwnerId,
        assignedReviewerId: review.reviewerId,
      });
      if (!reviewEligible.ok) return reviewEligible;
      // Either side open blocks, even when both sides share a dissentId
      // (deduping first would hide the open copy behind a resolved one).
      if (
        hasOpenDissent(conclusion.dissents) ||
        hasOpenDissent(review.dissents)
      ) {
        return fail(
          "dissent-open",
          "an open dissent must be resolved before acceptance",
        );
      }
      const merged = [
        ...conclusion.dissents,
        ...review.dissents.filter(
          (d) => !conclusion.dissents.some((c) => c.dissentId === d.dissentId),
        ),
      ];
      // Dissents from review and conclusion are carried over, never erased.
      return ok({
        ...conclusion,
        state: "accepted",
        acceptedReviewId: review.reviewId,
        dissents: merged,
      });
    }
    case "reject": {
      const eligible = requireIndependentHumanReviewer(principal, subject);
      if (!eligible.ok) return eligible;
      if (conclusion.state !== "under-review") {
        return fail(
          "invalid-state",
          `cannot reject a ${conclusion.state} conclusion`,
        );
      }
      return ok({ ...conclusion, state: "rejected" });
    }
    case "withdraw": {
      if (
        !isAuthorSide(
          principal,
          conclusion.authorId,
          conclusion.authorEffectiveOwnerId,
        )
      ) {
        return fail(
          "not-author",
          "only the author's side may withdraw a conclusion",
        );
      }
      const contributor = requireContributor(principal, "withdraw conclusions");
      if (!contributor.ok) return contributor;
      if (conclusion.state !== "draft" && conclusion.state !== "under-review") {
        return fail(
          "invalid-state",
          `cannot withdraw a ${conclusion.state} conclusion`,
        );
      }
      return ok({ ...conclusion, state: "withdrawn" });
    }
    case "supersede": {
      const byAuthor =
        isValidPrincipal(principal) &&
        isAuthorSide(
          principal,
          conclusion.authorId,
          conclusion.authorEffectiveOwnerId,
        ) &&
        contributorRoles.has(principal.role);
      const byOwner =
        isValidPrincipal(principal) &&
        principal.kind === "human" &&
        principal.role === "owner";
      if (!byAuthor && !byOwner) {
        return fail(
          "forbidden-role",
          "only the author's side or a human project owner may supersede",
        );
      }
      if (
        !input.replacementConclusionId ||
        input.replacementConclusionId === conclusion.conclusionId
      ) {
        return fail(
          "invalid-state",
          "superseding requires a different replacementConclusionId",
        );
      }
      if (conclusion.state !== "accepted" && conclusion.state !== "rejected") {
        return fail(
          "invalid-state",
          `cannot supersede a ${conclusion.state} conclusion`,
        );
      }
      return ok({
        ...conclusion,
        state: "superseded",
        replacementConclusionId: input.replacementConclusionId,
      });
    }
  }
};
