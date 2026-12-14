"use client";

import type { RecordRevision } from "@furtherwork/contracts";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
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
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  KindBadge,
  StatusBadge,
  type StatusIcon,
  type StatusTone,
  VisibilityBadge,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import { IconButton } from "../../components/icon-button";
import {
  AlertIcon,
  ArrowInIcon,
  ArrowOutIcon,
  AssumptionIcon,
  BookIcon,
  BranchIcon,
  ClockIcon,
  DownloadIcon,
  EvidenceIcon,
  ExternalIcon,
  HistoryIcon,
  InfoIcon,
  LinkIcon,
  PaperclipIcon,
  PencilIcon,
  PlusIcon,
  ShieldIcon,
  TagIcon,
  TargetIcon,
  XIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Person } from "../../components/person";
import { RelationMap } from "../../components/relation-map";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { formatDateTime } from "../../lib/format";
import type { Role } from "../account/api";
import { errorMessage } from "../account/api";
import { getQuestionSummary, type QuestionSummary } from "../activity/api";
import type {
  RecordDetail,
  RecordKind,
  RecordLink,
  RevisionAttachment,
} from "./api";
import {
  attachmentDownloadUrl,
  canEdit,
  contributorsLabel,
  formatBytes,
  getProject,
  getRecord,
  kindLabel,
  listRevisions,
  relationLabel,
  reuseLabel,
  shortId,
  shortSha,
} from "./api";
import { RecordEditor } from "./record-editor";
import { isSafeHttpUrl } from "./safe-text";
import { SafeTextView } from "./safe-text-view";

type LinkChoice = "assumption" | "attempt" | "evidence" | "competing";

const linkChoiceItems = [
  { value: "assumption", label: "Assumption (depends on this)" },
  { value: "attempt", label: "Attempt (depends on this)" },
  { value: "evidence", label: "Evidence (depends on this)" },
  { value: "competing", label: "Other explanation (contradicts this)" },
];

type Fact = { label: string; value: ReactNode; wide?: boolean };
type DetailList = { label: string; icon: ReactNode; items: string[] };

const OUTCOME_BADGES: Record<string, { tone: StatusTone; icon: StatusIcon }> = {
  succeeded: { tone: "success", icon: "check" },
  passed: { tone: "success", icon: "check" },
  failed: { tone: "danger", icon: "x" },
  inconclusive: { tone: "warning", icon: "alert" },
  not_run: { tone: "neutral", icon: "clock" },
};

function outcomeBadge(outcome: string): ReactNode {
  const badge = OUTCOME_BADGES[outcome];
  return badge === undefined ? (
    outcome
  ) : (
    <StatusBadge tone={badge.tone} icon={badge.icon}>
      {outcome.replaceAll("_", " ")}
    </StatusBadge>
  );
}

function kindDetails(content: RecordRevision["content"]): {
  facts: Fact[];
  lists: DetailList[];
} {
  const facts: Fact[] = [];
  const lists: DetailList[] = [];
  const text = (label: string, value: string | undefined) => {
    if (value) facts.push({ label, value, wide: true });
  };
  const list = (label: string, icon: ReactNode, items?: string[]) => {
    if (items !== undefined && items.length > 0) {
      lists.push({ label, icon, items });
    }
  };
  if (content.details === undefined) return { facts, lists };
  switch (content.kind) {
    case "question":
      list("Answer criteria", <TargetIcon />, content.details.answerCriteria);
      break;
    case "assumption":
      text("What this covers", content.details.scope);
      list(
        "What would prove this wrong",
        <XIcon />,
        content.details.falsifiedBy,
      );
      break;
    case "attempt":
      facts.push({
        label: "Outcome",
        value: outcomeBadge(content.details.outcome),
      });
      text("Procedure", content.details.procedure);
      list("Observations", <EvidenceIcon />, content.details.observations);
      break;
    case "evidence":
      facts.push({
        label: "Type of evidence",
        value: (
          <StatusBadge>
            {content.details.basis.replaceAll("_", " ")}
          </StatusBadge>
        ),
      });
      text("Procedure", content.details.procedure);
      list("Limitations", <AlertIcon />, content.details.limitations);
      break;
    case "result":
      text("What this covers", content.details.scope);
      list(
        "What is still uncertain",
        <AlertIcon />,
        content.details.uncertainty,
      );
      break;
    case "gap":
      list("Answered when", <TargetIcon />, content.details.resolvedWhen);
      break;
    case "proposal":
      text("Test", content.details.test);
      text("Cost estimate", content.details.costEstimate);
      break;
    case "method":
      list("Inputs", <ArrowInIcon />, content.details.inputs);
      list("What stays the same", <ShieldIcon />, content.details.preserves);
      list("Assumptions", <AssumptionIcon />, content.details.assumptions);
      list("Fails when", <AlertIcon />, content.details.failsWhen);
      break;
    case "tool":
      facts.push({ label: "Version number", value: content.details.version });
      text("Specification", content.details.specification);
      text("Check", content.details.check);
      list("Inputs", <ArrowInIcon />, content.details.inputs);
      list("Outputs", <ArrowOutIcon />, content.details.outputs);
      list("Limitations", <AlertIcon />, content.details.limitations);
      break;
    case "review":
      facts.push(
        {
          label: "Check outcome",
          value: outcomeBadge(content.details.checkOutcome),
        },
        {
          label: "Answers the question",
          value: content.details.addressesQuestion,
        },
      );
      list(
        "What is still uncertain",
        <AlertIcon />,
        content.details.uncertainty,
      );
      break;
  }
  return { facts, lists };
}

