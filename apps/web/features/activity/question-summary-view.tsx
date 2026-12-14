"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { errorMessage, formatDateTime } from "../account/api";
import { SafeTextView } from "../records/safe-text-view";
import type {
  CitedRevision,
  CompetingAnswer,
  Objection,
  QuestionSummary,
} from "./api";
import {
  conclusionStateLabel,
  getQuestionSummary,
  revisionPath,
  shortId,
} from "./api";

function CitedItem({
  projectId,
  item,
  note,
}: {
  projectId: string;
  item: CitedRevision;
  note?: string | undefined;
}) {
  return (
    <li>
      <Link href={revisionPath(projectId, item.ref)}>{item.title}</Link>
      <p className="muted">
        {item.kind} · {item.citation}
        {item.isCurrent ? "" : " · not current"}
        {note === undefined ? "" : ` · ${note}`}
      </p>
    </li>
  );
}

function AnswerState({ answer }: { answer: CompetingAnswer }) {
  return (
    <>
      {answer.pendingRecheck ? (
        <span className="badge">Pending recheck</span>
      ) : answer.state === null ? null : (
        <span className="badge">{conclusionStateLabel(answer.state)}</span>
      )}
      {answer.unreviewed ? <span className="badge">Unreviewed</span> : null}
    </>
  );
}

function ObjectionItem({
  projectId,
  objection,
}: {
  projectId: string;
  objection: Objection;
}) {
  if (objection.type === "dissent") {
    return (
      <li>
        <Link href={`/reviews/${encodeURIComponent(objection.reviewId)}`}>
          Dissent on revision {shortId(objection.against.revisionId)}
        </Link>
        <p className="muted">
          Review {shortId(objection.reviewId)} ·{" "}
          {formatDateTime(objection.createdAt)}
        </p>
      </li>
    );
  }
  return (
    <CitedItem
      projectId={projectId}
      item={objection}
      note={`contradicts revision ${shortId(objection.against.revisionId)}`}
    />
  );
}

export function QuestionSummaryView({
  projectId,
  recordId,
}: {
  projectId: string;
  recordId: string;
}) {
  const [summary, setSummary] = useState<QuestionSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await getQuestionSummary(recordId);
        if (!cancelled) setSummary(result.summary);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [recordId]);

  if (loading) return <p className="muted">Loading…</p>;

  if (error !== null) {
    return (
      <p className="banner banner-error" role="alert">
        {error}
      </p>
    );
  }

  if (summary === null) return <p className="muted">No summary.</p>;

  return (
    <>
      <div className="row-between">
        <h1>{summary.question.title}</h1>
        {summary.pendingCorrectionCount > 0 ? (
          <span className="badge">
            {summary.pendingCorrectionCount} pending correction
            {summary.pendingCorrectionCount === 1 ? "" : "s"}
          </span>
        ) : null}
      </div>

      <section className="card" aria-label="Question">
        <p className="muted">{summary.question.citation}</p>
        <SafeTextView text={summary.question.body} />
      </section>

      <section className="card" aria-label="Competing answers">
        <h2>Competing answers</h2>
        {summary.competingAnswers.length === 0 ? (
          <p className="muted">No answers yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Answer</th>
                  <th scope="col">State</th>
                  <th scope="col">Contradicts</th>
                </tr>
              </thead>
              <tbody>
                {summary.competingAnswers.map((answer) => (
                  <tr key={`${answer.ref.recordId}/${answer.ref.revisionId}`}>
                    <td>
                      <Link href={revisionPath(projectId, answer.ref)}>
                        {answer.title}
                      </Link>
                      <p className="muted">
                        {answer.kind} · {answer.citation}
                        {answer.isCurrent ? "" : " · not current"}
                      </p>
                    </td>
                    <td>
                      <AnswerState answer={answer} />
                    </td>
                    <td>
                      {answer.contradicts.length === 0
                        ? "—"
                        : answer.contradicts.length}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Strongest support">
        <h2>Strongest support</h2>
        {summary.strongestSupport.length === 0 ? (
          <p className="muted">No support recorded.</p>
        ) : (
          <ul className="plain-list record-list">
            {summary.strongestSupport.map((item) => (
              <CitedItem
                key={`${item.ref.recordId}/${item.ref.revisionId}`}
                projectId={projectId}
                item={item}
                note={`${item.supports.length} citation${item.supports.length === 1 ? "" : "s"}`}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Unresolved objections">
        <h2>Unresolved objections</h2>
        {summary.unresolvedObjections.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul className="plain-list record-list">
            {summary.unresolvedObjections.map((objection) => (
              <ObjectionItem
                key={
                  objection.type === "dissent"
                    ? `dissent/${objection.dissentId}`
                    : `contradiction/${objection.ref.revisionId}`
                }
                projectId={projectId}
                objection={objection}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Failed attempts">
        <h2>Failed attempts</h2>
        {summary.failedAttempts.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul className="plain-list record-list">
            {summary.failedAttempts.map((item) => (
              <CitedItem
                key={`${item.ref.recordId}/${item.ref.revisionId}`}
                projectId={projectId}
                item={item}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Open gaps">
        <h2>Open gaps</h2>
        {summary.openGaps.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul className="plain-list record-list">
            {summary.openGaps.map((item) => (
              <CitedItem
                key={`${item.ref.recordId}/${item.ref.revisionId}`}
                projectId={projectId}
                item={item}
              />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
