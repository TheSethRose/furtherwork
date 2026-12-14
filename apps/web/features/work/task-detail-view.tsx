"use client";

import type {
  Provenance,
  RecordContent,
  ReuseTerms,
  RevisionRef,
} from "@furtherwork/contracts";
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
import { useCallback, useEffect, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  ClockIcon,
  HistoryIcon,
  InfoIcon,
  KeyIcon,
  PencilIcon,
  TagIcon,
  WorkIcon,
} from "../../components/icons";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { formatDateTime as formatDateTimeText } from "../../lib/format";
import { errorMessage, formatDateTime } from "../account/api";
import { getRevision } from "../records/api";
import type {
  CheckpointNote,
  ReservationState,
  TaskDetail,
  TaskReservation,
  TaskState,
} from "./api";
import "./work.css";
import {
  checkpointTaskWork,
  claimantLabel,
  claimStateLabel,
  claimTask,
  expireTaskClaim,
  getTaskDetail,
  lateDraftReason,
  newOperationId,
  releaseTaskClaim,
  renewTaskClaim,
  revisionPath,
  StaleReservationError,
  shortId,
  stateLabel,
  submitTaskWork,
} from "./api";

type Visibility = "public" | "private";
type ReuseValue = "CC-BY-4.0" | "CC0-1.0" | "MIT" | "no_reuse_granted";

const visibilityItems = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

const reuseItems = [
  { value: "CC-BY-4.0", label: "CC BY 4.0" },
  { value: "CC0-1.0", label: "CC0 1.0" },
  { value: "MIT", label: "MIT" },
  { value: "no_reuse_granted", label: "No reuse granted" },
];

const noteFields = [
  { key: "inputs", label: "Inputs" },
  { key: "method", label: "Method" },
  { key: "output", label: "Output" },
  { key: "uncertainty", label: "What is still uncertain" },
  { key: "failedConditions", label: "What failed" },
  { key: "nextOpenQuestion", label: "Next open question" },
] as const;

const emptyNote: CheckpointNote = {
  inputs: "",
  method: "",
  output: "",
  uncertainty: "",
  failedConditions: "",
  nextOpenQuestion: "",
};

function buildReuse(value: ReuseValue): ReuseTerms {
  return value === "no_reuse_granted"
    ? { type: "no_reuse_granted" }
    : { type: "license", spdxId: value };
}

function buildProvenance(citation: string): Provenance {
  const trimmed = citation.trim();
  return { sources: trimmed === "" ? [] : [{ citation: trimmed }] };
}

