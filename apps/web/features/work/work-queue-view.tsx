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
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import type { VisibleProject } from "../account/api";
import { errorMessage, formatDateTime, listProjects } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import type { Availability, WorkQueueItem } from "./api";
import {
  createTask,
  listWorkQueue,
  newOperationId,
  revisionPath,
  shortId,
  stateLabel,
} from "./api";

type AvailabilityFilter = Availability | "all";

type Filters = {
  projectId: string;
  topic: string;
  maxMinutes: string;
  skill: string;
  ownerActorId: string;
  availability: AvailabilityFilter;
  limit: string;
};

const defaultFilters: Filters = {
  projectId: "",
  topic: "",
  maxMinutes: "",
  skill: "",
  ownerActorId: "",
  availability: "all",
  limit: "50",
};

const availabilityFilters = [
  { value: "all", label: "Any state" },
  { value: "claimable", label: "Claimable" },
  { value: "open", label: "Open" },
  { value: "claimed", label: "Claimed" },
  { value: "checkpointed", label: "Checkpointed" },
  { value: "submitted", label: "Submitted" },
  { value: "completed", label: "Completed" },
];

const exclusiveItems = [
  { value: "true", label: "One contributor at a time" },
  { value: "false", label: "Shared claims allowed" },
];

const limitItems = [
  { value: "25", label: "25" },
  { value: "50", label: "50" },
  { value: "100", label: "100" },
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

function recordLabel(record: RecordSummary): string {
  return `${record.kind} · ${record.title} · ${shortId(record.ref.revisionId)}`;
}

export function WorkQueueView() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [items, setItems] = useState<WorkQueueItem[]>([]);
  const [filters, setFilters] = useState<Filters>(defaultFilters);
  const [applied, setApplied] = useState<Filters>(defaultFilters);

  const [createProject, setCreateProject] = useState("");
  const [createTitle, setCreateTitle] = useState("");
  const [createBase, setCreateBase] = useState("");
  const [createProposal, setCreateProposal] = useState("");
  const [createTopic, setCreateTopic] = useState("");
  const [createMinutes, setCreateMinutes] = useState("");
  const [createSkill, setCreateSkill] = useState("");
  const [createExclusive, setCreateExclusive] = useState("true");
  const [createOp, setCreateOp] = useState(newOperationId);
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [recordsProject, setRecordsProject] = useState("");

  const load = useCallback(async (next: Filters) => {
    const result = await listWorkQueue({
      projectId: next.projectId,
      topic: next.topic.trim(),
      maxMinutes: numberOrUndefined(next.maxMinutes),
      skill: next.skill.trim(),
      ownerActorId: next.ownerActorId.trim(),
      availability: next.availability === "all" ? undefined : next.availability,
      limit: numberOrUndefined(next.limit),
    });
    setItems(result.items);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load(applied);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applied, load]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await listProjects();
        if (!cancelled) setProjects(result.projects);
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
    if (createProject === "" || createProject === recordsProject) return;
    let cancelled = false;
    (async () => {
      try {
        const result = await listRecords(createProject, undefined, 100);
        if (!cancelled) {
          setRecords(result.records);
          setRecordsProject(createProject);
        }
      } catch (loadError) {
        if (!cancelled) {
          setRecords([]);
          setRecordsProject(createProject);
          setError(errorMessage(loadError));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [createProject, recordsProject]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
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

  function onCreateTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const baseRef = parseRefKey(createBase);
    if (createProject === "" || baseRef === null) {
      setError("Choose a project and a base revision.");
      return;
    }
    const proposalRef =
      createProposal === "" ? null : parseRefKey(createProposal);
    if (createProposal !== "" && proposalRef === null) {
      setError("Choose a proposal or leave it empty.");
      return;
    }
    void run(async () => {
      const created = await createTask(createProject, {
        operationId: createOp,
        title: createTitle.trim(),
        baseRevisionRef: baseRef,
        ...(proposalRef !== null ? { proposalRef } : {}),
        exclusive: createExclusive === "true",
        topic: createTopic.trim(),
        estimatedMinutes: numberOrUndefined(createMinutes),
        skill: createSkill.trim(),
      });
      setCreateOp(newOperationId());
      setCreateTitle("");
      setCreateBase("");
      setCreateProposal("");
      setCreateTopic("");
      setCreateMinutes("");
      setCreateSkill("");
      router.push(`/work/${encodeURIComponent(created.taskId)}`);
    });
  }

  const projectItems = [
    { value: "", label: "Every readable project" },
    ...projects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const createProjectItems = [
    { value: "", label: "Choose a project" },
    ...projects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const baseItems = records.map((record) => ({
    value: refKey(record.ref),
    label: recordLabel(record),
  }));
  const proposalItems = records
    .filter((record) => record.kind === "proposal")
    .map((record) => ({
      value: refKey(record.ref),
      label: recordLabel(record),
    }));

  if (loading) return <p>Loading…</p>;

  return (
    <>
      <div className="row-between">
        <h1>Work queue</h1>
        <Link href="/projects">Projects</Link>
      </div>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card" aria-label="Filters">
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
            <FieldLabel>Topic</FieldLabel>
            <Input
              name="topic"
              value={filters.topic}
              onValueChange={(value) => patchFilters({ topic: value })}
            />
          </Field>
          <Field>
            <FieldLabel>Longest estimate (minutes)</FieldLabel>
            <Input
              name="maxMinutes"
              type="number"
              min={1}
              value={filters.maxMinutes}
              onValueChange={(value) => patchFilters({ maxMinutes: value })}
            />
          </Field>
          <Field>
            <FieldLabel>Skill</FieldLabel>
            <Input
              name="skill"
              value={filters.skill}
              onValueChange={(value) => patchFilters({ skill: value })}
            />
          </Field>
          <Field>
            <FieldLabel>Owner actor ID</FieldLabel>
            <Input
              name="ownerActorId"
              value={filters.ownerActorId}
              onValueChange={(value) => patchFilters({ ownerActorId: value })}
            />
          </Field>
          <Field>
            <FieldLabel>Availability</FieldLabel>
            <Select
              items={availabilityFilters}
              value={filters.availability}
              onValueChange={(value) =>
                patchFilters({
                  availability: (value ?? "all") as AvailabilityFilter,
                })
              }
            >
              <SelectTrigger aria-label="Availability">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {availabilityFilters.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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

      <section className="card" aria-label="Tasks">
        <div className="row-between">
          <h2>Tasks</h2>
          <span className="muted">
            {items.length} task{items.length === 1 ? "" : "s"}
          </span>
        </div>
        {items.length === 0 ? (
          <p className="muted">No tasks match these filters.</p>
        ) : (
          <ul className="plain-list record-list">
            {items.map((task) => (
              <li key={task.taskId}>
                <div className="row-between">
                  <Link href={`/work/${encodeURIComponent(task.taskId)}`}>
                    {task.title}
                  </Link>
                  <span className="form-row">
                    <span className="badge">{stateLabel(task.state)}</span>
                    {task.claimable ? (
                      <span className="badge">claimable</span>
                    ) : null}
                    {task.exclusive ? null : (
                      <span className="badge">shared</span>
                    )}
                  </span>
                </div>
                <p className="muted">
                  {[
                    task.topic ?? "no topic",
                    task.estimatedMinutes === null
                      ? "no estimate"
                      : `${task.estimatedMinutes} min`,
                    task.skill ?? "no skill",
                    `allocated by ${task.allocatedByActorId === null ? "unknown" : shortId(task.allocatedByActorId)}`,
                  ].join(" · ")}
                </p>
                {task.latestReservation === null ? (
                  <p className="muted">No claim yet.</p>
                ) : (
                  <p className="muted">
                    claim {task.latestReservation.generation} ·{" "}
                    {task.latestReservation.state}
                    {task.latestReservation.isLive ? " · live" : ""} · expires{" "}
                    {formatDateTime(task.latestReservation.expiresAt)}
                  </p>
                )}
                {task.lateDraftCount > 0 ? (
                  <p className="muted">
                    {task.lateDraftCount} preserved late draft
                    {task.lateDraftCount === 1 ? "" : "s"}
                  </p>
                ) : null}
                {task.evidenceRef === null ? null : (
                  <p>
                    <Link href={revisionPath(task.projectId, task.evidenceRef)}>
                      Evidence
                    </Link>
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Allocate capacity">
        <h2>Allocate capacity</h2>
        <form className="form-stack" onSubmit={onCreateTask}>
          <Field>
            <FieldLabel>Project</FieldLabel>
            <Select
              items={createProjectItems}
              value={createProject}
              onValueChange={(value) => {
                setCreateProject(value ?? "");
                setCreateBase("");
                setCreateProposal("");
              }}
            >
              <SelectTrigger aria-label="Project">
                <SelectValue placeholder="Choose a project" />
              </SelectTrigger>
              <SelectContent>
                {createProjectItems.map((item) => (
                  <SelectItem key={item.value || "none"} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Base revision</FieldLabel>
            <Select
              items={baseItems}
              value={createBase}
              onValueChange={(value) => setCreateBase(value ?? "")}
            >
              <SelectTrigger aria-label="Base revision">
                <SelectValue placeholder="Choose a revision" />
              </SelectTrigger>
              <SelectContent>
                {baseItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Proposal</FieldLabel>
            <Select
              items={proposalItems}
              value={createProposal}
              onValueChange={(value) => setCreateProposal(value ?? "")}
            >
              <SelectTrigger aria-label="Proposal">
                <SelectValue placeholder="No proposal" />
              </SelectTrigger>
              <SelectContent>
                {proposalItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Title</FieldLabel>
            <Input
              name="taskTitle"
              required
              value={createTitle}
              onValueChange={setCreateTitle}
            />
          </Field>
          <Field>
            <FieldLabel>Topic</FieldLabel>
            <Input
              name="taskTopic"
              value={createTopic}
              onValueChange={setCreateTopic}
            />
          </Field>
          <Field>
            <FieldLabel>Estimated minutes</FieldLabel>
            <Input
              name="estimatedMinutes"
              type="number"
              min={1}
              value={createMinutes}
              onValueChange={setCreateMinutes}
            />
          </Field>
          <Field>
            <FieldLabel>Skill</FieldLabel>
            <Input
              name="taskSkill"
              value={createSkill}
              onValueChange={setCreateSkill}
            />
          </Field>
          <Field>
            <FieldLabel>Claim model</FieldLabel>
            <Select
              items={exclusiveItems}
              value={createExclusive}
              onValueChange={(value) => setCreateExclusive(value ?? "true")}
            >
              <SelectTrigger aria-label="Claim model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {exclusiveItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Create task
            </Button>
          </div>
        </form>
      </section>
    </>
  );
}
