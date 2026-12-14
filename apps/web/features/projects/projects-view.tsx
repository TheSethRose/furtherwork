"use client";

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
import { VisibilityBadge } from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  ClockIcon,
  GlobeIcon,
  LockIcon,
  PlusIcon,
  ProjectsIcon,
  ReviewsIcon,
  ToolIcon,
  UserIcon,
  UsersIcon,
} from "../../components/icons";
import { MetaItem, MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { StatRow, StatTile } from "../../components/stats";
import type { Account, VisibleProject } from "../account/api";
import {
  createProject,
  errorMessage,
  getMe,
  listProjects,
} from "../account/api";
import {
  FormPanel,
  hasSideColumn,
  ProjectIcon,
  RoleBadge,
} from "./project-parts";
import "../records/views-a.css";

type Visibility = "public" | "private";

const visibilityItems = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

function ProjectRow({ project }: { project: VisibleProject }) {
  const { policy } = project;
  return (
    <li className="item-row project-row">
      <ProjectIcon />
      <article className="project-main">
        <h2>
          <Link href={`/projects/${encodeURIComponent(project.id)}`}>
            {project.title}
          </Link>
        </h2>
        <p className="project-criteria">
          <span className="muted">What counts as evidence: </span>
          {policy.evidenceCriteria || "—"}
        </p>
        <MetaRow>
          <MetaItem icon={<ReviewsIcon size={14} />}>
            Fewest independent reviewers: {policy.minIndependentReviewers}
          </MetaItem>
          <MetaItem icon={<ClockIcon size={14} />} label="Created">
            <DateTime dateOnly value={project.createdAt} />
          </MetaItem>
          {project.role ? (
            <Link
              className="text-link"
              href={`/projects/${encodeURIComponent(project.id)}/members`}
            >
              <UsersIcon size={14} />
              Members
            </Link>
          ) : null}
          {policy.permittedTools.length > 0 ? (
            <MetaItem icon={<ToolIcon size={14} />}>
              Allowed tools: {policy.permittedTools.join(", ")}
            </MetaItem>
          ) : null}
        </MetaRow>
      </article>
      <span className="chip-row">
        <VisibilityBadge visibility={project.visibility} />
        {project.role ? <RoleBadge role={project.role} /> : null}
      </span>
    </li>
  );
}

export function ProjectsView() {
  const [loading, setLoading] = useState(true);
  const [account, setAccount] = useState<Account | null>(null);
  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [title, setTitle] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [participationRules, setParticipationRules] = useState("");
  const [permittedToolsText, setPermittedToolsText] = useState("");
  const [evidenceCriteria, setEvidenceCriteria] = useState("");
  const [minReviewersText, setMinReviewersText] = useState("1");

  const load = useCallback(async () => {
    const [me, list] = await Promise.all([getMe(), listProjects()]);
    setAccount(me.account);
    setProjects(list.projects);
  }, []);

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

  function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    void (async () => {
      try {
        const permittedTools = permittedToolsText
          .split(",")
          .map((tool) => tool.trim())
          .filter((tool) => tool.length > 0);
        const minIndependentReviewers = Number.parseInt(minReviewersText, 10);
        if (!Number.isFinite(minIndependentReviewers)) {
          throw new Error(
            "Enter a number for the fewest independent reviewers.",
          );
        }
        await createProject({
          title: title.trim(),
          visibility,
          participationRules,
          permittedTools,
          evidenceCriteria,
          minIndependentReviewers,
        });
        setTitle("");
        setParticipationRules("");
        setPermittedToolsText("");
        setEvidenceCriteria("");
        setMinReviewersText("1");
        setVisibility("private");
        await load();
        setNotice("Project created.");
      } catch (createError) {
        setError(errorMessage(createError));
      } finally {
        setBusy(false);
      }
    })();
  }

  if (loading) {
    return <p>Loading…</p>;
  }

  const publicCount = projects.filter(
    (project) => project.visibility === "public",
  ).length;

  const list =
    projects.length === 0 ? (
      <EmptyState icon={<ProjectsIcon />}>No projects visible.</EmptyState>
    ) : (
      <div className="flow project-flow">
        <StatRow>
          <StatTile
            icon={<ProjectsIcon />}
            label="Projects"
            tone="info"
            value={projects.length}
          />
          <StatTile icon={<GlobeIcon />} label="Public" value={publicCount} />
          <StatTile
            icon={<LockIcon />}
            label="Private"
            value={projects.length - publicCount}
          />
          {account ? (
            <StatTile
              icon={<UserIcon />}
              label="You belong to"
              value={projects.filter((project) => project.role).length}
            />
          ) : null}
        </StatRow>
        <ul className="plain-list record-list">
          {projects.map((project) => (
            <ProjectRow key={project.id} project={project} />
          ))}
        </ul>
      </div>
    );

  return (
    <>
      <PageHeader icon={<ProjectIcon size={40} />} title="Projects" />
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

      {account ? (
        <div className="split record-split">
          {list}
          <aside className="aside-panel">
            <FormPanel
              defaultOpen={hasSideColumn()}
              icon={<PlusIcon />}
              title="New project"
            >
              <form className="form-stack" onSubmit={onCreate}>
                <Field>
                  <FieldLabel>Title</FieldLabel>
                  <Input
                    name="title"
                    required
                    value={title}
                    onValueChange={setTitle}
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
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="public">Public</SelectItem>
                      <SelectItem value="private">Private</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel>How people can take part</FieldLabel>
                  <Textarea
                    name="participationRules"
                    required
                    value={participationRules}
                    onValueChange={setParticipationRules}
                  />
                </Field>
                <Field>
                  <FieldLabel>Allowed tools (comma-separated)</FieldLabel>
                  <Input
                    name="permittedTools"
                    value={permittedToolsText}
                    onValueChange={setPermittedToolsText}
                  />
                </Field>
                <Field>
                  <FieldLabel>What counts as evidence</FieldLabel>
                  <Textarea
                    name="evidenceCriteria"
                    required
                    value={evidenceCriteria}
                    onValueChange={setEvidenceCriteria}
                  />
                </Field>
                <Field>
                  <FieldLabel>Fewest independent reviewers</FieldLabel>
                  <Input
                    name="minIndependentReviewers"
                    type="number"
                    min={0}
                    required
                    value={minReviewersText}
                    onValueChange={setMinReviewersText}
                  />
                </Field>
                <div>
                  <Button data-variant="solid" type="submit" disabled={busy}>
                    Create project
                  </Button>
                </div>
              </form>
            </FormPanel>
          </aside>
        </div>
      ) : (
        list
      )}
    </>
  );
}
