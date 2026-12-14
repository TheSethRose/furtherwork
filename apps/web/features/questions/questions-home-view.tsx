"use client";

import { Button } from "@ui-sdk/react/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
  VisibilityBadge,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  ClockIcon,
  PlusIcon,
  ProjectsIcon,
  QuestionIcon,
  ReviewsIcon,
  WorkIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { Count, Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { getMe, listProjects } from "../account/api";
import { ProjectIcon } from "../projects/project-parts";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import {
  listProjectConclusions,
  listReviewQueue,
  type ProjectConclusion,
  type ReviewQueueItem,
} from "../review/api";
import { listWorkQueue, type WorkQueueItem } from "../work/api";
import "../records/views-a.css";

/** The most questions this page loads from one project. */
const PER_PROJECT = 20;

type StageKey =
  | "needs_recheck"
  | "waiting_review"
  | "in_progress"
  | "open"
  | "answered";

const STAGES: Record<
  StageKey,
  { label: string; tone: StatusTone; icon: StatusIcon; priority: number }
> = {
  needs_recheck: {
    label: "Needs recheck",
    tone: "danger",
    icon: "alert",
    priority: 0,
  },
  waiting_review: {
    label: "Waiting for review",
    tone: "warning",
    icon: "clock",
    priority: 1,
  },
  in_progress: {
    label: "In progress",
    tone: "info",
    icon: "clock",
    priority: 2,
  },
  open: {
    label: "Open",
    tone: "neutral",
    icon: "info",
    priority: 3,
  },
  answered: {
    label: "Answered",
    tone: "success",
    icon: "check",
    priority: 4,
  },
};

type QuestionEntry = {
  projectId: string;
  projectTitle: string;
  record: RecordSummary;
  stage: StageKey;
};

type ProjectCount = { id: string; title: string; count: number };

function countByProject(entries: QuestionEntry[]): ProjectCount[] {
  const counts = new Map<string, ProjectCount>();
  for (const { projectId, projectTitle } of entries) {
    const seen = counts.get(projectId);
    if (seen === undefined) {
      counts.set(projectId, { id: projectId, title: projectTitle, count: 1 });
    } else {
      seen.count += 1;
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
}

function deriveStage(
  record: RecordSummary,
  conclusions: ProjectConclusion[],
  reviews: ReviewQueueItem[],
  tasks: WorkQueueItem[],
): StageKey {
  const recordId = record.ref.recordId;
  const linked = conclusions.filter(
    (item) => item.questionRef?.recordId === recordId,
  );
  if (linked.some((item) => item.state === "pending-recheck")) {
    return "needs_recheck";
  }
  const hasReview =
    linked.some((item) => item.state === "under-review") ||
    reviews.some(
      (item) =>
        item.subject.ref.recordId === recordId &&
        (item.state === "requested" || item.state === "in-progress"),
    );
  if (hasReview) return "waiting_review";
  if (linked.some((item) => item.state === "accepted")) {
    return "answered";
  }
  const hasWork =
    record.incomingLinkCount + record.outgoingLinkCount > 0 ||
    tasks.some((item) => item.baseRevisionRef?.recordId === recordId);
  return hasWork ? "in_progress" : "open";
}

type ProjectItem = Awaited<ReturnType<typeof listProjects>>["projects"][number];

export function QuestionsHomeView() {
  const router = useRouter();
  const [signedIn, setSignedIn] = useState(false);
  const [allProjects, setAllProjects] = useState<ProjectItem[]>([]);
  const [entries, setEntries] = useState<QuestionEntry[]>([]);
  const [waitingReviewCount, setWaitingReviewCount] = useState(0);
  const [needsRecheckCount, setNeedsRecheckCount] = useState(0);
  const [openTasksCount, setOpenTasksCount] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [meResult, projectsResult, reviewsResult, workResult] =
          await Promise.allSettled([
            getMe(),
            listProjects(),
            listReviewQueue(),
            listWorkQueue({ availability: "claimable" }),
          ]);
        if (cancelled) return;
        const isSignedIn =
          meResult.status === "fulfilled" && meResult.value.account !== null;
        setSignedIn(isSignedIn);

        const projects =
          projectsResult.status === "fulfilled"
            ? projectsResult.value.projects
            : [];
        setAllProjects(projects);

        const reviewItems =
          reviewsResult.status === "fulfilled" ? reviewsResult.value.items : [];
        const workItems =
          workResult.status === "fulfilled" ? workResult.value.items : [];
        setWaitingReviewCount(reviewItems.length);
        setOpenTasksCount(workItems.length);

        const perProject = await Promise.allSettled(
          projects.map(async (project) => {
            const [recordsRes, conclusionsRes] = await Promise.allSettled([
              listRecords(project.id, "question", PER_PROJECT),
              listProjectConclusions(project.id),
            ]);
            const records =
              recordsRes.status === "fulfilled" ? recordsRes.value.records : [];
            const conclusions =
              conclusionsRes.status === "fulfilled"
                ? conclusionsRes.value.conclusions
                : [];
            return { project, records, conclusions };
          }),
        );
        if (cancelled) return;

        const all: QuestionEntry[] = [];
        let recheckTotal = 0;
        for (const result of perProject) {
          if (result.status !== "fulfilled") continue;
          const { project, records, conclusions } = result.value;
          recheckTotal += conclusions.filter(
            (item) => item.state === "pending-recheck",
          ).length;
          for (const record of records) {
            all.push({
              projectId: project.id,
              projectTitle: project.title,
              record,
              stage: deriveStage(record, conclusions, reviewItems, workItems),
            });
          }
        }
        all.sort((a, b) => {
          const priorityDiff =
            STAGES[a.stage].priority - STAGES[b.stage].priority;
          if (priorityDiff !== 0) return priorityDiff;
          return b.record.updatedAt.localeCompare(a.record.updatedAt);
        });
        setNeedsRecheckCount(recheckTotal);
        setEntries(all);
      } catch {
        // Quiet by design: the shell must render without errors when the
        // database is unconfigured or projects cannot be listed.
        if (!cancelled) {
          setEntries([]);
          setAllProjects([]);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const firstProject = allProjects[0];
  const headerAction = loading ? null : signedIn ? (
    firstProject ? (
      <Button
        data-variant="solid"
        onClick={() =>
          router.push(`/projects/${encodeURIComponent(firstProject.id)}`)
        }
        type="button"
      >
        <PlusIcon />
        Ask a question
      </Button>
    ) : (
      <Button
        data-variant="solid"
        onClick={() => router.push("/projects")}
        type="button"
      >
        <PlusIcon />
        New project
      </Button>
    )
  ) : (
    <Button
      data-variant="solid"
      onClick={() => router.push("/account")}
      type="button"
    >
      Sign in
    </Button>
  );

  const header = (
    <PageHeader
      actions={headerAction}
      icon={<KindIcon kind="question" size={40} />}
      title="Questions"
    />
  );

  if (loading) {
    return (
      <>
        {header}
        <p className="muted">Loading…</p>
      </>
    );
  }

  if (entries.length === 0) {
    return (
      <>
        {header}
        <EmptyState icon={<QuestionIcon />}>No questions to show.</EmptyState>
        <ol aria-label="How to start" className="start-steps">
          <li className="start-step" data-active="true">
            <span className="start-step-num">1</span>
            <div>
              <Link className="start-step-title" href="/projects">
                Create a project
              </Link>
              <span className="muted">Set rules and visibility</span>
            </div>
          </li>
          <li className="start-step">
            <span className="start-step-num">2</span>
            <div>
              <Link
                className="start-step-title"
                href={
                  firstProject
                    ? `/projects/${encodeURIComponent(firstProject.id)}`
                    : "/projects"
                }
              >
                Ask a question
              </Link>
              <span className="muted">State what counts as an answer</span>
            </div>
          </li>
          <li className="start-step">
            <span className="start-step-num">3</span>
            <div>
              <Link className="start-step-title" href="/agents">
                Add work or connect an agent
              </Link>
              <span className="muted">
                Record attempts and review independently
              </span>
            </div>
          </li>
        </ol>
      </>
    );
  }

  const projects = countByProject(entries);
  const more = projects.some((project) => project.count >= PER_PROJECT)
    ? "+"
    : "";

  return (
    <>
      {header}
      <StatRow>
        <StatTile
          href="/reviews"
          icon={<ReviewsIcon />}
          label="Waiting for review"
          tone={waitingReviewCount > 0 ? "warning" : "neutral"}
          value={waitingReviewCount}
        />
        <StatTile
          href="/reviews"
          icon={<AlertIcon />}
          label="Needs recheck"
          tone={needsRecheckCount > 0 ? "danger" : "neutral"}
          value={needsRecheckCount}
        />
        <StatTile
          href="/work"
          icon={<WorkIcon />}
          label="Open tasks"
          tone={openTasksCount > 0 ? "info" : "neutral"}
          value={openTasksCount}
        />
        <StatTile
          href="#questions"
          icon={<QuestionIcon />}
          label="Questions"
          tone="info"
          value={`${entries.length}${more}`}
        />
      </StatRow>

      <div className="split record-split">
        <Section
          count={entries.length}
          icon={<QuestionIcon />}
          id="questions"
          title="Active questions"
        >
          <ul className="plain-list record-list">
            {entries.map((entry) => {
              const stage = STAGES[entry.stage];
              return (
                <li className="item-row" key={entry.record.ref.revisionId}>
                  <KindIcon kind="question" />
                  <div>
                    <Link
                      className="item-title"
                      href={`/projects/${encodeURIComponent(entry.projectId)}/records/${encodeURIComponent(entry.record.ref.recordId)}`}
                    >
                      {entry.record.title}
                    </Link>
                    <MetaRow>
                      <MetaItem
                        icon={<ProjectsIcon size={14} />}
                        label="Project"
                      >
                        {entry.projectTitle}
                      </MetaItem>
                      <MetaItem icon={<ClockIcon size={14} />} label="Updated">
                        <DateTime value={entry.record.updatedAt} />
                      </MetaItem>
                    </MetaRow>
                  </div>
                  <div className="chip-row">
                    <StatusBadge icon={stage.icon} tone={stage.tone}>
                      {stage.label}
                    </StatusBadge>
                    {entry.record.visibility === "private" ? (
                      <VisibilityBadge visibility="private" />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>

        <aside className="aside-panel">
          <Section icon={<ProjectsIcon />} title="By project">
            <ul className="plain-list aside-projects">
              {projects.map((project) => (
                <li key={project.id}>
                  <ProjectIcon size={24} />
                  <Link href={`/projects/${encodeURIComponent(project.id)}`}>
                    {project.title}
                  </Link>
                  <Count value={project.count} />
                </li>
              ))}
            </ul>
          </Section>
        </aside>
      </div>
    </>
  );
}