/** The fields that only this kind of record has, after the body. */
export function KindDetails({ revision }: { revision: RecordRevision }) {
  const { facts, lists } = kindDetails(revision.content);
  return (
    <>
      {facts.length > 0 ? (
        <dl className="def-grid record-facts">
          {facts.map((fact) => (
            <div
              className={fact.wide ? "def-wide" : undefined}
              key={fact.label}
            >
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {lists.map((list) => (
        <Section
          count={list.items.length}
          icon={list.icon}
          key={list.label}
          title={list.label}
        >
          <ul className="detail-list">
            {list.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </Section>
      ))}
    </>
  );
}

export function RecordMeta({
  revision,
  children,
}: {
  revision: RecordRevision;
  children?: ReactNode;
}) {
  return (
    <MetaRow>
      <KindBadge kind={revision.content.kind} />
      {revision.contributors.map((contributor) => (
        <Person
          agent={contributor.type === "agent"}
          key={`${contributor.actor.originId}-${contributor.actor.actorId}`}
          name={contributor.displayName}
        />
      ))}
      <MetaItem icon={<ClockIcon />}>
        <DateTime value={revision.createdAt} />
      </MetaItem>
      <MetaItem icon={<TagIcon />} label="Reuse terms">
        {reuseLabel(revision.reuseTerms)}
      </MetaItem>
      <VisibilityBadge visibility={revision.visibility} />
      <MetaItem icon={<HistoryIcon />}>
        Version{" "}
        <Mono title={revision.ref.revisionId}>
          {shortId(revision.ref.revisionId)}
        </Mono>
      </MetaItem>
      {children}
    </MetaRow>
  );
}

/** Sources and attachments, for the side column. */
export function RecordFiles({
  revision,
  attachments,
}: {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
}) {
  const { sources, note } = revision.provenance;
  return (
    <>
      <Section
        count={sources.length}
        icon={<BookIcon />}
        label="Sources and citations"
        title="Sources & Citations"
      >
        <SourcesList revision={revision} />
        {note ? (
          <p className="aside-text">
            <span className="muted">Where this came from: </span>
            {note}
          </p>
        ) : null}
      </Section>
      <Section
        count={attachments.length}
        icon={<PaperclipIcon />}
        label="Attachments"
        title="Attachments"
      >
        <AttachmentsList revision={revision} attachments={attachments} />
      </Section>
    </>
  );
}

function SourcesList({ revision }: { revision: RecordRevision }) {
  if (revision.provenance.sources.length === 0) {
    return <p className="muted">No sources cited.</p>;
  }
  const seen = new Map<string, number>();
  return (
    <ol className="plain-list aside-list">
      {revision.provenance.sources.map((source) => {
        const { retrieval } = source;
        const restricted = retrieval === undefined || retrieval.sha256 === null;
        const count = seen.get(source.citation) ?? 0;
        seen.set(source.citation, count + 1);
        const sourceKey =
          count === 0 ? source.citation : `${source.citation}-${count}`;
        return (
          <li key={sourceKey}>
            <p>{source.citation}</p>
            <MetaRow>
              {retrieval !== undefined && isSafeHttpUrl(retrieval.url) ? (
                <a
                  className="text-link"
                  href={retrieval.url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  Source
                  <ExternalIcon size={12} />
                </a>
              ) : null}
              {restricted ? (
                <StatusBadge>Restricted, not copied</StatusBadge>
              ) : retrieval?.sha256 ? (
                <span>
                  copy{" "}
                  <Mono title={retrieval.sha256}>
                    {shortSha(retrieval.sha256)}
                  </Mono>
                </span>
              ) : null}
              {retrieval !== undefined ? (
                <span>
                  retrieved <DateTime value={retrieval.retrievedAt} />
                </span>
              ) : null}
            </MetaRow>
          </li>
        );
      })}
    </ol>
  );
}

function AttachmentsList({
  revision,
  attachments,
}: {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
}) {
  if (attachments.length === 0) {
    return <p className="muted">No attachments.</p>;
  }
  return (
    <ul className="plain-list aside-list">
      {attachments.map((attachment) => (
        <li key={attachment.sha256}>
          <a
            className="text-link"
            href={attachmentDownloadUrl(revision.ref, attachment.name)}
          >
            <DownloadIcon size={14} />
            {attachment.name}
          </a>
          <MetaRow>
            <span>{formatBytes(attachment.sizeBytes)}</span>
            <Mono title={attachment.sha256}>{shortSha(attachment.sha256)}</Mono>
          </MetaRow>
        </li>
      ))}
    </ul>
  );
}

type LinkGroup = {
  id: string;
  label: string;
  kind: string;
  links: RecordLink[];
};

const LINK_GROUPS = [
  { id: "linked-assumptions", label: "Assumptions", kind: "assumption" },
  { id: "linked-attempts", label: "Attempts", kind: "attempt" },
  { id: "linked-evidence", label: "Evidence", kind: "evidence" },
  {
    id: "linked-competing",
    label: "Other explanations",
    kind: "competing",
  },
  { id: "linked-other", label: "Other links", kind: "link" },
];

function linkGroupKind(link: RecordLink): string {
  if (link.relation === "contradicts") return "competing";
  const { kind } = link.peerSummary;
  return LINK_GROUPS.some((group) => group.kind === kind) ? kind : "link";
}

function groupLinks(links: RecordLink[]): LinkGroup[] {
  return LINK_GROUPS.map((group) => ({
    ...group,
    links: links.filter((link) => linkGroupKind(link) === group.kind),
  })).filter((group) => group.links.length > 0);
}

/** A map and counts of the linked records, then one list per group. */
export function LinksGroups({
  kind,
  outgoing,
  incoming,
}: {
  kind: RecordKind;
  outgoing: RecordLink[];
  incoming: RecordLink[];
}) {
  const links = [...outgoing, ...incoming];
  const groups = groupLinks(links);
  if (groups.length === 0) {
    return <EmptyState icon={<LinkIcon />}>No linked records.</EmptyState>;
  }
  const competing = links.filter((link) => link.relation === "contradicts");
  return (
    <>
      <div className="relation-summary">
        <RelationMap
          groups={groups.map(({ links: items, ...group }) => ({
            ...group,
            count: items.length,
          }))}
          kind={kind}
        />
        <StatRow>
          <StatTile icon={<LinkIcon />} label="Linked" value={links.length} />
          <StatTile
            icon={<ArrowInIcon />}
            label="Links to this"
            value={incoming.length}
          />
          <StatTile
            icon={<ArrowOutIcon />}
            label="Links from this"
            value={outgoing.length}
          />
          <StatTile
            icon={<BranchIcon />}
            label="Contradicting"
            tone={competing.length > 0 ? "danger" : "neutral"}
            value={competing.length}
          />
        </StatRow>
      </div>
      {groups.map((group) => (
        <Section
          count={group.links.length}
          icon={<KindIcon kind={group.kind} size={24} />}
          id={group.id}
          key={group.id}
          level={3}
          title={group.label}
        >
          <ul className="plain-list record-list">
            {group.links.map((link) => (
              <li
                className="item-row"
                key={`${link.from.revisionId}-${link.to.revisionId}-${link.relation}`}
              >
                <KindIcon kind={link.peerSummary.kind} />
                <div>
                  <Link
                    className="item-title"
                    href={`/projects/${encodeURIComponent(link.peerSummary.projectId)}/records/${encodeURIComponent(link.peerSummary.ref.recordId)}`}
                  >
                    {link.peerSummary.title}
                  </Link>
                  <p className="muted">{kindLabel(link.peerSummary.kind)}</p>
                </div>
                <span className="badge">
                  {incoming.includes(link) ? (
                    <ArrowInIcon size={12} />
                  ) : (
                    <ArrowOutIcon size={12} />
                  )}
                  <span className="sr-only">
                    {incoming.includes(link)
                      ? "Links to this: "
                      : "Links from this: "}
                  </span>
                  {relationLabel(link.relation)}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </>
  );
}

function RevisionTimeline({
  projectId,
  recordId,
  currentRevisionId,
  revisions,
}: {
  projectId: string;
  recordId: string;
  currentRevisionId: string;
  revisions: RecordRevision[];
}) {
  return (
    <Timeline aria-label="Versions" loop={false}>
      {revisions.map((item) => {
        const { revisionId } = item.ref;
        const current = revisionId === currentRevisionId;
        return (
          <TimelineItem
            key={revisionId}
            status={current ? "current" : "complete"}
            value={revisionId}
          >
            <TimelineMarker />
            <TimelineConnector />
            <TimelineTitle>
              <Link
                href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}/revisions/${encodeURIComponent(revisionId)}`}
              >
                {item.content.title}
              </Link>
            </TimelineTitle>
            <TimelineTime dateTime={item.createdAt}>
              {formatDateTime(item.createdAt)}
            </TimelineTime>
            <TimelineDescription>
              by {contributorsLabel(item)} ·{" "}
              <Mono title={revisionId}>{shortId(revisionId)}</Mono>
            </TimelineDescription>
            {current ? (
              <div>
                <StatusBadge icon="check" tone="success">
                  Current version
                </StatusBadge>
              </div>
            ) : null}
          </TimelineItem>
        );
      })}
    </Timeline>
  );
}

function linkChoiceToKind(choice: LinkChoice) {
  if (choice === "competing") return "result" as const;
  return choice;
}

function linkChoiceToRelation(choice: LinkChoice) {
  return choice === "competing" ? "contradicts" : ("depends_on" as const);
}

type FlowStepState = "complete" | "current" | "danger" | "upcoming";

function QuestionFlowStrip({
  projectId,
  recordId,
  revisionCount,
  linkCount,
  summary,
}: {
  projectId: string;
  recordId: string;
  revisionCount: number;
  linkCount: number;
  summary: QuestionSummary | null;
}) {
  const workCount = Math.max(
    linkCount,
    (summary?.failedAttempts.length ?? 0) +
      (summary?.strongestSupport.length ?? 0) +
      (summary?.competingAnswers.length ?? 0),
  );
  const needsRecheck =
    (summary?.pendingCorrectionCount ?? 0) > 0 ||
    (summary?.competingAnswers.some((item) => item.pendingRecheck) ?? false);
  const accepted =
    summary?.competingAnswers.some((item) => item.state === "accepted") ??
    false;
  const underReview =
    summary?.competingAnswers.some((item) => item.state === "under-review") ??
    false;

  const steps: {
    num: string;
    label: string;
    detail: string;
    state: FlowStepState;
    href?: string;
  }[] = [
    {
      num: "1",
      label: "Question",
      detail: `${revisionCount} ${revisionCount === 1 ? "version" : "versions"}`,
      state: "complete",
    },
    {
      num: "2",
      label: "Work & attempts",
      detail: workCount > 0 ? `${workCount} linked` : "None yet",
      state: workCount > 0 ? "complete" : "current",
      href: "/work",
    },
    {
      num: "3",
      label: "Independent review",
      detail: needsRecheck
        ? "Needs recheck"
        : accepted
          ? "Approved"
          : underReview
            ? "In review"
            : "Pending",
      state: needsRecheck
        ? "danger"
        : accepted
          ? "complete"
          : workCount > 0
            ? "current"
            : "upcoming",
      href: "/reviews",
    },
    {
      num: "4",
      label: "Conclusion",
      detail: needsRecheck ? "Flagged" : accepted ? "Answered" : "Open",
      state: needsRecheck
        ? "danger"
        : accepted
          ? "complete"
          : underReview
            ? "current"
            : "upcoming",
      href: `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(recordId)}/summary`,
    },
  ];

  return (
    <ol aria-label="Research progress" className="flow-strip">
      {steps.map((step) => {
        const inner = (
          <>
            <span className="flow-step-num">{step.num}</span>
            <span className="flow-step-body">
              <span className="flow-step-label">{step.label}</span>
              <span className="flow-step-detail">{step.detail}</span>
            </span>
          </>
        );
        return (
          <li className="flow-step" data-state={step.state} key={step.num}>
            {step.href ? (
              <Link className="flow-step-link" href={step.href}>
                {inner}
              </Link>
            ) : (
              <div className="flow-step-link">{inner}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function RecordDetailView({
  projectId,
  recordId,
}: {
  projectId: string;
  recordId: string;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<RecordDetail | null>(null);
  const [revisions, setRevisions] = useState<RecordRevision[] | null>(null);
  const [summary, setSummary] = useState<QuestionSummary | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [projectTitle, setProjectTitle] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRevise, setShowRevise] = useState(false);
  const [showAddLinked, setShowAddLinked] = useState(false);
  const [linkChoice, setLinkChoice] = useState<LinkChoice>("assumption");

  const load = useCallback(async () => {
    const [recordResult, revisionsResult, projectResult] =
      await Promise.allSettled([
        getRecord(recordId),
        listRevisions(recordId),
        getProject(projectId),
      ]);
    if (recordResult.status === "fulfilled") {
      const rec = recordResult.value.record;
      setDetail(rec);
      if (rec.revision.content.kind === "question") {
        getQuestionSummary(recordId)
          .then(({ summary: loaded }) => setSummary(loaded))
          .catch(() => setSummary(null));
      } else {
        setSummary(null);
      }
    } else {
      throw recordResult.reason;
    }
    if (revisionsResult.status === "fulfilled") {
      setRevisions(revisionsResult.value.revisions);
    }
    if (projectResult.status === "fulfilled") {
      setRole(projectResult.value.currentRole);
      setProjectTitle(projectResult.value.project.title);
    }
  }, [projectId, recordId]);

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

  if (loading) {
    return <p>Loading…</p>;
  }

  if (detail === null) {
    return (
      <>
        {error ? (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        ) : (
          <EmptyState>Record not found.</EmptyState>
        )}
        <p>
          <Link href={`/projects/${encodeURIComponent(projectId)}`}>
            Project home
          </Link>
        </p>
      </>
    );
  }

  const { revision } = detail;
  const editable = canEdit(role);
  const sortedRevisions =
    revisions !== null
      ? [...revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : [];

  const firstRevision = sortedRevisions.at(-1);
  const linkCount = detail.outgoingLinks.length + detail.incomingLinks.length;

  return (
    <>
      <PageHeader
        actions={
          <>
            {editable ? (
              revision.content.kind === "question" ? (
                <>
                  <Button
                    data-variant={showAddLinked ? undefined : "solid"}
                    onClick={() => setShowAddLinked((v) => !v)}
                    type="button"
                  >
                    <PlusIcon />
                    {showAddLinked ? "Close linked record form" : "Add work"}
                  </Button>
                  <Button
                    onClick={() => setShowRevise((v) => !v)}
                    type="button"
                  >
                    <PencilIcon />
                    {showRevise ? "Close editor" : "Edit"}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    data-variant={showRevise ? undefined : "solid"}
                    onClick={() => setShowRevise((v) => !v)}
                    type="button"
                  >
                    <PencilIcon />
                    {showRevise ? "Close editor" : "Edit"}
                  </Button>
                  <Button
                    onClick={() => setShowAddLinked((v) => !v)}
                    type="button"
                  >
                    <PlusIcon />
                    {showAddLinked
                      ? "Close linked record form"
                      : "Add linked record"}
                  </Button>
                </>
              )
            ) : null}
            <IconButton
              href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}/revisions/${encodeURIComponent(revision.ref.revisionId)}`}
              label="Link to this version"
            >
              <LinkIcon />
            </IconButton>
          </>
        }
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          {
            label: projectTitle ?? "Project home",
            href: `/projects/${encodeURIComponent(projectId)}`,
          },
        ]}
        icon={<KindIcon kind={revision.content.kind} size={40} />}
        meta={<RecordMeta revision={revision} />}
        title={revision.content.title}
        variant="record"
      />
      {revision.content.kind === "question" ? (
        <QuestionFlowStrip
          linkCount={linkCount}
          projectId={projectId}
          recordId={recordId}
          revisionCount={detail.revisionCount}
          summary={summary}
        />
      ) : null}
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      {editable && showRevise ? (
        <section className="card" aria-label="Edit record">
          <h2>Edit</h2>
          <RecordEditor
            mode="revise"
            projectId={projectId}
            record={revision}
            initialAttachments={detail.attachments}
            onCancel={() => setShowRevise(false)}
            onSaved={() => {
              setShowRevise(false);
              void load();
            }}
          />
        </section>
      ) : null}
      {editable && showAddLinked ? (
        <section
          className="card"
          aria-label={
            revision.content.kind === "question"
              ? "Add work"
              : "Add linked record"
          }
        >
          <h2>
            {revision.content.kind === "question"
              ? "Add work"
              : "Add linked record"}
          </h2>
          <Field>
            <FieldLabel>Link type</FieldLabel>
            <Select
              items={linkChoiceItems}
              value={linkChoice}
              onValueChange={(value) => {
                if (
                  value === "assumption" ||
                  value === "attempt" ||
                  value === "evidence" ||
                  value === "competing"
                ) {
                  setLinkChoice(value);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {linkChoiceItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <RecordEditor
            key={linkChoice}
            mode="create"
            projectId={projectId}
            initialKind={linkChoiceToKind(linkChoice)}
            linkTo={{
              ref: revision.ref,
              relation: linkChoiceToRelation(linkChoice),
            }}
            onCancel={() => setShowAddLinked(false)}
            onCreated={(ref) => {
              setShowAddLinked(false);
              router.push(
                `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}`,
              );
            }}
          />
        </section>
      ) : null}

      <div className="split record-split">
        <div className="flow">
          <section aria-label="Record body">
            <SafeTextView text={revision.content.body} />
          </section>
          <KindDetails revision={revision} />
          <Section
            count={linkCount}
            icon={<LinkIcon />}
            label="Related research"
            title="Related research"
          >
            <LinksGroups
              incoming={detail.incomingLinks}
              kind={revision.content.kind}
              outgoing={detail.outgoingLinks}
            />
          </Section>
        </div>

        <aside className="aside-panel" aria-label="About this record">
          <Section icon={<InfoIcon />} title="Details">
            <dl className="def-grid">
              <div>
                <dt>Versions</dt>
                <dd className="num">{detail.revisionCount}</dd>
              </div>
              <div>
                <dt>Record</dt>
                <dd>
                  <Mono title={revision.ref.recordId}>
                    {shortId(revision.ref.recordId)}
                  </Mono>
                </dd>
              </div>
              {firstRevision !== undefined &&
              sortedRevisions.length === detail.revisionCount ? (
                <div className="def-wide">
                  <dt>Created</dt>
                  <dd>
                    <DateTime value={firstRevision.createdAt} />
                  </dd>
                </div>
              ) : null}
            </dl>
          </Section>
          <RecordFiles attachments={detail.attachments} revision={revision} />
          <Section
            count={detail.revisionCount}
            icon={<HistoryIcon />}
            label="Version history"
            title="Version history"
          >
            {sortedRevisions.length === 0 ? (
              <p className="muted">No version history available.</p>
            ) : (
              <RevisionTimeline
                currentRevisionId={revision.ref.revisionId}
                projectId={projectId}
                recordId={recordId}
                revisions={sortedRevisions}
              />
            )}
          </Section>
        </aside>
      </div>
    </>
  );
}
