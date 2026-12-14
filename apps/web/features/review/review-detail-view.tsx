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
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import { errorMessage, formatDateTime } from "../account/api";
import type {
  AddressesQuestion,
  CheckOutcome,
  ReviewAction,
  ReviewDetail,
  ReviewReport,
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
  { action: "begin", label: "Begin" },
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
  { key: "scopeText", label: "Scope" },
  { key: "uncertaintyText", label: "Uncertainty" },
] as const;

function actionLabel(action: ReviewAction): string {
  switch (action) {
    case "begin":
      return "Begun";
    case "accept":
      return "Accepted";
    case "request-changes":
      return "Changes requested";
    case "reject":
      return "Rejected";
    case "dissent":
      return "Dissent recorded";
    case "resolve-dissent":
      return "Dissent resolved";
    case "appeal":
      return "Appealed";
    case "withdraw":
      return "Withdrawn";
    case "reopen":
      return "Reopened";
  }
}

function ReportFields({ report }: { report: ReviewReport }) {
  return (
    <dl>
      <dt>Claim</dt>
      <dd>{report.claimText}</dd>
      <dt>Test method</dt>
      <dd>{report.testMethod}</dd>
      <dt>Inputs</dt>
      <dd>{report.inputsText}</dd>
      <dt>Result</dt>
      <dd>{report.resultText}</dd>
      <dt>Scope</dt>
      <dd>{report.scopeText}</dd>
      <dt>Uncertainty</dt>
      <dd>{report.uncertaintyText}</dd>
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
      setError("Enter the actor ID of the reviewer.");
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
      setNotice("You are recused from this review.");
      await load();
    });
  }

  function onReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (review === null) return;
    const blank = reportFields.some(({ key }) => report[key].trim() === "");
    if (blank) {
      setError("Every report field is required.");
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
      <div className="row-between">
        <h1>{subject.title}</h1>
        <Link href="/reviews">Reviews</Link>
      </div>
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

      <section className="card" aria-label="Review summary">
        <div className="row-between">
          <h2>Review</h2>
          <span className="form-row">
            <span className="badge">{reviewStateLabel(review.state)}</span>
            <span className="badge">
              {reviewStatusLabel(review.reviewStatus)}
            </span>
            {review.isOverdue ? <span className="badge">overdue</span> : null}
            {review.hasConflict ? (
              <span className="badge">conflict</span>
            ) : null}
          </span>
        </div>
        <p>
          <Link href={revisionPath(review.projectId, subject.ref)}>
            Exact revision {shortId(subject.ref.revisionId)}
          </Link>
        </p>
        <p className="muted">
          {subject.kind} · {subject.visibility} ·{" "}
          {subject.isCurrent ? "current revision" : "not current"}
        </p>
        <dl>
          <dt>Author</dt>
          <dd>
            {shortId(review.authorId)} · {review.authorKind}
          </dd>
          <dt>Assigned reviewer</dt>
          <dd>
            {review.assignedReviewerId === null
              ? "Unassigned"
              : shortId(review.assignedReviewerId)}
          </dd>
          <dt>Reviewer</dt>
          <dd>
            {review.reviewerId === null
              ? "Nobody yet"
              : shortId(review.reviewerId)}
          </dd>
          <dt>Expertise</dt>
          <dd>{review.expertise ?? "—"}</dd>
          <dt>Due</dt>
          <dd>{review.dueAt === null ? "—" : formatDateTime(review.dueAt)}</dd>
          <dt>Recused</dt>
          <dd>
            {review.recusedActorIds.length === 0
              ? "Nobody"
              : review.recusedActorIds.map(shortId).join(", ")}
          </dd>
        </dl>
      </section>

      <section className="card" aria-label="Assign or step back">
        <h2>Assign or step back</h2>
        <form className="form-stack" onSubmit={onAssign}>
          <Field>
            <FieldLabel>Reviewer actor ID</FieldLabel>
            <Input
              name="reviewerActorId"
              value={assignee}
              onValueChange={setAssignee}
            />
          </Field>
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Assign reviewer
            </Button>
            <Button type="button" disabled={busy} onClick={onRecuse}>
              Recuse me
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Record a report">
        <h2>Record a report</h2>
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
                  addressesQuestion: (value ?? "unclear") as AddressesQuestion,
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
            <Button type="submit" disabled={busy}>
              Record report
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Reports">
        <div className="row-between">
          <h2>Reports</h2>
          <span className="muted">
            {review.reports.length} report
            {review.reports.length === 1 ? "" : "s"}
          </span>
        </div>
        {review.reports.length === 0 ? (
          <p className="muted">No report yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {review.reports.map((entry) => (
              <li key={entry.reportId}>
                <div className="row-between">
                  <span className="form-row">
                    <span className="badge">
                      {checkOutcomeLabel(entry.checkOutcome)}
                    </span>
                    <span className="badge">
                      {addressesQuestionLabel(entry.addressesQuestion)}
                    </span>
                  </span>
                  <span className="muted">
                    {shortId(entry.reviewerActorId)} ·{" "}
                    {formatDateTime(entry.createdAt)}
                  </span>
                </div>
                <ReportFields report={entry} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Dissents">
        <div className="row-between">
          <h2>Dissents</h2>
          <span className="muted">
            {openDissents.length} open of {review.dissents.length}
          </span>
        </div>
        {review.dissents.length === 0 ? (
          <p className="muted">No dissent recorded.</p>
        ) : (
          <ul className="plain-list record-list">
            {review.dissents.map((dissent) => (
              <li key={dissent.dissentId}>
                <div className="row-between">
                  <span>
                    {shortId(dissent.actorId)} ·{" "}
                    {dissent.status === "open" ? "open" : "resolved"}
                  </span>
                  <span className="muted">
                    {formatDateTime(dissent.createdAt)}
                  </span>
                </div>
                {dissent.status === "open" ? (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => decide("resolve-dissent", dissent.dissentId)}
                  >
                    Resolve dissent
                  </Button>
                ) : (
                  <p className="muted">
                    Resolved by{" "}
                    {dissent.resolvedByActorId === null
                      ? "someone"
                      : shortId(dissent.resolvedByActorId)}
                    {dissent.resolvedAt === null
                      ? ""
                      : ` · ${formatDateTime(dissent.resolvedAt)}`}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Decide">
        <h2>Decide</h2>
        <Field>
          <FieldLabel>Note (optional)</FieldLabel>
          <Textarea name="decisionNote" value={note} onValueChange={setNote} />
        </Field>
        <div className="form-row">
          {decisionButtons.map(({ action, label }) => (
            <Button
              key={action}
              type="button"
              disabled={busy}
              onClick={() => decide(action)}
            >
              {label}
            </Button>
          ))}
          <Button
            type="button"
            disabled={busy}
            onClick={() => decide("dissent")}
          >
            Dissent
          </Button>
        </div>
      </section>

      <section className="card" aria-label="Decisions">
        <div className="row-between">
          <h2>Decisions</h2>
          <span className="muted">
            {review.decisions.length} decision
            {review.decisions.length === 1 ? "" : "s"}
          </span>
        </div>
        {review.decisions.length === 0 ? (
          <p className="muted">No decision yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {review.decisions.map((decision) => (
              <li key={decision.decisionId} className="row-between">
                <span>
                  {actionLabel(decision.action)} · {shortId(decision.actorId)} ·{" "}
                  {decision.actorRole}
                  {decision.note === null ? "" : ` · ${decision.note}`}
                </span>
                <span className="muted">
                  {formatDateTime(decision.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
