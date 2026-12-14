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
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import type { VisibleProject } from "../account/api";
import { errorMessage, formatDateTime, listProjects } from "../account/api";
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
  addressesQuestionLabel,
  checkOutcomeLabel,
  conclusionActionLabel,
  conclusionStatusLabel,
  createConclusion,
  findDuplicateSourceCandidates,
  listProjectConclusions,
  listReviewQueue,
  newOperationId,
  requestReview,
  resolveSourceDuplicate,
  reviewStateLabel,
  reviewStatusLabel,
  revisionPath,
  shortId,
  transitionConclusionState,
} from "./api";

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
  { value: "confirmed_duplicate", label: "Confirmed duplicate" },
  { value: "distinct_evidence", label: "Distinct evidence" },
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

function SubjectCell({
  projectId,
  subject,
}: {
  projectId: string;
  subject: SubjectSummary;
}) {
  return (
    <div>
      <Link href={revisionPath(projectId, subject.ref)}>{subject.title}</Link>
      <p className="muted">
        {subject.kind} · revision {shortId(subject.ref.revisionId)}
        {subject.isCurrent ? "" : " · not current"}
      </p>
    </div>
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
      setError("Choose a project and the exact revision to review.");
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
      setError("Choose a project and the revision this conclusion is about.");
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
      setNotice("Conclusion recorded as an unreviewed draft.");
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
      setError("Choose both revisions before deciding.");
      return;
    }
    if (revisionARef.revisionId === revisionBRef.revisionId) {
      setError("Choose two different revisions.");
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
      setNotice("Source duplicate resolved.");
      await loadScope(scopeProject);
    });
  }

  const projectItems = [
    { value: "", label: "Every readable project" },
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

  return (
    <>
      <div className="row-between">
        <h1>Independent review</h1>
        <span className="form-row">
          <Link href="/work">Work</Link>
          <Link href="/projects">Projects</Link>
        </span>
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

      <section className="card" aria-label="Review filters">
        <h2>Filters</h2>
        <form className="form-stack" onSubmit={onApplyFilters}>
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
                <SelectValue placeholder="Every readable project" />
              </SelectTrigger>
              <SelectContent>
                {projectItems.map((item) => (
                  <SelectItem key={item.value || "any"} value={item.value}>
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
              onValueChange={(value) => patchFilters({ expertise: value })}
            />
          </Field>
          <Field>
            <FieldLabel>State</FieldLabel>
            <Select
              items={stateFilters}
              value={filters.state}
              onValueChange={(value) =>
                patchFilters({ state: (value ?? "pending") as StateFilter })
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
          <Field>
            <FieldLabel>Only reviews I could decide alone</FieldLabel>
            <Switch
              checked={filters.conflictFree}
              onCheckedChange={(checked) =>
                patchFilters({ conflictFree: checked === true })
              }
            >
              <SwitchThumb />
            </Switch>
          </Field>
          <Field>
            <FieldLabel>Limit</FieldLabel>
            <Select
              items={limitItems}
              value={filters.limit}
              onValueChange={(value) => patchFilters({ limit: value ?? "50" })}
            >
              <SelectTrigger aria-label="Limit">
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
          <div className="form-row">
            <Button type="submit" disabled={busy}>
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

      <section className="card" aria-label="Review queue">
        <div className="row-between">
          <h2>Reviews</h2>
          <span className="muted">
            {items.length} review{items.length === 1 ? "" : "s"}
          </span>
        </div>
        {items.length === 0 ? (
          <p className="muted">No reviews match these filters.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Subject revision</th>
                  <th scope="col">State</th>
                  <th scope="col">Verdict</th>
                  <th scope="col">Expertise</th>
                  <th scope="col">Due</th>
                  <th scope="col">Reviewer</th>
                  <th scope="col">Open dissents</th>
                  <th scope="col">Latest report</th>
                </tr>
              </thead>
              <tbody>
                {items.map((review) => (
                  <tr key={review.reviewId}>
                    <td>
                      <SubjectCell
                        projectId={review.projectId}
                        subject={review.subject}
                      />
                      <Link
                        href={`/reviews/${encodeURIComponent(review.reviewId)}`}
                      >
                        Open review
                      </Link>
                    </td>
                    <td>
                      <span className="badge">
                        {reviewStateLabel(review.state)}
                      </span>
                      {review.isOverdue ? (
                        <span className="badge">overdue</span>
                      ) : null}
                      {review.hasConflict ? (
                        <span className="badge">conflict</span>
                      ) : null}
                    </td>
                    <td>{reviewStatusLabel(review.reviewStatus)}</td>
                    <td>{review.expertise ?? "—"}</td>
                    <td>
                      {review.dueAt === null
                        ? "—"
                        : formatDateTime(review.dueAt)}
                    </td>
                    <td>
                      {review.assignedReviewerId === null
                        ? "Unassigned"
                        : shortId(review.assignedReviewerId)}
                    </td>
                    <td>{review.openDissentCount}</td>
                    <td>
                      {review.latestReport === null ? (
                        "No report"
                      ) : (
                        <span>
                          {checkOutcomeLabel(review.latestReport.checkOutcome)}
                          <br />
                          {addressesQuestionLabel(
                            review.latestReport.addressesQuestion,
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Project review work">
        <h2>Project</h2>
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
      </section>

      <section className="card" aria-label="Request a review">
        <h2>Request a review</h2>
        <form className="form-stack" onSubmit={onRequestReview}>
          <Field>
            <FieldLabel>Subject revision</FieldLabel>
            <Select
              items={recordItems}
              value={requestSubject}
              onValueChange={(value) => setRequestSubject(value ?? "")}
            >
              <SelectTrigger aria-label="Subject revision">
                <SelectValue placeholder="Choose a revision" />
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
            <Button type="submit" disabled={busy || scopeProject === ""}>
              Request review
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Conclusions">
        <div className="row-between">
          <h2>Conclusions</h2>
          <span className="muted">
            {conclusions.length} conclusion
            {conclusions.length === 1 ? "" : "s"}
          </span>
        </div>
        <p className="muted">
          A finished task is never an accepted conclusion. Only an accepted
          conclusion whose review is still approved reads as Approved.
        </p>
        {conclusions.length === 0 ? (
          <p className="muted">No conclusions in this project.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Subject revision</th>
                  <th scope="col">Conclusion</th>
                  <th scope="col">Review</th>
                  <th scope="col">Author</th>
                  <th scope="col">Open dissents</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {conclusions.map((conclusion) => (
                  <tr key={conclusion.conclusionId}>
                    <td>
                      <SubjectCell
                        projectId={conclusion.projectId}
                        subject={conclusion.subject}
                      />
                    </td>
                    <td>
                      <span className="badge">
                        {conclusionStatusLabel(
                          conclusion.state,
                          conclusion.reviewStatus,
                        )}
                      </span>
                    </td>
                    <td>{reviewStatusLabel(conclusion.reviewStatus)}</td>
                    <td>{shortId(conclusion.authorId)}</td>
                    <td>{conclusion.openDissentCount}</td>
                    <td>{formatDateTime(conclusion.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Record a conclusion">
        <h2>Record a conclusion</h2>
        <form className="form-stack" onSubmit={onCreateConclusion}>
          <Field>
            <FieldLabel>Subject revision</FieldLabel>
            <Select
              items={recordItems}
              value={conclusionSubject}
              onValueChange={(value) => setConclusionSubject(value ?? "")}
            >
              <SelectTrigger aria-label="Subject revision">
                <SelectValue placeholder="Choose a revision" />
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
            <Button type="submit" disabled={busy || scopeProject === ""}>
              Record conclusion
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Move a conclusion">
        <h2>Move a conclusion</h2>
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
              <FieldLabel>Approved review of this revision</FieldLabel>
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
                  Accepting needs an approved review of this exact revision.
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
              type="submit"
              disabled={busy || moveAction === "" || moveConclusion === ""}
            >
              Apply
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Duplicate sources">
        <div className="row-between">
          <h2>Duplicate sources</h2>
          <span className="muted">
            {candidates.length} candidate
            {candidates.length === 1 ? "" : "s"}
          </span>
        </div>
        <p className="muted">
          Nothing here merges evidence. A person decides which revision cites
          the same source.
        </p>
        {candidates.length === 0 ? (
          <p className="muted">
            No two current revisions cite the same source.
          </p>
        ) : (
          <ul className="plain-list record-list">
            {candidates.map((candidate) => {
              const referenceItems = candidate.references.map((reference) => ({
                value: refKey(reference.ref),
                label: `${reference.title} · ${shortId(reference.ref.revisionId)}`,
              }));
              const open = resolveKey === candidate.normalizedSourceKey;
              return (
                <li key={candidate.normalizedSourceKey}>
                  <p className="muted">{candidate.normalizedSourceKey}</p>
                  <ul className="plain-list">
                    {candidate.references.map((reference) => (
                      <li key={refKey(reference.ref)} className="row-between">
                        <Link href={revisionPath(scopeProject, reference.ref)}>
                          {reference.title}
                        </Link>
                        <span className="muted">
                          {reference.kind} · revision{" "}
                          {shortId(reference.ref.revisionId)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {candidate.resolutions.length === 0 ? null : (
                    <ul className="plain-list">
                      {candidate.resolutions.map((resolution) => (
                        <li key={resolution.resolutionId} className="muted">
                          {dispositionItems.find(
                            (item) => item.value === resolution.disposition,
                          )?.label ?? resolution.disposition}{" "}
                          · {shortId(resolution.resolvedByActorId)} ·{" "}
                          {formatDateTime(resolution.createdAt)}
                          {resolution.note === null
                            ? ""
                            : ` · ${resolution.note}`}
                        </li>
                      ))}
                    </ul>
                  )}
                  {open ? (
                    <form
                      className="form-stack"
                      onSubmit={(event) => onResolveSource(event, candidate)}
                    >
                      <Field>
                        <FieldLabel>First revision</FieldLabel>
                        <Select
                          items={referenceItems}
                          value={resolveA}
                          onValueChange={(value) => setResolveA(value ?? "")}
                        >
                          <SelectTrigger aria-label="First revision">
                            <SelectValue placeholder="Choose a revision" />
                          </SelectTrigger>
                          <SelectContent>
                            {referenceItems.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <Field>
                        <FieldLabel>Second revision</FieldLabel>
                        <Select
                          items={referenceItems}
                          value={resolveB}
                          onValueChange={(value) => setResolveB(value ?? "")}
                        >
                          <SelectTrigger aria-label="Second revision">
                            <SelectValue placeholder="Choose a revision" />
                          </SelectTrigger>
                          <SelectContent>
                            {referenceItems.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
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
                              <SelectItem key={item.value} value={item.value}>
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
                        <Button type="submit" disabled={busy}>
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
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
