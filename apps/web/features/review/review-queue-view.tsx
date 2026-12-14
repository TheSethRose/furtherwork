"use client";

import type { RevisionRef } from "@furtherwork/contracts";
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
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import Link from "next/link";
import type { FormEvent } from "react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  BookIcon,
  BranchIcon,
  ChevronRightIcon,
  ClockIcon,
  FlagIcon,
  PlayIcon,
  PlusIcon,
  ProjectsIcon,
  ResultIcon,
  ReviewsIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Count, Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import type { VisibleProject } from "../account/api";
import { errorMessage, listProjects } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import type {
  ConclusionAction,
  DuplicateSourceCandidate,
  ProjectConclusion,
  ReviewQueueItem,
  ReviewState,
  SubjectSummary,
} from "./api";
import {
  conclusionActionLabel,
  conclusionStatusLabel,
  createConclusion,
  findDuplicateSourceCandidates,
  listProjectConclusions,
  listReviewQueue,
  newOperationId,
  requestReview,
  resolveSourceDuplicate,
  reviewStatusLabel,
  revisionPath,
  shortId,
  transitionConclusionState,
} from "./api";
import {
  ActorId,
  ReportBadges,
  ReviewFlags,
  ReviewStateBadge,
} from "./review-detail-view";
import "./review.css";

type StateFilter = ReviewState | "pending";

type Filters = {
  projectId: string;
  expertise: string;
  state: StateFilter;
  onlyOverdue: boolean;
  conflictFree: boolean;
  limit: string;
};

const defaultFilters: Filters = {
  projectId: "",
  expertise: "",
  state: "pending",
  onlyOverdue: false,
  conflictFree: false,
  limit: "50",
};

const stateFilters = [
  { value: "pending", label: "Needs a decision" },
  { value: "requested", label: "Requested" },
  { value: "in-progress", label: "In progress" },
  { value: "approved", label: "Approved" },
  { value: "changes-requested", label: "Changes requested" },
  { value: "rejected", label: "Rejected" },
  { value: "withdrawn", label: "Withdrawn" },
];

const limitItems = [
  { value: "25", label: "25" },
  { value: "50", label: "50" },
  { value: "100", label: "100" },
];

const dispositionItems = [
  { value: "confirmed_duplicate", label: "Same source" },
  { value: "distinct_evidence", label: "Different evidence" },
];

