"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  KindBadge,
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  AttemptIcon,
  BranchIcon,
  ClockIcon,
  EvidenceIcon,
  GapIcon,
  HistoryIcon,
  UserIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { countOf } from "../../lib/format";
import { errorMessage } from "../account/api";
import { kindLabel } from "../records/api";
import { SafeTextView } from "../records/safe-text-view";
import "../records/views-a.css";
import type {
  CitedRevision,
  CompetingAnswer,
  Objection,
  QuestionSummary,
  StoredConclusionState,
} from "./api";
import {
  conclusionStateLabel,
  getQuestionSummary,
  revisionPath,
  shortId,
} from "./api";

type Badge = { tone: StatusTone; icon?: StatusIcon };

const STATE_BADGES: Record<StoredConclusionState, Badge> = {
  draft: { tone: "neutral" },
  "under-review": { tone: "info", icon: "clock" },
  accepted: { tone: "success", icon: "check" },
  rejected: { tone: "danger", icon: "x" },
  withdrawn: { tone: "danger", icon: "x" },
  superseded: { tone: "neutral", icon: "info" },
  "pending-recheck": { tone: "warning", icon: "alert" },
};

/**
 * A citation reads "Title — Author, 2026-12-14, revision <id>". The title is
 * already beside it, so this shows the rest. Other text shows as it is.
 */
function Citation({ item }: { item: CitedRevision }) {
  const prefix = `${item.title} — `;
  const rest = item.citation.startsWith(prefix)
    ? item.citation.slice(prefix.length)
    : item.citation;
  const [, author, date, revision] =
    /^(.+), (\d{4}-\d{2}-\d{2}), revision (\S+)$/.exec(rest) ?? [];
  if (author === undefined || date === undefined || revision === undefined) {
    return <span>{rest}</span>;
  }
  return (
    <>
      <MetaItem icon={<UserIcon size={14} />} label="By">
        {author}
      </MetaItem>
      <MetaItem icon={<ClockIcon size={14} />} label="Date">
        {/* Without a time, the date would read as UTC and could show a day early. */}
        <DateTime dateOnly value={`${date}T00:00`} />
      </MetaItem>
      <MetaItem icon={<HistoryIcon size={14} />}>
        version <Mono title={item.citation}>{shortId(revision)}</Mono>
      </MetaItem>
    </>
  );
}

function ItemMeta({ item }: { item: CitedRevision }) {
  return (
    <MetaRow>
      <span>{kindLabel(item.kind)}</span>
      <Citation item={item} />
      {item.isCurrent ? null : (
        <StatusBadge icon="clock" tone="warning">
          older version
        </StatusBadge>
      )}
    </MetaRow>
  );
}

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
    <li className="item-row">
      <KindIcon kind={item.kind} />
      <div>
        <Link className="item-title" href={revisionPath(projectId, item.ref)}>
          {item.title}
        </Link>
        <ItemMeta item={item} />
      </div>
      {note === undefined ? null : <span className="badge">{note}</span>}
    </li>
  );
}