function numberOrUndefined(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function latestClaim(reservations: TaskReservation[]): TaskReservation | null {
  return reservations.at(-1) ?? null;
}

function RefLink({
  projectId,
  ref: revisionRef,
  label,
}: {
  projectId: string;
  ref: RevisionRef;
  label: string;
}) {
  return (
    <Link href={revisionPath(projectId, revisionRef)}>
      {label} {shortId(revisionRef.revisionId)}
    </Link>
  );
}

const TASK_STATE_BADGES: Record<
  TaskState,
  { tone: StatusTone; icon: StatusIcon }
> = {
  open: { tone: "info", icon: "play" },
  claimed: { tone: "warning", icon: "clock" },
  checkpointed: { tone: "warning", icon: "pause" },
  submitted: { tone: "success", icon: "check" },
  completed: { tone: "success", icon: "check" },
};

const RESERVATION_BADGES: Record<
  ReservationState,
  { tone: StatusTone; icon: StatusIcon }
> = {
  active: { tone: "success", icon: "check" },
  released: { tone: "neutral", icon: "pause" },
  expired: { tone: "danger", icon: "x" },
  superseded: { tone: "neutral", icon: "clock" },
  consumed: { tone: "info", icon: "check" },
};

function CheckpointsTimeline({ detail }: { detail: TaskDetail }) {
  return (
    <Timeline aria-label="Saved progress" loop={false}>
      {detail.checkpoints.map((checkpoint) => (
        <TimelineItem
          key={checkpoint.checkpointId}
          status="complete"
          value={checkpoint.checkpointId}
        >
          <TimelineMarker />
          <TimelineConnector />
          <TimelineTitle>Claim number {checkpoint.generation}</TimelineTitle>
          <TimelineTime dateTime={checkpoint.createdAt}>
            {formatDateTimeText(checkpoint.createdAt)}
          </TimelineTime>
          <TimelineDescription>
            <RefLink
              projectId={detail.projectId}
              ref={checkpoint.revisionRef}
              label="Version"
            />
          </TimelineDescription>
          {checkpoint.note === null ? (
            <p className="muted">No notes.</p>
          ) : (
            <dl className="def-grid checkpoint-notes">
              {noteFields.map((field) => (
                <div key={field.key}>
                  <dt className="muted">{field.label}</dt>
                  <dd>{checkpoint.note?.[field.key] ?? ""}</dd>
                </div>
              ))}
            </dl>
          )}
        </TimelineItem>
      ))}
    </Timeline>
  );
}

export function TaskDetailView({ taskId }: { taskId: string }) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [lateDraft, setLateDraft] = useState<RevisionRef | null>(null);

  const [baseContent, setBaseContent] = useState<RecordContent | null>(null);
  const [loadedBaseFor, setLoadedBaseFor] = useState("");

  const [workTitle, setWorkTitle] = useState("");
  const [workBody, setWorkBody] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [reuse, setReuse] = useState<ReuseValue>("no_reuse_granted");
  const [citation, setCitation] = useState("");
  const [note, setNote] = useState<CheckpointNote>(emptyNote);

  const [leaseSeconds, setLeaseSeconds] = useState("3600");
  const [extendSeconds, setExtendSeconds] = useState("3600");

  const [claimOp, setClaimOp] = useState(newOperationId);
  const [renewOp, setRenewOp] = useState(newOperationId);
  const [releaseOp, setReleaseOp] = useState(newOperationId);
  const [expireOp, setExpireOp] = useState(newOperationId);
  const [checkpointOp, setCheckpointOp] = useState(newOperationId);
  const [submitOp, setSubmitOp] = useState(newOperationId);

  const load = useCallback(async () => {
    const result = await getTaskDetail(taskId);
    setDetail(result.task);
  }, [taskId]);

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

  useEffect(() => {
    if (detail === null || loadedBaseFor === detail.taskId) return;
    const base = detail.baseRevisionRef;
    if (base === null) {
      setLoadedBaseFor(detail.taskId);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const result = await getRevision(base.recordId, base.revisionId);
        if (cancelled) return;
        const content = result.detail.revision.content;
        setBaseContent(content);
        setWorkTitle(content.title);
        setWorkBody(content.body);
        setLoadedBaseFor(detail.taskId);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [detail, loadedBaseFor]);

  async function run(action: () => Promise<void>, done?: string) {
    setBusy(true);
    setError(null);
    setLateDraft(null);
    try {
      await action();
      if (done !== undefined) setNotice(done);
    } catch (actionError) {
      if (actionError instanceof StaleReservationError) {
        setLateDraft(actionError.lateDraftRef);
        setError(
          `${actionError.message}. Your work was kept as a separate draft.`,
        );
      } else {
        setError(errorMessage(actionError));
      }
    } finally {
      setBusy(false);
    }
  }

  function onClaim() {
    void run(async () => {
      const claim = await claimTask(taskId, {
        operationId: claimOp,
        leaseSeconds: numberOrUndefined(leaseSeconds),
        resumeIfExpired: true,
      });
      setClaimOp(newOperationId());
      setNotice(
        `Claimed. This is claim number ${claim.reservation.generation}, and the task is now ${stateLabel(claim.taskState).toLowerCase()}.`,
      );
      await load();
    });
  }

  function onRenew(claim: TaskReservation) {
    void run(async () => {
      const renewed = await renewTaskClaim(taskId, {
        operationId: renewOp,
        reservationId: claim.reservationId,
        expectedGeneration: claim.generation,
        extendSeconds: numberOrUndefined(extendSeconds) ?? 3600,
      });
      setRenewOp(newOperationId());
      setNotice(
        `Claim now expires ${formatDateTime(renewed.reservation.expiresAt)}.`,
      );
      await load();
    });
  }

  function onRelease(claim: TaskReservation) {
    void run(async () => {
      const released = await releaseTaskClaim(taskId, {
        operationId: releaseOp,
        reservationId: claim.reservationId,
        expectedGeneration: claim.generation,
      });
      setReleaseOp(newOperationId());
      setNotice(
        `Claim ${shortId(released.reservation.reservationId)} released.`,
      );
      await load();
    });
  }

  function onExpire(claim: TaskReservation) {
    void run(async () => {
      const expired = await expireTaskClaim(taskId, {
        operationId: expireOp,
        reservationId: claim.reservationId,
      });
      setExpireOp(newOperationId());
      setNotice(`Claim ${shortId(expired.reservation.reservationId)} ended.`);
      await load();
    });
  }

  function workContent(): RecordContent | null {
    if (baseContent === null) return null;
    return {
      ...baseContent,
      title: workTitle.trim(),
      body: workBody.trim(),
    } as RecordContent;
  }

  function onCheckpoint(claim: TaskReservation) {
    const content = workContent();
    if (content === null) {
      setError(
        "You can't see the starting version, so your work can't be saved.",
      );
      return;
    }
    void run(async () => {
      const saved = await checkpointTaskWork(taskId, {
        operationId: checkpointOp,
        reservationId: claim.reservationId,
        expectedGeneration: claim.generation,
        content,
        visibility,
        reuseTerms: buildReuse(reuse),
        provenance: buildProvenance(citation),
        note: {
          inputs: note.inputs.trim(),
          method: note.method.trim(),
          output: note.output.trim(),
          uncertainty: note.uncertainty.trim(),
          failedConditions: note.failedConditions.trim(),
          nextOpenQuestion: note.nextOpenQuestion.trim(),
        },
      });
      setCheckpointOp(newOperationId());
      setNote(emptyNote);
      setNotice(
        `Progress saved as version ${shortId(saved.revisionRef.revisionId)}.`,
      );
      await load();
    });
  }

  function onSubmit(claim: TaskReservation) {
    const content = workContent();
    const basedOnRevisionId =
      claim.checkpointRef?.revisionId ?? detail?.baseRevisionRef?.revisionId;
    if (content === null || basedOnRevisionId === undefined) {
      setError(
        "You can't see the starting version, so your work can't be submitted.",
      );
      return;
    }
    void run(async () => {
      const saved = await submitTaskWork(taskId, {
        operationId: submitOp,
        reservationId: claim.reservationId,
        expectedGeneration: claim.generation,
        basedOnRevisionId,
        content,
        visibility,
        reuseTerms: buildReuse(reuse),
        provenance: buildProvenance(citation),
      });
      setSubmitOp(newOperationId());
      setNotice(
        `Submitted as version ${shortId(saved.revisionRef.revisionId)}.`,
      );
      await load();
    });
  }

  if (loading) return <p>Loading…</p>;

  if (detail === null) {
    return (
      <>
        {error ? (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        ) : (
          <EmptyState icon={<WorkIcon />}>Task not found.</EmptyState>
        )}
        <p>
          <Link href="/work">Work queue</Link>
        </p>
      </>
    );
  }

  const claim = latestClaim(detail.reservations);
  const finished = detail.state === "submitted" || detail.state === "completed";

  const stateBadge = TASK_STATE_BADGES[detail.state];

  return (
    <>
      <PageHeader
        badges={
          <>
            <StatusBadge icon={stateBadge.icon} tone={stateBadge.tone}>
              {stateLabel(detail.state)}
            </StatusBadge>
            <StatusBadge>
              {detail.exclusive
                ? "One person at a time"
                : "Several people at once"}
            </StatusBadge>
          </>
        }
        breadcrumbs={[{ label: "Work queue", href: "/work" }]}
        icon={
          <span
            className="work-state-icon"
            data-size="40"
            data-tone={stateBadge.tone}
          >
            <WorkIcon size={22} />
          </span>
        }
        meta={
          <MetaRow>
            <MetaItem icon={<TagIcon />}>{detail.topic ?? "—"}</MetaItem>
            <MetaItem icon={<ClockIcon />}>
              <DateTime value={detail.createdAt} />
            </MetaItem>
          </MetaRow>
        }
        title={detail.title}
      />
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}
      {lateDraft ? (
        <p className="banner banner-notice" role="status">
          Your saved draft:{" "}
          <RefLink
            projectId={detail.projectId}
            ref={lateDraft}
            label="open version"
          />
        </p>
      ) : null}
      {notice ? (
        <p className="banner banner-notice" role="status">
          {notice}
        </p>
      ) : null}

      <StatRow>
        <StatTile
          icon={<KeyIcon size={16} />}
          label="Claims"
          value={detail.reservations.length}
        />
        <StatTile
          icon={<HistoryIcon size={16} />}
          label="Saved progress"
          tone="info"
          value={detail.checkpoints.length}
        />
        <StatTile
          icon={<AlertIcon size={16} />}
          label="Drafts after claim ended"
          tone={detail.lateDrafts.length > 0 ? "danger" : "neutral"}
          value={detail.lateDrafts.length}
        />
      </StatRow>

      <div className="split">
        <div className="flow">
          <Section icon={<PencilIcon />} label="Work" title="Work">
            <form
              className="form-stack"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                if (claim !== null) onCheckpoint(claim);
              }}
            >
              <Field>
                <FieldLabel>Title</FieldLabel>
                <Input
                  name="workTitle"
                  required
                  value={workTitle}
                  onValueChange={setWorkTitle}
                />
              </Field>
              <Field>
                <FieldLabel>Body</FieldLabel>
                <Textarea
                  name="workBody"
                  required
                  rows={5}
                  value={workBody}
                  onValueChange={setWorkBody}
                />
              </Field>
              <Field>
                <FieldLabel>Visibility</FieldLabel>
                <Select
                  items={visibilityItems}
                  value={visibility}
                  onValueChange={(value) => {
                    if (value === "public" || value === "private") {
                      setVisibility(value);
                    }
                  }}
                >
                  <SelectTrigger aria-label="Visibility">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {visibilityItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>Reuse terms</FieldLabel>
                <Select
                  items={reuseItems}
                  value={reuse}
                  onValueChange={(value) => {
                    if (
                      value === "CC-BY-4.0" ||
                      value === "CC0-1.0" ||
                      value === "MIT" ||
                      value === "no_reuse_granted"
                    ) {
                      setReuse(value);
                    }
                  }}
                >
                  <SelectTrigger aria-label="Reuse terms">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {reuseItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>Source citation (optional)</FieldLabel>
                <Input
                  name="citation"
                  value={citation}
                  onValueChange={setCitation}
                />
              </Field>
              <fieldset className="form-stack note-group">
                <legend>Progress notes</legend>
                {noteFields.map((field) => (
                  <Field key={field.key}>
                    <FieldLabel>{field.label}</FieldLabel>
                    <Textarea
                      name={field.key}
                      required
                      rows={3}
                      value={note[field.key]}
                      onValueChange={(value) =>
                        setNote((current) => ({
                          ...current,
                          [field.key]: value,
                        }))
                      }
                    />
                  </Field>
                ))}
              </fieldset>
              <div className="form-row">
                <Button
                  type="submit"
                  disabled={busy || claim === null || baseContent === null}
                >
                  Save progress
                </Button>
                <Button
                  data-variant="solid"
                  type="button"
                  disabled={busy || claim === null || baseContent === null}
                  onClick={() => {
                    if (claim !== null) onSubmit(claim);
                  }}
                >
                  Submit
                </Button>
                {claim === null ? null : (
                  <span className="muted">
                    Based on{" "}
                    {shortId(
                      claim.checkpointRef?.revisionId ??
                        detail.baseRevisionRef?.revisionId ??
                        "",
                    )}
                  </span>
                )}
              </div>
            </form>
          </Section>

          <Section
            count={detail.checkpoints.length}
            icon={<HistoryIcon />}
            label="Saved progress"
            title="Saved progress"
          >
            {detail.checkpoints.length === 0 ? (
              <p className="muted">No saved progress yet.</p>
            ) : (
              <CheckpointsTimeline detail={detail} />
            )}
          </Section>

          <Section
            count={detail.reservations.length}
            icon={<KeyIcon />}
            label="Claims"
            title="Claims"
          >
            {detail.reservations.length === 0 ? (
              <p className="muted">No claims yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="data claims-table">
                  <thead>
                    <tr>
                      <th scope="col">Number</th>
                      <th scope="col">State</th>
                      <th scope="col">Claimed by</th>
                      <th scope="col">Claimed</th>
                      <th scope="col">Expires</th>
                      <th scope="col">Saved progress</th>
                      <th scope="col">Submitted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.reservations.map((reservation) => (
                      <tr key={reservation.reservationId}>
                        <td className="num">{reservation.generation}</td>
                        <td>
                          <StatusBadge
                            icon={RESERVATION_BADGES[reservation.state].icon}
                            tone={RESERVATION_BADGES[reservation.state].tone}
                          >
                            {claimStateLabel(reservation)}
                          </StatusBadge>
                        </td>
                        <td>
                          {claimantLabel(reservation.claimantKind)}{" "}
                          <Mono title={reservation.claimantId}>
                            {shortId(reservation.claimantId)}
                          </Mono>
                        </td>
                        <td>
                          <DateTime value={reservation.claimedAt} />
                        </td>
                        <td>
                          <DateTime value={reservation.expiresAt} />
                        </td>
                        <td>
                          {reservation.checkpointRef === null ? (
                            "—"
                          ) : (
                            <RefLink
                              projectId={detail.projectId}
                              ref={reservation.checkpointRef}
                              label="version"
                            />
                          )}
                        </td>
                        <td>
                          {reservation.submittedRef === null ? (
                            "—"
                          ) : (
                            <RefLink
                              projectId={detail.projectId}
                              ref={reservation.submittedRef}
                              label="version"
                            />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section
            count={detail.lateDrafts.length}
            icon={<AlertIcon />}
            label="Drafts saved after a claim ended"
            title="Drafts saved after a claim ended"
          >
            {detail.lateDrafts.length === 0 ? (
              <p className="muted">No drafts were saved after a claim ended.</p>
            ) : (
              <ul className="plain-list record-list work-rows">
                {detail.lateDrafts.map((draft) => (
                  <li className="item-row" key={draft.lateDraftId}>
                    <span className="work-state-icon" data-tone="warning">
                      <AlertIcon size={16} />
                    </span>
                    <div className="record-main">
                      <RefLink
                        projectId={detail.projectId}
                        ref={draft.draftRef}
                        label="Draft version"
                      />
                      <p className="muted">
                        {shortId(draft.actorId)} ·{" "}
                        {lateDraftReason(draft.reason)}
                      </p>
                    </div>
                    <span className="muted">
                      <DateTime value={draft.createdAt} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
        <aside className="aside-panel">
          <Section icon={<InfoIcon />} label="Task" title="Task">
            <p>
              <Link href={`/projects/${encodeURIComponent(detail.projectId)}`}>
                Project {shortId(detail.projectId)}
              </Link>
            </p>
            <dl className="def-grid">
              <div>
                <dt>Topic:</dt>
                <dd>{detail.topic ?? "—"}</dd>
              </div>
              <div>
                <dt>Skill:</dt>
                <dd>{detail.skill ?? "—"}</dd>
              </div>
              <div>
                <dt>Estimate:</dt>
                <dd>
                  {detail.estimatedMinutes === null
                    ? "—"
                    : `${detail.estimatedMinutes} minute${detail.estimatedMinutes === 1 ? "" : "s"}`}
                </dd>
              </div>
              <div>
                <dt>Added by:</dt>
                <dd>
                  {detail.allocatedByActorId === null ? (
                    "—"
                  ) : (
                    <Mono title={detail.allocatedByActorId}>
                      {shortId(detail.allocatedByActorId)}
                    </Mono>
                  )}
                </dd>
              </div>
              <div className="def-wide">
                <dt>Created:</dt>
                <dd>
                  <DateTime value={detail.createdAt} />
                </dd>
              </div>
              {detail.baseRevisionRef === null ? (
                <div className="def-wide">
                  <dd className="muted">You can't see the starting version.</dd>
                </div>
              ) : (
                <div className="def-wide">
                  <dt>Starting version:</dt>
                  <dd>
                    <RefLink
                      projectId={detail.projectId}
                      ref={detail.baseRevisionRef}
                      label="version"
                    />
                  </dd>
                </div>
              )}
              {detail.proposalRef === null ? null : (
                <div className="def-wide">
                  <dt>Proposal:</dt>
                  <dd>
                    <RefLink
                      projectId={detail.projectId}
                      ref={detail.proposalRef}
                      label="version"
                    />
                  </dd>
                </div>
              )}
              {detail.evidenceRef === null ? null : (
                <div className="def-wide">
                  <dt>Evidence:</dt>
                  <dd>
                    <RefLink
                      projectId={detail.projectId}
                      ref={detail.evidenceRef}
                      label="version"
                    />
                  </dd>
                </div>
              )}
            </dl>
          </Section>

          <Section icon={<KeyIcon />} label="Claim" title="Claim">
            {claim === null ? (
              <p className="muted">No claim yet.</p>
            ) : (
              <>
                <p>
                  Claim number {claim.generation} ·{" "}
                  <StatusBadge
                    icon={RESERVATION_BADGES[claim.state].icon}
                    tone={RESERVATION_BADGES[claim.state].tone}
                  >
                    {claimStateLabel(claim)}
                  </StatusBadge>
                </p>
                <p className="muted">
                  {claimantLabel(claim.claimantKind)}{" "}
                  <Mono title={claim.claimantId}>
                    {shortId(claim.claimantId)}
                  </Mono>{" "}
                  · claimed <DateTime value={claim.claimedAt} /> · expires{" "}
                  <DateTime value={claim.expiresAt} />
                </p>
              </>
            )}
            <Field>
              <FieldLabel>Hold for (seconds)</FieldLabel>
              <Input
                name="leaseSeconds"
                type="number"
                min={1}
                value={leaseSeconds}
                onValueChange={setLeaseSeconds}
              />
            </Field>
            <Field>
              <FieldLabel>Extend by (seconds)</FieldLabel>
              <Input
                name="extendSeconds"
                type="number"
                min={1}
                value={extendSeconds}
                onValueChange={setExtendSeconds}
              />
            </Field>
            <div className="form-row claim-actions">
              <Button
                data-variant="solid"
                type="button"
                disabled={busy || finished}
                onClick={onClaim}
              >
                Claim
              </Button>
              <Button
                type="button"
                disabled={busy || claim === null}
                onClick={() => {
                  if (claim !== null) onRenew(claim);
                }}
              >
                Renew
              </Button>
              <Button
                type="button"
                disabled={busy || claim === null}
                onClick={() => {
                  if (claim !== null) onRelease(claim);
                }}
              >
                Release
              </Button>
              <Button
                data-variant="destructive"
                type="button"
                disabled={busy || claim === null}
                onClick={() => {
                  if (claim !== null) onExpire(claim);
                }}
              >
                End claim
              </Button>
            </div>
          </Section>
        </aside>
      </div>
    </>
  );
}
