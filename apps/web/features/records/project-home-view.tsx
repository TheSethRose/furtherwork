"use client";

import type { RecordKind } from "@furtherwork/contracts";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { Role, VisibleProject } from "../account/api";
import { errorMessage, formatDateTime } from "../account/api";
import type { RecordSummary } from "./api";
import { canEdit, getProject, kindLabel, listRecords } from "./api";
import { RecordEditor } from "./record-editor";

type Filter = "all" | RecordKind;

const filterItems = [
  { value: "all", label: "All" },
  { value: "question", label: "Questions" },
  { value: "assumption", label: "Assumptions" },
  { value: "attempt", label: "Attempts" },
  { value: "evidence", label: "Evidence" },
  { value: "result", label: "Results" },
];

export function ProjectHomeView({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [project, setProject] = useState<VisibleProject | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [showNew, setShowNew] = useState(false);

  const load = useCallback(async () => {
    const [projectResult, recordsResult] = await Promise.all([
      getProject(projectId),
      listRecords(projectId, undefined, 100),
    ]);
    setProject(projectResult.project);
    setRole(projectResult.currentRole);
    setRecords(recordsResult.records);
  }, [projectId]);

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

  if (project === null) {
    return (
      <>
        {error ? (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted">Project not found.</p>
        )}
        <p>
          <Link href="/projects">Projects</Link>
        </p>
      </>
    );
  }

  const filtered =
    filter === "all"
      ? records
      : records.filter((record) => record.kind === filter);
  const editable = canEdit(role);

  return (
    <>
      <div className="row-between">
        <h1>{project.title}</h1>
        <div className="form-row">
          <span className="badge">{project.visibility}</span>
          {role ? <span className="badge">{role}</span> : null}
        </div>
      </div>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card" aria-label="Project policy">
        <p>
          <span className="muted">Participation rules: </span>
          {project.policy.participationRules || "—"}
        </p>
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
        <p>
          <span className="muted">Human decision required: </span>
          {project.policy.requireHumanDecision ? "Yes" : "No"}
        </p>
        <p>
          <Link href={`/projects/${encodeURIComponent(projectId)}/members`}>
            Members
          </Link>{" "}
          ·{" "}
          <Link href={`/projects/${encodeURIComponent(projectId)}/methods`}>
            Methods &amp; tools
          </Link>
        </p>
      </section>

      {editable ? (
        <section aria-label="New record">
          {showNew ? (
            <>
              <h2>New record</h2>
              <RecordEditor
                mode="create"
                projectId={projectId}
                initialKind="question"
                onCancel={() => setShowNew(false)}
                onCreated={(ref) => {
                  setShowNew(false);
                  router.push(
                    `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}`,
                  );
                }}
              />
            </>
          ) : (
            <Button type="button" onClick={() => setShowNew(true)}>
              New question
            </Button>
          )}
        </section>
      ) : null}

      <section className="card" aria-label="Records">
        <div className="row-between">
          <h2>Records</h2>
          <Field>
            <FieldLabel>Filter</FieldLabel>
            <Select
              items={filterItems}
              value={filter}
              onValueChange={(value) => {
                if (value !== null) setFilter(value as Filter);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {filterItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        {filtered.length === 0 ? (
          <p className="muted">No records yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {filtered.map((record) => (
              <li key={record.ref.revisionId}>
                <div className="row-between">
                  <Link
                    href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(record.ref.recordId)}`}
                  >
                    {record.title}
                  </Link>
                  <span className="badge">{kindLabel(record.kind)}</span>
                </div>
                <p className="muted">
                  {record.visibility} · {record.attachmentCount} attachment
                  {record.attachmentCount === 1 ? "" : "s"} ·{" "}
                  {record.outgoingLinkCount + record.incomingLinkCount} links ·{" "}
                  {formatDateTime(record.updatedAt)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
