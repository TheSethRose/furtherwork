"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { Textarea } from "@ui-sdk/react/textarea";
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from "@ui-sdk/react/timeline";
import Link from "next/link";
import type { FormEvent } from "react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  KindBadge,
  StatusBadge,
  type StatusIcon,
  type StatusTone,
  VisibilityBadge,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { Disclosure } from "../../components/disclosure";
import { EmptyState } from "../../components/empty-state";
import {
  AgentsIcon,
  CheckIcon,
  ClockIcon,
  EvidenceIcon,
  FlagIcon,
  HistoryIcon,
  InfoIcon,
  LinkIcon,
  PencilIcon,
  PlayIcon,
  RotateIcon,
  ShieldIcon,
  TrashIcon,
  UserIcon,
  UsersIcon,
  XIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../account/api";
import type {
  AddressesQuestion,
  CheckOutcome,
  ReviewAction,
  ReviewDetail,
  ReviewReport,
  ReviewState,
  ReviewStatus,
  ReviewSummary,
} from "./api";
import {
  addressesQuestionLabel,
  assignReviewer,
  checkOutcomeLabel,
  decideReview,
  getReviewDetail,
  newOperationId,
  recordReviewReport,
  recuseFromReview,
  reviewStateLabel,
  reviewStatusLabel,
  revisionPath,
  shortId,
} from "./api";
import "./review.css";

const checkOutcomeItems = [
  { value: "passed", label: "Check passed" },
  { value: "failed", label: "Check failed" },
  { value: "not_run", label: "Check not run" },
];

const addressesQuestionItems = [
  { value: "yes", label: "Answers the question" },
  { value: "no", label: "Does not answer it" },
  { value: "unclear", label: "Unclear" },
];

const decisionButtons: { action: ReviewAction; label: string }[] = [
  { action: "begin", label: "Start review" },
  { action: "request-changes", label: "Request changes" },
  { action: "accept", label: "Accept" },
  { action: "reject", label: "Reject" },
  { action: "appeal", label: "Appeal" },
  { action: "withdraw", label: "Withdraw" },
  { action: "reopen", label: "Reopen" },
];

type ReportForm = {
  claimText: string;
  testMethod: string;
  inputsText: string;
  resultText: string;
  scopeText: string;
  uncertaintyText: string;
  checkOutcome: CheckOutcome;
  addressesQuestion: AddressesQuestion;
};

const emptyReport: ReportForm = {
  claimText: "",
  testMethod: "",
  inputsText: "",
  resultText: "",
  scopeText: "",
  uncertaintyText: "",
  checkOutcome: "passed",
  addressesQuestion: "unclear",
};

const reportFields = [
  { key: "claimText", label: "Claim under review" },
  { key: "testMethod", label: "Test method" },
  { key: "inputsText", label: "Inputs" },
  { key: "resultText", label: "Result" },
  { key: "scopeText", label: "What this covers" },
  { key: "uncertaintyText", label: "What is still uncertain" },
] as const;

function actionLabel(action: ReviewAction): string {
  switch (action) {
    case "begin":
      return "Started";
    case "accept":
      return "Accepted";
    case "request-changes":
      return "Changes requested";
    case "reject":
      return "Rejected";
    case "dissent":
      return "Objection recorded";
    case "resolve-dissent":
      return "Objection resolved";
    case "appeal":
      return "Appealed";
    case "withdraw":
      return "Withdrawn";
    case "reopen":
      return "Reopened";
  }
}

const ACTION_ICONS: Record<ReviewAction, ReactNode> = {
  begin: <PlayIcon />,
  accept: <CheckIcon />,
  "request-changes": <PencilIcon />,
  reject: <XIcon />,
  dissent: <FlagIcon />,
  "resolve-dissent": <CheckIcon />,
  appeal: <ShieldIcon />,
  withdraw: <TrashIcon />,
  reopen: <RotateIcon />,
};

type Badge = { tone: StatusTone; icon?: StatusIcon };

const STATE_BADGES: Record<ReviewState, Badge> = {
  requested: { tone: "info", icon: "clock" },
  "in-progress": { tone: "warning", icon: "play" },
  approved: { tone: "success", icon: "check" },
  "changes-requested": { tone: "danger", icon: "alert" },
  rejected: { tone: "danger", icon: "x" },
  withdrawn: { tone: "danger", icon: "x" },
};

const STATUS_BADGES: Record<ReviewStatus, Badge> = {
  unreviewed: { tone: "neutral" },
  approved: { tone: "success", icon: "check" },
  "not-approved": { tone: "danger", icon: "x" },
};

const CHECK_BADGES: Record<CheckOutcome, Badge> = {
  passed: { tone: "success", icon: "check" },
  failed: { tone: "danger", icon: "x" },
  not_run: { tone: "neutral", icon: "clock" },
};

const ANSWER_BADGES: Record<AddressesQuestion, Badge> = {
  yes: { tone: "success", icon: "check" },
  no: { tone: "danger", icon: "x" },
  unclear: { tone: "warning", icon: "alert" },
};

export function ReviewStateBadge({ state }: { state: ReviewState }) {
  return (
    <StatusBadge {...STATE_BADGES[state]}>
      {reviewStateLabel(state)}
    </StatusBadge>
  );
}

export function ReviewFlags({ review }: { review: ReviewSummary }) {
  return (
    <>
      {review.isOverdue ? (
        <StatusBadge icon="clock" tone="danger">
          overdue
        </StatusBadge>
      ) : null}
      {review.hasConflict ? (
        <StatusBadge icon="alert" tone="warning">
          conflict of interest
        </StatusBadge>
      ) : null}
    </>
  );
}

export function ReportBadges({ report }: { report: ReviewReport }) {
  return (
    <span className="review-badges">
      <StatusBadge {...CHECK_BADGES[report.checkOutcome]}>
        {checkOutcomeLabel(report.checkOutcome)}
      </StatusBadge>
      <StatusBadge {...ANSWER_BADGES[report.addressesQuestion]}>
        {addressesQuestionLabel(report.addressesQuestion)}
      </StatusBadge>
    </span>
  );
}

/** The review API names people by actor ID only. */
export function ActorId({
  id,
  agent = false,
}: {
  id: string;
  agent?: boolean;
}) {
  return (
    <span className="review-actor">
      {agent ? <AgentsIcon size={14} /> : <UserIcon size={14} />}
      <Mono title={id}>{shortId(id)}</Mono>
    </span>
  );
}

function ReportFields({ report }: { report: ReviewReport }) {
  return (
    <dl className="def-grid">
      <div className="def-wide review-claim">
        <dt>Claim</dt>
        <dd>{report.claimText}</dd>
      </div>
      <div>
        <dt>Test method</dt>
        <dd>{report.testMethod}</dd>
      </div>
      <div>
        <dt>Inputs</dt>
        <dd>{report.inputsText}</dd>
      </div>
      <div>
        <dt>Result</dt>
        <dd>{report.resultText}</dd>
      </div>
      <div>
        <dt>What this covers</dt>
        <dd>{report.scopeText}</dd>
      </div>
      <div className="def-wide">
        <dt>What is still uncertain</dt>
        <dd>{report.uncertaintyText}</dd>
      </div>
    </dl>
  );
}

export function ReviewDetailView({ reviewId }: { reviewId: string }) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewDetail | null>(null);

  const [assignee, setAssignee] = useState("");
  const [assignOp, setAssignOp] = useState(newOperationId);
  const [recuseOp, setRecuseOp] = useState(newOperationId);

  const [report, setReport] = useState<ReportForm>(emptyReport);
  const [reportOp, setReportOp] = useState(newOperationId);

  const [note, setNote] = useState("");
  const [decisionOp, setDecisionOp] = useState(newOperationId);

  const load = useCallback(async () => {
    const result = await getReviewDetail(reviewId);
    setReview(result.review);
  }, [reviewId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load();
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusy(false);
    }
  }

  function onAssign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reviewerActorId = assignee.trim();
    if (reviewerActorId === "") {
      setError("Enter the reviewer's ID.");
      return;
    }
    void run(async () => {
      await assignReviewer(reviewId, {
        operationId: assignOp,
        reviewerActorId,
      });
      setAssignOp(newOperationId());
      setAssignee("");
      setNotice("Reviewer assigned.");
      await load();
    });
  }

  function onRecuse() {
    void run(async () => {
      await recuseFromReview(reviewId, { operationId: recuseOp });
      setRecuseOp(newOperationId());
      setNotice("You have stepped back from this review.");
      await load();
    });
  }

  function onReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (review === null) return;
    const blank = reportFields.some(({ key }) => report[key].trim() === "");
    if (blank) {
      setError("Fill in every report field.");
      return;
    }
    void run(async () => {
      await recordReviewReport(reviewId, {
        operationId: reportOp,
        subjectRevisionId: review.subject.ref.revisionId,
        claimText: report.claimText.trim(),
        testMethod: report.testMethod.trim(),
        inputsText: report.inputsText.trim(),
        resultText: report.resultText.trim(),
        scopeText: report.scopeText.trim(),
        uncertaintyText: report.uncertaintyText.trim(),
        // These two stay apart: whether the check ran clean, and whether it
        // was the right check for the question.
        checkOutcome: report.checkOutcome,
        addressesQuestion: report.addressesQuestion,
      });
      setReportOp(newOperationId());
      setReport(emptyReport);
      setNotice("Report recorded.");
      await load();
    });
  }

  function decide(action: ReviewAction, dissentToResolveId?: string) {
    if (review === null) return;
    const operationId = decisionOp;
    const trimmed = note.trim();
    void run(async () => {
      await decideReview(reviewId, {
        operationId,
        subjectRevisionId: review.subject.ref.revisionId,
        action,
        ...(dissentToResolveId === undefined ? {} : { dissentToResolveId }),
        ...(trimmed === "" ? {} : { note: trimmed }),
      });
      setDecisionOp(newOperationId());
      setNote("");
      setNotice(`${actionLabel(action)}.`);
      await load();
    });
  }

  if (loading) return <p>Loading…</p>;
  if (review === null) {
    return (
      <>
        <p className="banner banner-error" role="alert">
          {error ?? "This review is not available."}
        </p>
        <Link href="/reviews">Reviews</Link>
      </>
    );
  }

  const subject = review.subject;
  const openDissents = review.dissents.filter(
    (dissent) => dissent.status === "open",
  );

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: "Reviews", href: "/reviews" }]}
        icon={<KindIcon kind={subject.kind} size={40} />}
        meta={
          <MetaRow>
            <KindBadge kind={subject.kind} />
            <VisibilityBadge visibility={subject.visibility} />
            <Link
              className="text-link"
              href={revisionPath(review.projectId, subject.ref)}
            >
              <LinkIcon size={14} />
              Exact version {shortId(subject.ref.revisionId)}
            </Link>
            <MetaItem icon={<HistoryIcon />}>
              {subject.isCurrent ? "current version" : "older version"}
            </MetaItem>
          </MetaRow>
        }
        title={subject.title}
        variant="record"
      />
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="banner banner-notice" role="status">
          {notice}
        </p>
      ) : null}

      <div className="split record-split">
        <div className="flow">
          <Section
            actions={
              <span className="muted">
                {review.reports.length} report
                {review.reports.length === 1 ? "" : "s"}
              </span>
            }
            icon={<EvidenceIcon />}
            label="Reports"
            title="Reports"
          >
            {review.reports.length === 0 ? (
              <EmptyState icon={<EvidenceIcon />}>No report yet.</EmptyState>
            ) : (
              <div>
                {review.reports.map((entry) => (
                  <article className="review-report" key={entry.reportId}>
                    <div className="row-between">
                      <ReportBadges report={entry} />
                      <MetaRow>
                        <ActorId id={entry.reviewerActorId} />
                        <MetaItem icon={<ClockIcon />}>
                          <DateTime value={entry.createdAt} />
                        </MetaItem>
                      </MetaRow>
                    </div>
                    <ReportFields report={entry} />
                  </article>
                ))}
              </div>
            )}
            <section aria-label="Record a report">
              <Disclosure icon={<PencilIcon />} title="Record a report">
                <form className="form-stack" onSubmit={onReport}>
                  {reportFields.map(({ key, label }) => (
                    <Field key={key}>
                      <FieldLabel>{label}</FieldLabel>
                      <Textarea
                        name={key}
                        value={report[key]}
                        onValueChange={(value) =>
                          setReport((current) => ({ ...current, [key]: value }))
                        }
                      />
                    </Field>
                  ))}
                  <Field>
                    <FieldLabel>Check outcome</FieldLabel>
                    <Select
                      items={checkOutcomeItems}
                      value={report.checkOutcome}
                      onValueChange={(value) =>
                        setReport((current) => ({
                          ...current,
                          checkOutcome: (value ?? "not_run") as CheckOutcome,
                        }))
                      }
                    >
                      <SelectTrigger aria-label="Check outcome">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {checkOutcomeItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Does it answer the question</FieldLabel>
                    <Select
                      items={addressesQuestionItems}
                      value={report.addressesQuestion}
                      onValueChange={(value) =>
                        setReport((current) => ({
                          ...current,
                          addressesQuestion: (value ??
                            "unclear") as AddressesQuestion,
                        }))
                      }
                    >
                      <SelectTrigger aria-label="Does it answer the question">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {addressesQuestionItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <div className="form-row">
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Record report
                    </Button>
                  </div>
                </form>
              </Disclosure>
            </section>
          </Section>

          <Section
            actions={
              <span className="muted">
                {openDissents.length} open of {review.dissents.length}
              </span>
            }
            icon={<FlagIcon />}
            label="Objections"
            title="Objections"
          >
            {review.dissents.length === 0 ? (
              <p className="muted">No objections recorded.</p>
            ) : (
              <ul className="plain-list record-list">
                {review.dissents.map((dissent) => (
                  <li key={dissent.dissentId}>
                    <div className="row-between">
                      <MetaRow>
                        <StatusBadge
                          icon={dissent.status === "open" ? "alert" : "check"}
                          tone={
                            dissent.status === "open" ? "warning" : "success"
                          }
                        >
                          {dissent.status === "open" ? "open" : "resolved"}
                        </StatusBadge>
                        <ActorId
                          agent={dissent.kind === "agent"}
                          id={dissent.actorId}
                        />
                        <MetaItem icon={<ClockIcon />}>
                          <DateTime value={dissent.createdAt} />
                        </MetaItem>
                      </MetaRow>
                      {dissent.status === "open" ? (
                        <Button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            decide("resolve-dissent", dissent.dissentId)
                          }
                        >
                          <CheckIcon />
                          Resolve objection
                        </Button>
                      ) : (
                        <p className="muted">
                          Resolved by{" "}
                          {dissent.resolvedByActorId === null ? (
                            "someone"
                          ) : (
                            <Mono title={dissent.resolvedByActorId}>
                              {shortId(dissent.resolvedByActorId)}
                            </Mono>
                          )}
                          {dissent.resolvedAt === null ? null : (
                            <>
                              {" · "}
                              <DateTime value={dissent.resolvedAt} />
                            </>
                          )}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section
            actions={
              <span className="muted">
                {review.decisions.length} decision
                {review.decisions.length === 1 ? "" : "s"}
              </span>
            }
            icon={<HistoryIcon />}
            label="Decisions"
            title="Decisions"
          >
            {review.decisions.length === 0 ? (
              <p className="muted">No decision yet.</p>
            ) : (
              <Timeline aria-label="Decision history" loop={false}>
                {review.decisions.map((decision, index) => (
                  <TimelineItem
                    key={decision.decisionId}
                    status={
                      index === review.decisions.length - 1
                        ? "current"
                        : "complete"
                    }
                    value={decision.decisionId}
                  >
                    <TimelineMarker>
                      {ACTION_ICONS[decision.action]}
                    </TimelineMarker>
                    <TimelineConnector />
                    <TimelineTitle>
                      {actionLabel(decision.action)}
                    </TimelineTitle>
                    <TimelineTime dateTime={decision.createdAt}>
                      {formatDateTime(decision.createdAt)}
                    </TimelineTime>
                    <TimelineDescription>
                      <Mono title={decision.actorId}>
                        {shortId(decision.actorId)}
                      </Mono>{" "}
                      · {decision.actorRole}
                    </TimelineDescription>
                    {decision.note === null ? null : (
                      <p className="review-note">{decision.note}</p>
                    )}
                  </TimelineItem>
                ))}
              </Timeline>
            )}
          </Section>
        </div>

        <aside className="aside-panel" aria-label="About this review">
          <Section icon={<InfoIcon />} label="Review summary" title="Review">
            {review.isOverdue || review.hasConflict ? (
              <div className="review-badges">
                <ReviewFlags review={review} />
              </div>
            ) : null}
            <dl className="def-grid">
              <div>
                <dt>State</dt>
                <dd>
                  <ReviewStateBadge state={review.state} />
                </dd>
              </div>
              <div>
                <dt>Verdict</dt>
                <dd>
                  <StatusBadge {...STATUS_BADGES[review.reviewStatus]}>
                    {reviewStatusLabel(review.reviewStatus)}
                  </StatusBadge>
                </dd>
              </div>
              <div className="def-wide">
                <dt>Author</dt>
                <dd>
                  <ActorId
                    agent={review.authorKind === "agent"}
                    id={review.authorId}
                  />{" "}
                  ·{" "}
                  {review.authorKind === "human" ? "person" : review.authorKind}
                </dd>
              </div>
              <div>
                <dt>Reviewer</dt>
                <dd>
                  {review.reviewerId === null ? (
                    "Nobody yet"
                  ) : (
                    <ActorId id={review.reviewerId} />
                  )}
                </dd>
              </div>
              <div>
                <dt>Assigned reviewer</dt>
                <dd>
                  {review.assignedReviewerId === null ? (
                    "Unassigned"
                  ) : (
                    <ActorId id={review.assignedReviewerId} />
                  )}
                </dd>
              </div>
              <div>
                <dt>Expertise</dt>
                <dd>{review.expertise ?? "—"}</dd>
              </div>
              <div>
                <dt>Due</dt>
                <dd>
                  {review.dueAt === null ? (
                    "—"
                  ) : (
                    <DateTime value={review.dueAt} />
                  )}
                </dd>
              </div>
              <div>
                <dt>Stepped back</dt>
                <dd>
                  {review.recusedActorIds.length === 0
                    ? "Nobody"
                    : review.recusedActorIds.map((id) => (
                        <ActorId id={id} key={id} />
                      ))}
                </dd>
              </div>
            </dl>
          </Section>
          <Section icon={<ShieldIcon />} label="Decide" title="Decide">
            <Field>
              <FieldLabel>Note (optional)</FieldLabel>
              <Textarea
                name="decisionNote"
                value={note}
                onValueChange={setNote}
              />
            </Field>
            <div className="review-decide">
              {decisionButtons.map(({ action, label }) => (
                <Button
                  key={action}
                  data-variant={
                    action === "accept"
                      ? "solid"
                      : action === "withdraw"
                        ? "destructive"
                        : undefined
                  }
                  type="button"
                  disabled={busy}
                  onClick={() => decide(action)}
                >
                  {ACTION_ICONS[action]}
                  {label}
                </Button>
              ))}
              <Button
                type="button"
                disabled={busy}
                onClick={() => decide("dissent")}
              >
                {ACTION_ICONS.dissent}
                Object
              </Button>
            </div>
          </Section>
          <Section
            icon={<UsersIcon />}
            label="Assign or step back"
            title="Assign or step back"
          >
            <form className="form-stack" onSubmit={onAssign}>
              <Field>
                <FieldLabel>Reviewer ID</FieldLabel>
                <Input
                  name="reviewerActorId"
                  value={assignee}
                  onValueChange={setAssignee}
                />
              </Field>
              <div className="form-row">
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Assign reviewer
                </Button>
                <Button type="button" disabled={busy} onClick={onRecuse}>
                  Step back
                </Button>
              </div>
            </form>
          </Section>
        </aside>
      </div>
    </>
  );
}