function AnswerState({ answer }: { answer: CompetingAnswer }) {
  const state = answer.pendingRecheck ? "pending-recheck" : answer.state;
  return (
    <span className="chip-row">
      {state === null ? null : (
        <StatusBadge {...STATE_BADGES[state]}>
          {answer.pendingRecheck
            ? "Needs another check"
            : conclusionStateLabel(state)}
        </StatusBadge>
      )}
      {answer.unreviewed ? <StatusBadge>Not reviewed</StatusBadge> : null}
    </span>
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
      <li className="item-row">
        <KindIcon kind="review" />
        <div>
          <Link
            className="item-title"
            href={`/reviews/${encodeURIComponent(objection.reviewId)}`}
          >
            Objection to version {shortId(objection.against.revisionId)}
          </Link>
          <MetaRow>
            <span>Review {shortId(objection.reviewId)}</span>
            <MetaItem icon={<ClockIcon size={14} />} label="Date">
              <DateTime value={objection.createdAt} />
            </MetaItem>
          </MetaRow>
        </div>
      </li>
    );
  }
  return (
    <CitedItem
      projectId={projectId}
      item={objection}
      note={`contradicts version ${shortId(objection.against.revisionId)}`}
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

  if (summary === null) return <EmptyState>No summary.</EmptyState>;

  const { question } = summary;

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          {
            label: "Project home",
            href: `/projects/${encodeURIComponent(projectId)}`,
          },
          {
            label: "Question",
            href: `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}`,
          },
        ]}
        icon={<KindIcon kind={question.kind} size={40} />}
        meta={
          <MetaRow>
            <KindBadge kind={question.kind} />
            <Citation item={question} />
            {summary.pendingCorrectionCount > 0 ? (
              <StatusBadge icon="alert" tone="warning">
                {countOf(summary.pendingCorrectionCount, "correction")} needed
              </StatusBadge>
            ) : null}
          </MetaRow>
        }
        title={question.title}
        variant="record"
      />

      <StatRow>
        <StatTile
          href="#competing-answers"
          icon={<BranchIcon />}
          label="Answers"
          tone="info"
          value={summary.competingAnswers.length}
        />
        <StatTile
          href="#strongest-support"
          icon={<EvidenceIcon />}
          label="Support for it"
          tone="success"
          value={summary.strongestSupport.length}
        />
        <StatTile
          href="#unresolved-objections"
          icon={<AlertIcon />}
          label="Objections"
          tone={summary.unresolvedObjections.length > 0 ? "danger" : "neutral"}
          value={summary.unresolvedObjections.length}
        />
        <StatTile
          href="#failed-attempts"
          icon={<AttemptIcon />}
          label="Failed attempts"
          value={summary.failedAttempts.length}
        />
        <StatTile
          href="#open-gaps"
          icon={<GapIcon />}
          label="Gaps"
          value={summary.openGaps.length}
        />
      </StatRow>

      <div className="split record-split">
        <div className="flow">
          <section aria-label="Question">
            <SafeTextView text={question.body} />
          </section>

          <Section
            count={summary.competingAnswers.length}
            icon={<BranchIcon />}
            id="competing-answers"
            label="Competing answers"
            title="Competing answers"
          >
            {summary.competingAnswers.length === 0 ? (
              <EmptyState>No answers yet.</EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="data answer-table">
                  <thead>
                    <tr>
                      <th scope="col">Answer</th>
                      <th scope="col">State</th>
                      <th scope="col">Contradicts</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.competingAnswers.map((answer) => (
                      <tr
                        key={`${answer.ref.recordId}/${answer.ref.revisionId}`}
                      >
                        <td>
                          <div className="answer-cell">
                            <KindIcon kind={answer.kind} />
                            <div>
                              <Link
                                className="item-title"
                                href={revisionPath(projectId, answer.ref)}
                              >
                                {answer.title}
                              </Link>
                              <ItemMeta item={answer} />
                            </div>
                          </div>
                        </td>
                        <td>
                          <AnswerState answer={answer} />
                        </td>
                        <td className="num">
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
          </Section>

          <Section
            count={summary.strongestSupport.length}
            icon={<EvidenceIcon />}
            id="strongest-support"
            label="Strongest evidence for it"
            title="Strongest evidence for it"
          >
            {summary.strongestSupport.length === 0 ? (
              <EmptyState>No supporting evidence recorded.</EmptyState>
            ) : (
              <ul className="plain-list record-list">
                {summary.strongestSupport.map((item) => (
                  <CitedItem
                    key={`${item.ref.recordId}/${item.ref.revisionId}`}
                    projectId={projectId}
                    item={item}
                    note={countOf(item.supports.length, "citation")}
                  />
                ))}
              </ul>
            )}
          </Section>
        </div>

        <aside className="aside-panel">
          <Section
            count={summary.unresolvedObjections.length}
            icon={<AlertIcon />}
            id="unresolved-objections"
            label="Unresolved objections"
            title="Unresolved objections"
          >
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
          </Section>
          <Section
            count={summary.failedAttempts.length}
            icon={<AttemptIcon />}
            id="failed-attempts"
            label="Failed attempts"
            title="Failed attempts"
          >
            <CitedList items={summary.failedAttempts} projectId={projectId} />
          </Section>
          <Section
            count={summary.openGaps.length}
            icon={<GapIcon />}
            id="open-gaps"
            label="Open gaps"
            title="Open gaps"
          >
            <CitedList items={summary.openGaps} projectId={projectId} />
          </Section>
        </aside>
      </div>
    </>
  );
}

function CitedList({
  projectId,
  items,
}: {
  projectId: string;
  items: CitedRevision[];
}) {
  if (items.length === 0) return <p className="muted">None.</p>;
  return (
    <ul className="plain-list record-list">
      {items.map((item) => (
        <CitedItem
          key={`${item.ref.recordId}/${item.ref.revisionId}`}
          projectId={projectId}
          item={item}
        />
      ))}
    </ul>
  );
}