function numberOrUndefined(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function refKey(ref: RevisionRef): string {
  return `${ref.originId}/${ref.recordId}/${ref.revisionId}`;
}

function parseRefKey(key: string): RevisionRef | null {
  const parts = key.split("/");
  if (parts.length !== 3) return null;
  const [originId, recordId, revisionId] = parts as [string, string, string];
  return { originId, recordId, revisionId };
}

function timestampOrUndefined(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function recordLabel(record: RecordSummary): string {
  return `${record.kind} · ${record.title} · ${shortId(record.ref.revisionId)}`;
}

/** Only the actions the contracts allow from this state. */
function conclusionActions(
  state: ProjectConclusion["state"],
): ConclusionAction[] {
  switch (state) {
    case "draft":
    case "rejected":
      return ["submit-for-review", "withdraw"];
    case "under-review":
      return ["accept", "reject", "withdraw"];
    case "accepted":
      return ["supersede", "withdraw"];
    case "withdrawn":
    case "superseded":
    case "pending-recheck":
      return [];
  }
}

function conclusionBadge(conclusion: ProjectConclusion): {
  tone: StatusTone;
  icon?: StatusIcon;
} {
  switch (conclusion.state) {
    case "accepted":
      return conclusion.reviewStatus === "approved"
        ? { tone: "success", icon: "check" }
        : { tone: "warning", icon: "alert" };
    case "under-review":
      return { tone: "info", icon: "clock" };
    case "pending-recheck":
      return { tone: "warning", icon: "alert" };
    case "rejected":
    case "withdrawn":
      return { tone: "danger", icon: "x" };
    case "draft":
    case "superseded":
      return { tone: "neutral" };
  }
}

/** One reviewed revision: its kind and title, its badges, then its facts. */
function SubjectRow({
  projectId,
  subject,
  badges,
  facts,
  children,
}: {
  projectId: string;
  subject: SubjectSummary;
  badges: ReactNode;
  facts: { label: string; value: ReactNode }[];
  children?: ReactNode;
}) {
  return (
    <li className="review-row">
      <KindIcon kind={subject.kind} />
      <div>
        <div className="review-row-head">
          <div className="review-row-title">
            <Link
              className="item-title"
              href={revisionPath(projectId, subject.ref)}
            >
              {subject.title}
            </Link>
            <p className="muted">
              {subject.kind} · version{" "}
              <Mono title={subject.ref.revisionId}>
                {shortId(subject.ref.revisionId)}
              </Mono>
              {subject.isCurrent ? "" : " · older version"}
            </p>
          </div>
          <div className="review-badges">{badges}</div>
        </div>
        <dl className="review-facts">
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
        {children}
      </div>
    </li>
  );
}

export function ReviewQueueView() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [items, setItems] = useState<ReviewQueueItem[]>([]);
  const [filters, setFilters] = useState<Filters>(defaultFilters);
  const [applied, setApplied] = useState<Filters>(defaultFilters);

  const [scopeProject, setScopeProject] = useState("");
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [conclusions, setConclusions] = useState<ProjectConclusion[]>([]);
  const [candidates, setCandidates] = useState<DuplicateSourceCandidate[]>([]);

  const [requestSubject, setRequestSubject] = useState("");
  const [requestTask, setRequestTask] = useState("");
  const [requestExpertise, setRequestExpertise] = useState("");
  const [requestDue, setRequestDue] = useState("");
  const [requestOp, setRequestOp] = useState(newOperationId);

  const [conclusionSubject, setConclusionSubject] = useState("");
  const [conclusionQuestion, setConclusionQuestion] = useState("");
  const [conclusionOp, setConclusionOp] = useState(newOperationId);

  const [moveConclusion, setMoveConclusion] = useState("");
  const [moveAction, setMoveAction] = useState("");
  const [moveReview, setMoveReview] = useState("");
  const [moveReplacement, setMoveReplacement] = useState("");
  const [moveOp, setMoveOp] = useState(newOperationId);

  const [resolveKey, setResolveKey] = useState<string | null>(null);
  const [resolveA, setResolveA] = useState("");
  const [resolveB, setResolveB] = useState("");
  const [resolveDisposition, setResolveDisposition] = useState(
    "confirmed_duplicate",
  );
  const [resolveNote, setResolveNote] = useState("");
  const [resolveOp, setResolveOp] = useState(newOperationId);

  const loadReviews = useCallback(async (next: Filters) => {
    const result = await listReviewQueue({
      projectId: next.projectId,
      expertise: next.expertise.trim(),
      state: next.state === "pending" ? undefined : next.state,
      onlyOverdue: next.onlyOverdue,
      conflictFree: next.conflictFree,
      limit: numberOrUndefined(next.limit),
    });
    setItems(result.items);
  }, []);

  const loadScope = useCallback(async (projectId: string) => {
    if (projectId === "") {
      setRecords([]);
      setConclusions([]);
      setCandidates([]);
      return;
    }
    const [recordList, conclusionList, candidateList] = await Promise.all([
      listRecords(projectId, undefined, 100),
      listProjectConclusions(projectId),
      findDuplicateSourceCandidates(projectId),
    ]);
    setRecords(recordList.records);
    setConclusions(conclusionList.conclusions);
    setCandidates(candidateList.candidates);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadReviews(applied);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applied, loadReviews]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await listProjects();
        if (cancelled) return;
        setProjects(result.projects);
        setScopeProject((current) =>
          current === "" ? (result.projects[0]?.id ?? "") : current,
        );
      } catch {
        // Anonymous visitors read the public queue without a project list.
        if (!cancelled) setProjects([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadScope(scopeProject);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scopeProject, loadScope]);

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

  function patchFilters(patch: Partial<Filters>) {
    setFilters((current) => ({ ...current, ...patch }));
  }

  function onApplyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApplied(filters);
  }

  function onRequestReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const subjectRef = parseRefKey(requestSubject);
    if (scopeProject === "" || subjectRef === null) {
      setError("Choose a project and the exact version to review.");
      return;
    }
    const dueAt = timestampOrUndefined(requestDue);
    void run(async () => {
      await requestReview(scopeProject, {
        operationId: requestOp,
        subjectRef,
        ...(requestTask.trim() === "" ? {} : { taskId: requestTask.trim() }),
        ...(requestExpertise.trim() === ""
          ? {}
          : { expertise: requestExpertise.trim() }),
        ...(dueAt === undefined ? {} : { dueAt }),
      });
      setRequestOp(newOperationId());
      setRequestSubject("");
      setRequestTask("");
      setRequestExpertise("");
      setRequestDue("");
      setNotice("Review requested.");
      await loadReviews(applied);
    });
  }

  function onCreateConclusion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const subjectRef = parseRefKey(conclusionSubject);
    if (scopeProject === "" || subjectRef === null) {
      setError("Choose a project and the version this conclusion is about.");
      return;
    }
    const questionRef =
      conclusionQuestion === "" ? null : parseRefKey(conclusionQuestion);
    if (conclusionQuestion !== "" && questionRef === null) {
      setError("Choose a question or leave it empty.");
      return;
    }
    void run(async () => {
      await createConclusion(scopeProject, {
        operationId: conclusionOp,
        subjectRef,
        ...(questionRef === null ? {} : { questionRef }),
      });
      setConclusionOp(newOperationId());
      setConclusionSubject("");
      setConclusionQuestion("");
      setNotice("Conclusion saved as a draft. Nobody has reviewed it yet.");
      await loadScope(scopeProject);
    });
  }

  function onMoveConclusion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = conclusions.find(
      (conclusion) => conclusion.conclusionId === moveConclusion,
    );
    if (target === undefined || moveAction === "") {
      setError("Choose a conclusion and an action.");
      return;
    }
    void run(async () => {
      await transitionConclusionState(target.conclusionId, {
        operationId: moveOp,
        action: moveAction as ConclusionAction,
        ...(moveAction === "accept" && moveReview !== ""
          ? { reviewId: moveReview }
          : {}),
        ...(moveAction === "supersede" && moveReplacement !== ""
          ? { replacementConclusionId: moveReplacement }
          : {}),
      });
      setMoveOp(newOperationId());
      setMoveConclusion("");
      setMoveAction("");
      setMoveReview("");
      setMoveReplacement("");
      setNotice("Conclusion updated.");
      await loadScope(scopeProject);
    });
  }

  function onResolveSource(
    event: FormEvent<HTMLFormElement>,
    candidate: DuplicateSourceCandidate,
  ) {
    event.preventDefault();
    const revisionARef = parseRefKey(resolveA);
    const revisionBRef = parseRefKey(resolveB);
    if (revisionARef === null || revisionBRef === null) {
      setError("Choose both versions before deciding.");
      return;
    }
    if (revisionARef.revisionId === revisionBRef.revisionId) {
      setError("Choose two different versions.");
      return;
    }
    void run(async () => {
      await resolveSourceDuplicate(scopeProject, {
        operationId: resolveOp,
        normalizedSourceKey: candidate.normalizedSourceKey,
        revisionARef,
        revisionBRef,
        disposition: resolveDisposition as
          | "confirmed_duplicate"
          | "distinct_evidence",
        ...(resolveNote.trim() === "" ? {} : { note: resolveNote.trim() }),
      });
      setResolveOp(newOperationId());
      setResolveKey(null);
      setResolveA("");
      setResolveB("");
      setResolveNote("");
      setNotice("Duplicate source decision saved.");
      await loadScope(scopeProject);
    });
  }

  const projectItems = [
    { value: "", label: "All projects you can see" },
    ...projects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const scopeItems = projects.map((project) => ({
    value: project.id,
    label: project.title,
  }));
  const recordItems = records.map((record) => ({
    value: refKey(record.ref),
    label: recordLabel(record),
  }));
  const questionItems = records
    .filter((record) => record.kind === "question")
    .map((record) => ({
      value: refKey(record.ref),
      label: recordLabel(record),
    }));
  const selectedConclusion =
    conclusions.find(
      (conclusion) => conclusion.conclusionId === moveConclusion,
    ) ?? null;
  const actionItems = (
    selectedConclusion ? conclusionActions(selectedConclusion.state) : []
  ).map((action) => ({ value: action, label: conclusionActionLabel(action) }));
  const approvedReviewItems = (selectedConclusion?.reviews ?? [])
    .filter((review) => review.state === "approved")
    .map((review) => ({
      value: review.reviewId,
      label: `Approved review · ${shortId(review.reviewId)}`,
    }));
  const replacementItems = conclusions
    .filter(
      (conclusion) =>
        conclusion.conclusionId !== moveConclusion &&
        !["rejected", "withdrawn", "superseded"].includes(conclusion.state),
    )
    .map((conclusion) => ({
      value: conclusion.conclusionId,
      label: `${conclusionStatusLabel(conclusion.state, conclusion.reviewStatus)} · ${conclusion.subject.title}`,
    }));
  const conclusionItems = conclusions.map((conclusion) => ({
    value: conclusion.conclusionId,
    label: `${conclusionStatusLabel(conclusion.state, conclusion.reviewStatus)} · ${conclusion.subject.title}`,
  }));

  if (loading) return <p>Loading…</p>;

  const scopeTitle = projects.find(
    (project) => project.id === scopeProject,
  )?.title;
  const scopeMeta =
    scopeTitle === undefined ? null : (
      <MetaItem icon={<ProjectsIcon />}>{scopeTitle}</MetaItem>
    );
  const inProgress = items.filter((item) => item.state === "in-progress");
  const needsDecision = items.filter(
    (item) => item.state === "requested" || item.state === "in-progress",
  );
  const overdue = items.filter((item) => item.isOverdue);
  const openDissents = items.reduce(
    (total, item) => total + item.openDissentCount,
    0,
  );

  return (
    <>
      <PageHeader icon={<KindIcon kind="review" size={40} />} title="Reviews" />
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
        <Tabs defaultValue="queue">
          <TabsList aria-label="Review work">
            <TabsTab value="queue">
              <ReviewsIcon />
              Queue
              <Count value={items.length} />
            </TabsTab>
            <TabsTab value="conclusions">
              <ResultIcon />
              Conclusions
              <Count value={conclusions.length} />
            </TabsTab>
            <TabsTab value="sources">
              <BookIcon />
              Possible duplicates
              <Count value={candidates.length} />
            </TabsTab>
          </TabsList>

          <TabsPanel value="queue">
            <div className="flow">
              <section aria-label="Review filters">
                <h2 className="sr-only">Filters</h2>
                <form
                  className="filter-bar review-filters"
                  onSubmit={onApplyFilters}
                >
                  <Field>
                    <FieldLabel>Project</FieldLabel>
                    <Select
                      items={projectItems}
                      value={filters.projectId}
                      onValueChange={(value) =>
                        patchFilters({ projectId: value ?? "" })
                      }
                    >
                      <SelectTrigger aria-label="Project">
                        <SelectValue placeholder="All projects you can see" />
                      </SelectTrigger>
                      <SelectContent>
                        {projectItems.map((item) => (
                          <SelectItem
                            key={item.value || "any"}
                            value={item.value}
                          >
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Expertise</FieldLabel>
                    <Input
                      name="expertise"
                      value={filters.expertise}
                      onValueChange={(value) =>
                        patchFilters({ expertise: value })
                      }
                    />
                  </Field>
                  <Field>
                    <FieldLabel>State</FieldLabel>
                    <Select
                      items={stateFilters}
                      value={filters.state}
                      onValueChange={(value) =>
                        patchFilters({
                          state: (value ?? "pending") as StateFilter,
                        })
                      }
                    >
                      <SelectTrigger aria-label="State">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {stateFilters.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Results to show</FieldLabel>
                    <Select
                      items={limitItems}
                      value={filters.limit}
                      onValueChange={(value) =>
                        patchFilters({ limit: value ?? "50" })
                      }
                    >
                      <SelectTrigger aria-label="Results to show">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {limitItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Only overdue</FieldLabel>
                    <Switch
                      checked={filters.onlyOverdue}
                      onCheckedChange={(checked) =>
                        patchFilters({ onlyOverdue: checked === true })
                      }
                    >
                      <SwitchThumb />
                    </Switch>
                  </Field>
                  <Field className="review-filter-wide">
                    <FieldLabel>Only reviews I can decide on my own</FieldLabel>
                    <Switch
                      checked={filters.conflictFree}
                      onCheckedChange={(checked) =>
                        patchFilters({ conflictFree: checked === true })
                      }
                    >
                      <SwitchThumb />
                    </Switch>
                  </Field>
                  <div className="filter-actions">
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Apply filters
                    </Button>
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setFilters(defaultFilters);
                        setApplied(defaultFilters);
                      }}
                    >
                      Clear
                    </Button>
                  </div>
                </form>
              </section>
              <StatRow>
                <StatTile
                  icon={<ClockIcon />}
                  label="Needs a decision"
                  tone={needsDecision.length > 0 ? "info" : "neutral"}
                  value={needsDecision.length}
                />
                <StatTile
                  icon={<PlayIcon />}
                  label="In progress"
                  value={inProgress.length}
                />
                <StatTile
                  icon={<AlertIcon />}
                  label="Overdue"
                  tone={overdue.length > 0 ? "danger" : "neutral"}
                  value={overdue.length}
                />
                <StatTile
                  icon={<FlagIcon />}
                  label="Open objections"
                  tone={openDissents > 0 ? "warning" : "neutral"}
                  value={openDissents}
                />
              </StatRow>
              <Section
                actions={
                  <span className="muted">
                    {items.length} review{items.length === 1 ? "" : "s"}
                  </span>
                }
                icon={<ReviewsIcon />}
                label="Review queue"
                title="Reviews"
              >
                {items.length === 0 ? (
                  <EmptyState icon={<ReviewsIcon />}>
                    No reviews match these filters.
                  </EmptyState>
                ) : (
                  <ul className="plain-list record-list">
                    {items.map((review) => (
                      <SubjectRow
                        badges={
                          <>
                            <ReviewStateBadge state={review.state} />
                            <ReviewFlags review={review} />
                          </>
                        }
                        facts={[
                          {
                            label: "Reviewer",
                            value:
                              review.assignedReviewerId === null ? (
                                "Unassigned"
                              ) : (
                                <ActorId id={review.assignedReviewerId} />
                              ),
                          },
                          {
                            label: "Due",
                            value:
                              review.dueAt === null ? (
                                "—"
                              ) : (
                                <DateTime value={review.dueAt} />
                              ),
                          },
                          {
                            label: "Expertise",
                            value: review.expertise ?? "—",
                          },
                          {
                            label: "Verdict",
                            value: reviewStatusLabel(review.reviewStatus),
                          },
                          {
                            label: "Open objections",
                            value: review.openDissentCount,
                          },
                          {
                            label: "Latest report",
                            value:
                              review.latestReport === null ? (
                                "No report"
                              ) : (
                                <ReportBadges report={review.latestReport} />
                              ),
                          },
                        ]}
                        key={review.reviewId}
                        projectId={review.projectId}
                        subject={review.subject}
                      >
                        <Link
                          className="text-link review-open"
                          href={`/reviews/${encodeURIComponent(review.reviewId)}`}
                        >
                          Open review
                          <ChevronRightIcon size={12} />
                        </Link>
                      </SubjectRow>
                    ))}
                  </ul>
                )}
              </Section>
            </div>
          </TabsPanel>

          <TabsPanel value="conclusions">
            <Section
              actions={
                <MetaRow>
                  {scopeMeta}
                  <span>
                    {conclusions.length} conclusion
                    {conclusions.length === 1 ? "" : "s"}
                  </span>
                </MetaRow>
              }
              icon={<ResultIcon />}
              label="Conclusions"
              title="Conclusions"
            >
              <p className="muted">
                Finishing a task doesn't make its conclusion accepted. A
                conclusion shows as Approved only when it was accepted and its
                review is still approved.
              </p>
              {conclusions.length === 0 ? (
                <EmptyState icon={<ResultIcon />}>
                  No conclusions in this project.
                </EmptyState>
              ) : (
                <ul className="plain-list record-list">
                  {conclusions.map((conclusion) => (
                    <SubjectRow
                      badges={
                        <StatusBadge {...conclusionBadge(conclusion)}>
                          {conclusionStatusLabel(
                            conclusion.state,
                            conclusion.reviewStatus,
                          )}
                        </StatusBadge>
                      }
                      facts={[
                        {
                          label: "Author",
                          value: <ActorId id={conclusion.authorId} />,
                        },
                        {
                          label: "Updated",
                          value: <DateTime value={conclusion.updatedAt} />,
                        },
                        {
                          label: "Review",
                          value: reviewStatusLabel(conclusion.reviewStatus),
                        },
                        {
                          label: "Open objections",
                          value: conclusion.openDissentCount,
                        },
                      ]}
                      key={conclusion.conclusionId}
                      projectId={conclusion.projectId}
                      subject={conclusion.subject}
                    />
                  ))}
                </ul>
              )}
            </Section>
          </TabsPanel>

          <TabsPanel value="sources">
            <Section
              actions={
                <MetaRow>
                  {scopeMeta}
                  <span>
                    {candidates.length} possible duplicate
                    {candidates.length === 1 ? "" : "s"}
                  </span>
                </MetaRow>
              }
              icon={<BookIcon />}
              label="Possible duplicate sources"
              title="Possible duplicate sources"
            >
              <p className="muted">
                Nothing is merged automatically. You decide whether two versions
                cite the same source.
              </p>
              {candidates.length === 0 ? (
                <EmptyState icon={<BookIcon />}>
                  No current versions share a source.
                </EmptyState>
              ) : (
                <ul className="plain-list record-list">
                  {candidates.map((candidate) => {
                    const referenceItems = candidate.references.map(
                      (reference) => ({
                        value: refKey(reference.ref),
                        label: `${reference.title} · ${shortId(reference.ref.revisionId)}`,
                      }),
                    );
                    const open = resolveKey === candidate.normalizedSourceKey;
                    return (
                      <li
                        className="review-row"
                        key={candidate.normalizedSourceKey}
                      >
                        <KindIcon kind="link" />
                        <div>
                          <p className="review-source-key">
                            {candidate.normalizedSourceKey}
                          </p>
                          <ul className="plain-list review-references">
                            {candidate.references.map((reference) => (
                              <li key={refKey(reference.ref)}>
                                <KindIcon kind={reference.kind} size={24} />
                                <div>
                                  <Link
                                    href={revisionPath(
                                      scopeProject,
                                      reference.ref,
                                    )}
                                  >
                                    {reference.title}
                                  </Link>
                                  <p className="muted">
                                    {reference.kind} · version{" "}
                                    <Mono title={reference.ref.revisionId}>
                                      {shortId(reference.ref.revisionId)}
                                    </Mono>
                                  </p>
                                </div>
                              </li>
                            ))}
                          </ul>
                          {candidate.resolutions.length === 0 ? null : (
                            <ul className="plain-list review-resolutions">
                              {candidate.resolutions.map((resolution) => (
                                <li key={resolution.resolutionId}>
                                  <MetaRow>
                                    <StatusBadge
                                      icon={
                                        resolution.disposition ===
                                        "confirmed_duplicate"
                                          ? "check"
                                          : "info"
                                      }
                                      tone={
                                        resolution.disposition ===
                                        "confirmed_duplicate"
                                          ? "success"
                                          : "info"
                                      }
                                    >
                                      {dispositionItems.find(
                                        (item) =>
                                          item.value === resolution.disposition,
                                      )?.label ?? resolution.disposition}
                                    </StatusBadge>
                                    <ActorId
                                      id={resolution.resolvedByActorId}
                                    />
                                    <MetaItem icon={<ClockIcon />}>
                                      <DateTime value={resolution.createdAt} />
                                    </MetaItem>
                                  </MetaRow>
                                  {resolution.note === null ? null : (
                                    <p className="review-note">
                                      {resolution.note}
                                    </p>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {open ? (
                            <form
                              className="form-stack review-source-action"
                              onSubmit={(event) =>
                                onResolveSource(event, candidate)
                              }
                            >
                              <Field>
                                <FieldLabel>First version</FieldLabel>
                                <Select
                                  items={referenceItems}
                                  value={resolveA}
                                  onValueChange={(value) =>
                                    setResolveA(value ?? "")
                                  }
                                >
                                  <SelectTrigger aria-label="First version">
                                    <SelectValue placeholder="Choose a version" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {referenceItems.map((item) => (
                                      <SelectItem
                                        key={item.value}
                                        value={item.value}
                                      >
                                        {item.label}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </Field>
                              <Field>
                                <FieldLabel>Second version</FieldLabel>
                                <Select
                                  items={referenceItems}
                                  value={resolveB}
                                  onValueChange={(value) =>
                                    setResolveB(value ?? "")
                                  }
                                >
                                  <SelectTrigger aria-label="Second version">
                                    <SelectValue placeholder="Choose a version" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {referenceItems.map((item) => (
                                      <SelectItem
                                        key={item.value}
                                        value={item.value}
                                      >
                                        {item.label}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </Field>
                              <Field>
                                <FieldLabel>Decision</FieldLabel>
                                <Select
                                  items={dispositionItems}
                                  value={resolveDisposition}
                                  onValueChange={(value) =>
                                    setResolveDisposition(
                                      value ?? "confirmed_duplicate",
                                    )
                                  }
                                >
                                  <SelectTrigger aria-label="Decision">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {dispositionItems.map((item) => (
                                      <SelectItem
                                        key={item.value}
                                        value={item.value}
                                      >
                                        {item.label}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </Field>
                              <Field>
                                <FieldLabel>Note (optional)</FieldLabel>
                                <Input
                                  name="resolveNote"
                                  value={resolveNote}
                                  onValueChange={setResolveNote}
                                />
                              </Field>
                              <div className="form-row">
                                <Button
                                  data-variant="solid"
                                  type="submit"
                                  disabled={busy}
                                >
                                  Record decision
                                </Button>
                                <Button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setResolveKey(null)}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </form>
                          ) : (
                            <div className="review-source-action">
                              <Button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setResolveKey(candidate.normalizedSourceKey);
                                  setResolveA("");
                                  setResolveB("");
                                  setResolveNote("");
                                  setResolveOp(newOperationId());
                                }}
                              >
                                Decide
                              </Button>
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </TabsPanel>
        </Tabs>

        <aside className="aside-panel" aria-label="Review actions">
          <Section
            icon={<ProjectsIcon />}
            label="Project review work"
            title="Project"
          >
            <Field>
              <FieldLabel>Project</FieldLabel>
              <Select
                items={scopeItems}
                value={scopeProject}
                onValueChange={(value) => {
                  setScopeProject(value ?? "");
                  setResolveKey(null);
                  setMoveConclusion("");
                  setMoveAction("");
                }}
              >
                <SelectTrigger aria-label="Project">
                  <SelectValue placeholder="Choose a project" />
                </SelectTrigger>
                <SelectContent>
                  {scopeItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {scopeProject === "" ? (
              <p className="muted">Sign in to see a project's conclusions.</p>
            ) : null}
          </Section>
          <Section
            icon={<PlusIcon />}
            label="Request a review"
            title="Request a review"
          >
            <form className="form-stack" onSubmit={onRequestReview}>
              <Field>
                <FieldLabel>Version under review</FieldLabel>
                <Select
                  items={recordItems}
                  value={requestSubject}
                  onValueChange={(value) => setRequestSubject(value ?? "")}
                >
                  <SelectTrigger aria-label="Version under review">
                    <SelectValue placeholder="Choose a version" />
                  </SelectTrigger>
                  <SelectContent>
                    {recordItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div className="review-form-pair">
                <Field>
                  <FieldLabel>Task ID (optional)</FieldLabel>
                  <Input
                    name="requestTask"
                    value={requestTask}
                    onValueChange={setRequestTask}
                  />
                </Field>
                <Field>
                  <FieldLabel>Expertise (optional)</FieldLabel>
                  <Input
                    name="requestExpertise"
                    value={requestExpertise}
                    onValueChange={setRequestExpertise}
                  />
                </Field>
              </div>
              <Field>
                <FieldLabel>Due (optional)</FieldLabel>
                <Input
                  name="requestDue"
                  type="datetime-local"
                  value={requestDue}
                  onValueChange={setRequestDue}
                />
              </Field>
              <div className="form-row">
                <Button
                  data-variant="solid"
                  type="submit"
                  disabled={busy || scopeProject === ""}
                >
                  Request review
                </Button>
              </div>
            </form>
          </Section>
          <Section
            icon={<ResultIcon />}
            label="Record a conclusion"
            title="Record a conclusion"
          >
            <form className="form-stack" onSubmit={onCreateConclusion}>
              <Field>
                <FieldLabel>Version it is about</FieldLabel>
                <Select
                  items={recordItems}
                  value={conclusionSubject}
                  onValueChange={(value) => setConclusionSubject(value ?? "")}
                >
                  <SelectTrigger aria-label="Version it is about">
                    <SelectValue placeholder="Choose a version" />
                  </SelectTrigger>
                  <SelectContent>
                    {recordItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>Question (optional)</FieldLabel>
                <Select
                  items={questionItems}
                  value={conclusionQuestion}
                  onValueChange={(value) => setConclusionQuestion(value ?? "")}
                >
                  <SelectTrigger aria-label="Question">
                    <SelectValue placeholder="No question" />
                  </SelectTrigger>
                  <SelectContent>
                    {questionItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div className="form-row">
                <Button
                  data-variant="solid"
                  type="submit"
                  disabled={busy || scopeProject === ""}
                >
                  Record conclusion
                </Button>
              </div>
            </form>
          </Section>
          <Section
            icon={<BranchIcon />}
            label="Change a conclusion's status"
            title="Change a conclusion's status"
          >
            <form className="form-stack" onSubmit={onMoveConclusion}>
              <Field>
                <FieldLabel>Conclusion</FieldLabel>
                <Select
                  items={conclusionItems}
                  value={moveConclusion}
                  onValueChange={(value) => {
                    setMoveConclusion(value ?? "");
                    setMoveAction("");
                    setMoveReview("");
                    setMoveReplacement("");
                  }}
                >
                  <SelectTrigger aria-label="Conclusion">
                    <SelectValue placeholder="Choose a conclusion" />
                  </SelectTrigger>
                  <SelectContent>
                    {conclusionItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>Action</FieldLabel>
                <Select
                  items={actionItems}
                  value={moveAction}
                  onValueChange={(value) => setMoveAction(value ?? "")}
                >
                  <SelectTrigger aria-label="Action">
                    <SelectValue placeholder="Choose an action" />
                  </SelectTrigger>
                  <SelectContent>
                    {actionItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {moveAction === "accept" ? (
                <Field>
                  <FieldLabel>Approved review of this version</FieldLabel>
                  <Select
                    items={approvedReviewItems}
                    value={moveReview}
                    onValueChange={(value) => setMoveReview(value ?? "")}
                  >
                    <SelectTrigger aria-label="Approved review">
                      <SelectValue placeholder="Choose an approved review" />
                    </SelectTrigger>
                    <SelectContent>
                      {approvedReviewItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {approvedReviewItems.length === 0 ? (
                    <p className="muted">
                      You can accept this only after a review of this exact
                      version is approved.
                    </p>
                  ) : null}
                </Field>
              ) : null}
              {moveAction === "supersede" ? (
                <Field>
                  <FieldLabel>Replacement conclusion</FieldLabel>
                  <Select
                    items={replacementItems}
                    value={moveReplacement}
                    onValueChange={(value) => setMoveReplacement(value ?? "")}
                  >
                    <SelectTrigger aria-label="Replacement conclusion">
                      <SelectValue placeholder="Choose a conclusion" />
                    </SelectTrigger>
                    <SelectContent>
                      {replacementItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              ) : null}
              <div className="form-row">
                <Button
                  data-variant="solid"
                  type="submit"
                  disabled={busy || moveAction === "" || moveConclusion === ""}
                >
                  Apply
                </Button>
              </div>
            </form>
          </Section>
        </aside>
      </div>
    </>
  );
}
