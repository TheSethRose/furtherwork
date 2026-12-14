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
import type { Account, VisibleProject } from "../account/api";
import {
  createProject,
  errorMessage,
  getMe,
  listProjects,
} from "../account/api";

type Visibility = "public" | "private";

const visibilityItems = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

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
          throw new Error("Enter a number for minimum independent reviewers.");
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

  return (
    <>
      <h1>Projects</h1>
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

      {projects.length === 0 ? (
        <p className="muted">No projects visible.</p>
      ) : (
        <div className="stack">
          {projects.map((project) => (
            <article className="card" key={project.id}>
              <div className="row-between">
                <h2>
                  <Link href={`/projects/${encodeURIComponent(project.id)}`}>
                    {project.title}
                  </Link>
                </h2>
                <div className="form-row">
                  <span className="badge">{project.visibility}</span>
                  {project.role ? (
                    <span className="badge">{project.role}</span>
                  ) : null}
                </div>
              </div>
              <p>
                <span className="muted">Evidence criteria: </span>
                {project.policy.evidenceCriteria || "—"}
              </p>
              <p>
                <span className="muted">Minimum independent reviewers: </span>
                {project.policy.minIndependentReviewers}
              </p>
              {project.policy.permittedTools.length > 0 ? (
                <p>
                  <span className="muted">Permitted tools: </span>
                  {project.policy.permittedTools.join(", ")}
                </p>
              ) : null}
              {project.role ? (
                <p>
                  <Link
                    href={`/projects/${encodeURIComponent(project.id)}/members`}
                  >
                    Members
                  </Link>
                </p>
              ) : null}
            </article>
          ))}
        </div>
      )}

      {account ? (
        <section className="card" aria-label="New project">
          <h2>New project</h2>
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
              <FieldLabel>Participation rules</FieldLabel>
              <Textarea
                name="participationRules"
                required
                value={participationRules}
                onValueChange={setParticipationRules}
              />
            </Field>
            <Field>
              <FieldLabel>Permitted tools (comma-separated)</FieldLabel>
              <Input
                name="permittedTools"
                value={permittedToolsText}
                onValueChange={setPermittedToolsText}
              />
            </Field>
            <Field>
              <FieldLabel>Evidence criteria</FieldLabel>
              <Textarea
                name="evidenceCriteria"
                required
                value={evidenceCriteria}
                onValueChange={setEvidenceCriteria}
              />
            </Field>
            <Field>
              <FieldLabel>Minimum independent reviewers</FieldLabel>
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
              <Button type="submit" disabled={busy}>
                Create project
              </Button>
            </div>
          </form>
        </section>
      ) : null}
    </>
  );
}
