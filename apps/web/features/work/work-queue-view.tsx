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
import type { ComponentType, FormEvent } from "react";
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
  CheckIcon,
  ClockIcon,
  EvidenceIcon,
  FilterIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  TagIcon,
  ToolIcon,
  UserIcon,
  WorkIcon,
} from "../../components/icons";
import { MetaItem, MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import type { VisibleProject } from "../account/api";
import { errorMessage, listProjects } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import type { Availability, TaskState, WorkQueueItem } from "./api";
import "./work.css";
import {
  claimStateLabel,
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
  { value: "claimable", label: "Ready to claim" },
  { value: "open", label: "Open" },
  { value: "claimed", label: "Claimed" },
  { value: "checkpointed", label: "Progress saved" },
  { value: "submitted", label: "Submitted" },
  { value: "completed", label: "Completed" },
];

const exclusiveItems = [
  { value: "true", label: "One person at a time" },
  { value: "false", label: "Several people at once" },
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

type StatePresentation = {
  tone: StatusTone;
  icon: StatusIcon;
  Glyph: ComponentType<{ size?: number }>;
};

const STATE_PRESENTATION: Record<TaskState, StatePresentation> = {
  open: { tone: "info", icon: "play", Glyph: PlayIcon },
  claimed: { tone: "warning", icon: "clock", Glyph: ClockIcon },
  checkpointed: { tone: "warning", icon: "pause", Glyph: PauseIcon },
  submitted: { tone: "success", icon: "check", Glyph: CheckIcon },
  completed: { tone: "success", icon: "check", Glyph: CheckIcon },
};

const STATE_ORDER: TaskState[] = [
  "open",
  "claimed",
  "checkpointed",
  "submitted",
  "completed",
];

function StateIcon({ state }: { state: TaskState }) {
  const { tone, Glyph } = STATE_PRESENTATION[state];
  return (
    <span className="work-state-icon" data-tone={tone}>
      <Glyph size={16} />
    </span>
  );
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
      setError("Choose a project and a starting version.");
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
    { value: "", label: "All projects you can see" },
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

  const stateCounts = STATE_ORDER.map((state) => ({
    state,
    count: items.filter((item) => item.state === state).length,
  }));

  return (
    <>
      <PageHeader
        icon={
          <span className="work-state-icon" data-size="40" data-tone="info">
            <WorkIcon size={22} />
          </span>
        }
        title="Work queue"
      />
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      <StatRow>
        {stateCounts.map(({ state, count }) => {
          const presentation = STATE_PRESENTATION[state];
          const Glyph = presentation.Glyph;
          return (
            <StatTile
              icon={<Glyph size={16} />}
              key={state}
              label={stateLabel(state)}
              tone={presentation.tone}
              value={count}
            />
          );
        })}
      </StatRow>

      <div className="split">
        <div className="flow">
          <Section icon={<FilterIcon />} label="Filters" title="Filters">
            <form className="filter-bar" onSubmit={onApplyFilters}>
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
                <FieldLabel>Longest time (minutes)</FieldLabel>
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
                <FieldLabel>Claimed by (ID)</FieldLabel>
                <Input
                  name="ownerActorId"
                  value={filters.ownerActorId}
                  onValueChange={(value) =>
                    patchFilters({ ownerActorId: value })
                  }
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
          </Section>

          <Section
            actions={
              <span className="muted">
                {items.length} task{items.length === 1 ? "" : "s"}
              </span>
            }
            count={items.length}
            icon={<WorkIcon />}
            label="Tasks"
            title="Tasks"
          >
            {items.length === 0 ? (
              <EmptyState icon={<WorkIcon />}>
                No tasks match these filters.
              </EmptyState>
            ) : (
              <ul className="plain-list record-list work-rows">
                {items.map((task) => {
                  const presentation = STATE_PRESENTATION[task.state];
                  return (
                    <li className="item-row" key={task.taskId}>
                      <StateIcon state={task.state} />
                      <div className="record-main">
                        <Link
                          className="item-title"
                          href={`/work/${encodeURIComponent(task.taskId)}`}
                        >
                          {task.title}
                        </Link>
                        <MetaRow>
                          <MetaItem icon={<TagIcon />}>
                            {task.topic ?? "no topic"}
                          </MetaItem>
                          <MetaItem icon={<ClockIcon />}>
                            {task.estimatedMinutes === null
                              ? "no estimate"
                              : `${task.estimatedMinutes} min`}
                          </MetaItem>
                          <MetaItem icon={<ToolIcon />}>
                            {task.skill ?? "no skill"}
                          </MetaItem>
                          <MetaItem icon={<UserIcon />}>
                            {`added by ${task.allocatedByActorId === null ? "unknown" : shortId(task.allocatedByActorId)}`}
                          </MetaItem>
                        </MetaRow>
                        {task.latestReservation === null ? (
                          <p className="muted">No claim yet.</p>
                        ) : (
                          <p className="muted">
                            Claim number {task.latestReservation.generation} ·{" "}
                            {claimStateLabel(
                              task.latestReservation,
                            ).toLowerCase()}{" "}
                            · expires{" "}
                            <DateTime
                              value={task.latestReservation.expiresAt}
                            />
                          </p>
                        )}
                        {task.lateDraftCount > 0 ? (
                          <p className="muted">
                            <AlertIcon size={12} /> {task.lateDraftCount} draft
                            {task.lateDraftCount === 1 ? "" : "s"} saved after
                            the claim ended
                          </p>
                        ) : null}
                        {task.evidenceRef === null ? null : (
                          <p>
                            <Link
                              className="text-link"
                              href={revisionPath(
                                task.projectId,
                                task.evidenceRef,
                              )}
                            >
                              <EvidenceIcon size={14} />
                              Evidence
                            </Link>
                          </p>
                        )}
                      </div>
                      <span className="work-row-badges">
                        <StatusBadge
                          icon={presentation.icon}
                          tone={presentation.tone}
                        >
                          {stateLabel(task.state)}
                        </StatusBadge>
                        {task.claimable ? (
                          <StatusBadge icon="play" tone="info">
                            Ready to claim
                          </StatusBadge>
                        ) : null}
                        {task.exclusive ? null : (
                          <StatusBadge>Several people at once</StatusBadge>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>
        </div>

        <aside className="aside-panel" aria-label="Add a task">
          <Section icon={<PlusIcon />} title="Add a task">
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
                <FieldLabel>Starting version</FieldLabel>
                <Select
                  items={baseItems}
                  value={createBase}
                  onValueChange={(value) => setCreateBase(value ?? "")}
                >
                  <SelectTrigger aria-label="Starting version">
                    <SelectValue placeholder="Choose a version" />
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
                <FieldLabel>Who can work on it</FieldLabel>
                <Select
                  items={exclusiveItems}
                  value={createExclusive}
                  onValueChange={(value) => setCreateExclusive(value ?? "true")}
                >
                  <SelectTrigger aria-label="Who can work on it">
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
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Create task
                </Button>
              </div>
            </form>
          </Section>
        </aside>
      </div>
    </>
  );
}
