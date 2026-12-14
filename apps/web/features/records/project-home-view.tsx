"use client";

import type { RecordKind } from "@furtherwork/contracts";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { VisibilityBadge } from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  ClockIcon,
  EvidenceIcon,
  GapIcon,
  LayersIcon,
  LinkIcon,
  MethodIcon,
  PaperclipIcon,
  PlusIcon,
  QuestionIcon,
  ResultIcon,
  UsersIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { Count, Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { countOf } from "../../lib/format";
import type { Role, VisibleProject } from "../account/api";
import { errorMessage } from "../account/api";
import {
  ProjectIcon,
  ProjectPolicySection,
  RoleBadge,
} from "../projects/project-parts";
import type { RecordSummary } from "./api";
import { canEdit, getProject, kindLabel, listRecords } from "./api";
import { RecordEditor } from "./record-editor";
import "./views-a.css";

/** The most records this page loads. */
const RECORD_LIMIT = 100;

type Filter = "all" | RecordKind;

const filterItems: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "question", label: "Questions" },
  { value: "assumption", label: "Assumptions" },
  { value: "attempt", label: "Attempts" },
  { value: "evidence", label: "Evidence" },
  { value: "result", label: "Results" },
];

function RecordRows({
  projectId,
  records,
}: {
  projectId: string;
  records: RecordSummary[];
}) {
  if (records.length === 0) {
    return <EmptyState icon={<LayersIcon />}>No records yet.</EmptyState>;
  }
  return (
    <ul className="plain-list record-list">
      {records.map((record) => (
        <li className="item-row" key={record.ref.revisionId}>
          <KindIcon kind={record.kind} />
          <div>
            <Link
              className="item-title"
              href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(record.ref.recordId)}`}
            >
              {record.title}
            </Link>
            <MetaRow>
              <span>{kindLabel(record.kind)}</span>
              <MetaItem icon={<LinkIcon size={14} />}>
                {countOf(
                  record.outgoingLinkCount + record.incomingLinkCount,
                  "link",
                )}
              </MetaItem>
              {record.attachmentCount > 0 ? (
                <MetaItem icon={<PaperclipIcon size={14} />}>
                  {record.attachmentCount} attachment
                  {record.attachmentCount === 1 ? "" : "s"}
                </MetaItem>
              ) : null}
              <MetaItem icon={<ClockIcon size={14} />} label="Updated">
                <DateTime value={record.updatedAt} />
              </MetaItem>
            </MetaRow>
          </div>
          <VisibilityBadge visibility={record.visibility} />
        </li>
      ))}
    </ul>
  );
}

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
      listRecords(projectId, undefined, RECORD_LIMIT),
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
          <EmptyState>Project not found.</EmptyState>
        )}
        <p>
          <Link href="/projects">Projects</Link>
        </p>
      </>
    );
  }

  const editable = canEdit(role);
  const ofKind = (kind: Filter) =>
    kind === "all" ? records : records.filter((r) => r.kind === kind);
  // A full page means there may be more records than we counted.
  const more = records.length >= RECORD_LIMIT ? "+" : "";
  const projectPath = `/projects/${encodeURIComponent(projectId)}`;

  return (
    <>
      <PageHeader
        actions={
          <>
            {editable && !showNew ? (
              <Button
                data-variant="solid"
                type="button"
                onClick={() => setShowNew(true)}
              >
                <PlusIcon />
                New question
              </Button>
            ) : null}
            <Button render={<Link href={`${projectPath}/members`} />}>
              <UsersIcon />
              Members
            </Button>
            <Button render={<Link href={`${projectPath}/methods`} />}>
              <MethodIcon />
              Methods &amp; tools
            </Button>
          </>
        }
        breadcrumbs={[{ label: "Projects", href: "/projects" }]}
        icon={<ProjectIcon size={40} />}
        meta={
          <MetaRow>
            <VisibilityBadge visibility={project.visibility} />
            {role ? <RoleBadge role={role} /> : null}
            <MetaItem icon={<ClockIcon />} label="Created">
              <DateTime dateOnly value={project.createdAt} />
            </MetaItem>
          </MetaRow>
        }
        title={project.title}
      />
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      {editable && showNew ? (
        <section aria-label="New record" className="card">
          <h2>New record</h2>
          <RecordEditor
            mode="create"
            projectId={projectId}
            initialKind="question"
            onCancel={() => setShowNew(false)}
            onCreated={(ref) => {
              setShowNew(false);
              router.push(
                `${projectPath}/records/${encodeURIComponent(ref.recordId)}`,
              );
            }}
          />
        </section>
      ) : null}

      <StatRow>
        <StatTile
          icon={<LayersIcon />}
          label="Records"
          tone="info"
          value={`${records.length}${more}`}
        />
        <StatTile
          icon={<QuestionIcon />}
          label="Questions"
          value={`${ofKind("question").length}${more}`}
        />
        <StatTile
          icon={<EvidenceIcon />}
          label="Evidence"
          value={`${ofKind("evidence").length}${more}`}
        />
        <StatTile
          icon={<ResultIcon />}
          label="Results"
          value={`${ofKind("result").length}${more}`}
        />
        <StatTile
          icon={<GapIcon />}
          label="Gaps"
          value={`${ofKind("gap").length}${more}`}
        />
      </StatRow>

      <div className="split record-split">
        <Section icon={<LayersIcon />} label="Records" title="Records">
          <Tabs
            value={filter}
            onValueChange={(value) => {
              if (value !== null) setFilter(value as Filter);
            }}
          >
            <TabsList aria-label="Filter">
              {filterItems.map((item) => (
                <TabsTab key={item.value} value={item.value}>
                  {item.label} <Count value={ofKind(item.value).length} />
                </TabsTab>
              ))}
            </TabsList>
            {filterItems.map((item) => (
              <TabsPanel key={item.value} value={item.value}>
                <RecordRows
                  projectId={projectId}
                  records={ofKind(item.value)}
                />
              </TabsPanel>
            ))}
          </Tabs>
        </Section>

        <aside className="aside-panel">
          <ProjectPolicySection policy={project.policy} />
        </aside>
      </div>
    </>
  );
}
