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
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import { errorMessage, formatDateTime } from "../account/api";
import { getRevision } from "../records/api";
import type { CheckpointNote, TaskDetail, TaskReservation } from "./api";
import {
  checkpointTaskWork,
  claimTask,
  expireTaskClaim,
  getTaskDetail,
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
  { key: "uncertainty", label: "Uncertainty" },
  { key: "failedConditions", label: "Failed conditions" },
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
        `Claimed generation ${claim.reservation.generation} in state ${claim.taskState}.`,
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
      setNotice(`Released claim ${released.reservation.reservationId}.`);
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
      setNotice(`Expired claim ${expired.reservation.reservationId}.`);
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
      setError("The base revision is not readable, so work cannot be saved.");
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
      setNotice(`Checkpoint ${shortId(saved.revisionRef.revisionId)} saved.`);
      await load();
    });
  }

  function onSubmit(claim: TaskReservation) {
    const content = workContent();
    const basedOnRevisionId =
      claim.checkpointRef?.revisionId ?? detail?.baseRevisionRef?.revisionId;
    if (content === null || basedOnRevisionId === undefined) {
      setError(
        "The base revision is not readable, so work cannot be submitted.",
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
      setNotice(`Submitted ${shortId(saved.revisionRef.revisionId)}.`);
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
          <p className="muted">Task not found.</p>
        )}
        <p>
          <Link href="/work">Work queue</Link>
        </p>
      </>
    );
  }

  const claim = latestClaim(detail.reservations);
  const finished = detail.state === "submitted" || detail.state === "completed";

  return (
    <>
      <div className="row-between">
        <h1>{detail.title}</h1>
        <div className="form-row">
          <span className="badge">{stateLabel(detail.state)}</span>
          <span className="badge">
            {detail.exclusive ? "exclusive" : "shared"}
          </span>
          <Link href="/work">Work queue</Link>
        </div>
      </div>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}
      {lateDraft ? (
        <p className="banner banner-notice" role="status">
          Preserved draft:{" "}
          <RefLink
            projectId={detail.projectId}
            ref={lateDraft}
            label="open revision"
          />
        </p>
      ) : null}
      {notice ? (
        <p className="banner banner-notice" role="status">
          {notice}
        </p>
      ) : null}

      <section className="card" aria-label="Task">
        <h2>Task</h2>
        <p>
          <Link href={`/projects/${encodeURIComponent(detail.projectId)}`}>
            Project {shortId(detail.projectId)}
          </Link>
        </p>
        <p>
          <span className="muted">Topic: </span>
          {detail.topic ?? "—"}
        </p>
        <p>
          <span className="muted">Skill: </span>
          {detail.skill ?? "—"}
        </p>
        <p>
          <span className="muted">Estimate: </span>
          {detail.estimatedMinutes === null
            ? "—"
            : `${detail.estimatedMinutes} minutes`}
        </p>
        <p>
          <span className="muted">Allocated by: </span>
          {detail.allocatedByActorId === null
            ? "—"
            : shortId(detail.allocatedByActorId)}
        </p>
        <p>
          <span className="muted">Created: </span>
          {formatDateTime(detail.createdAt)}
        </p>
        {detail.baseRevisionRef === null ? (
          <p className="muted">Base revision is not readable.</p>
        ) : (
          <p>
            <span className="muted">Base: </span>
            <RefLink
              projectId={detail.projectId}
              ref={detail.baseRevisionRef}
              label="revision"
            />
          </p>
        )}
        {detail.proposalRef === null ? null : (
          <p>
            <span className="muted">Proposal: </span>
            <RefLink
              projectId={detail.projectId}
              ref={detail.proposalRef}
              label="revision"
            />
          </p>
        )}
        {detail.evidenceRef === null ? null : (
          <p>
            <span className="muted">Evidence: </span>
            <RefLink
              projectId={detail.projectId}
              ref={detail.evidenceRef}
              label="revision"
            />
          </p>
        )}
      </section>

      <section className="card" aria-label="Claim">
        <h2>Claim</h2>
        {claim === null ? (
          <p className="muted">No claim yet.</p>
        ) : (
          <>
            <p>
              Generation {claim.generation} · {claim.state}
              {claim.isLive ? " · live" : " · not live"}
            </p>
            <p className="muted">
              {claim.claimantKind} {shortId(claim.claimantId)} · claimed{" "}
              {formatDateTime(claim.claimedAt)} · expires{" "}
              {formatDateTime(claim.expiresAt)}
            </p>
          </>
        )}
        <Field>
          <FieldLabel>Lease seconds</FieldLabel>
          <Input
            name="leaseSeconds"
            type="number"
            min={1}
            value={leaseSeconds}
            onValueChange={setLeaseSeconds}
          />
        </Field>
        <Field>
          <FieldLabel>Extend seconds</FieldLabel>
          <Input
            name="extendSeconds"
            type="number"
            min={1}
            value={extendSeconds}
            onValueChange={setExtendSeconds}
          />
        </Field>
        <div className="form-row">
          <Button type="button" disabled={busy || finished} onClick={onClaim}>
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
            type="button"
            disabled={busy || claim === null}
            onClick={() => {
              if (claim !== null) onExpire(claim);
            }}
          >
            Expire
          </Button>
        </div>
      </section>

      <section className="card" aria-label="Work">
        <h2>Work</h2>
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
          <fieldset className="form-stack">
            <legend>Checkpoint notes</legend>
            {noteFields.map((field) => (
              <Field key={field.key}>
                <FieldLabel>{field.label}</FieldLabel>
                <Textarea
                  name={field.key}
                  required
                  rows={3}
                  value={note[field.key]}
                  onValueChange={(value) =>
                    setNote((current) => ({ ...current, [field.key]: value }))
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
              Save checkpoint
            </Button>
            <Button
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
      </section>

      <section className="card" aria-label="Claims">
        <h2>Claims</h2>
        {detail.reservations.length === 0 ? (
          <p className="muted">No claims yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Generation</th>
                  <th scope="col">State</th>
                  <th scope="col">Claimant</th>
                  <th scope="col">Claimed</th>
                  <th scope="col">Expires</th>
                  <th scope="col">Checkpoint</th>
                  <th scope="col">Submitted</th>
                </tr>
              </thead>
              <tbody>
                {detail.reservations.map((reservation) => (
                  <tr key={reservation.reservationId}>
                    <td>{reservation.generation}</td>
                    <td>
                      {reservation.state}
                      {reservation.isLive ? " · live" : ""}
                    </td>
                    <td>
                      {reservation.claimantKind}{" "}
                      {shortId(reservation.claimantId)}
                    </td>
                    <td>{formatDateTime(reservation.claimedAt)}</td>
                    <td>{formatDateTime(reservation.expiresAt)}</td>
                    <td>
                      {reservation.checkpointRef === null ? (
                        "—"
                      ) : (
                        <RefLink
                          projectId={detail.projectId}
                          ref={reservation.checkpointRef}
                          label="revision"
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
                          label="revision"
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Checkpoints">
        <h2>Checkpoints</h2>
        {detail.checkpoints.length === 0 ? (
          <p className="muted">No checkpoints yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {detail.checkpoints.map((checkpoint) => (
              <li key={checkpoint.checkpointId}>
                <div className="row-between">
                  <span>Generation {checkpoint.generation}</span>
                  <span className="muted">
                    {formatDateTime(checkpoint.createdAt)}
                  </span>
                </div>
                <p>
                  <RefLink
                    projectId={detail.projectId}
                    ref={checkpoint.revisionRef}
                    label="Revision"
                  />
                </p>
                {checkpoint.note === null ? (
                  <p className="muted">No notes.</p>
                ) : (
                  <dl>
                    {noteFields.map((field) => (
                      <div key={field.key}>
                        <dt className="muted">{field.label}</dt>
                        <dd>{checkpoint.note?.[field.key] ?? ""}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Preserved late drafts">
        <h2>Preserved late drafts</h2>
        {detail.lateDrafts.length === 0 ? (
          <p className="muted">No late drafts.</p>
        ) : (
          <ul className="plain-list record-list">
            {detail.lateDrafts.map((draft) => (
              <li key={draft.lateDraftId}>
                <div className="row-between">
                  <RefLink
                    projectId={detail.projectId}
                    ref={draft.draftRef}
                    label="Draft revision"
                  />
                  <span className="muted">
                    {formatDateTime(draft.createdAt)}
                  </span>
                </div>
                <p className="muted">
                  {shortId(draft.actorId)} · {draft.reason}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
