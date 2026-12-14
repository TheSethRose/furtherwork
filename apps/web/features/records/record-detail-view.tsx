"use client";

import type { RecordRevision } from "@furtherwork/contracts";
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
import type { Role } from "../account/api";
import { errorMessage, formatDateTime } from "../account/api";
import type { RecordDetail, RecordLink, RevisionAttachment } from "./api";
import {
  attachmentDownloadUrl,
  canEdit,
  contributorsLabel,
  formatBytes,
  getProject,
  getRecord,
  kindLabel,
  listRevisions,
  relationLabel,
  reuseLabel,
  shortId,
  shortSha,
} from "./api";
import { RecordEditor } from "./record-editor";
import { isSafeHttpUrl } from "./safe-text";
import { SafeTextView } from "./safe-text-view";

type LinkChoice = "assumption" | "attempt" | "evidence" | "competing";

const linkChoiceItems = [
  { value: "assumption", label: "Assumption (depends on this)" },
  { value: "attempt", label: "Attempt (depends on this)" },
  { value: "evidence", label: "Evidence (depends on this)" },
  { value: "competing", label: "Competing interpretation (contradicts this)" },
];

function textList(items: string[] | undefined, label: string) {
  if (items === undefined || items.length === 0) return null;
  return (
    <div key={label}>
      <h3>{label}</h3>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function KindDetails({ revision }: { revision: RecordRevision }) {
  const { content } = revision;
  const details = content.details;
  return (
    <div className="kind-details">
      {content.kind === "question" &&
        details !== undefined &&
        "answerCriteria" in details &&
        textList(details.answerCriteria, "Answer criteria")}
      {content.kind === "assumption" && details !== undefined && (
        <>
          {"scope" in details && details.scope ? (
            <p>
              <span className="muted">Scope: </span>
              {details.scope}
            </p>
          ) : null}
          {"falsifiedBy" in details &&
            textList(details.falsifiedBy, "Falsified by")}
        </>
      )}
      {content.kind === "attempt" && details !== undefined && (
        <>
          <p>
            <span className="muted">Outcome: </span>
            <span className="badge">
              {"outcome" in details ? details.outcome : "—"}
            </span>
          </p>
          {"procedure" in details && details.procedure ? (
            <p>
              <span className="muted">Procedure: </span>
              {details.procedure}
            </p>
          ) : null}
          {"observations" in details &&
            textList(details.observations, "Observations")}
        </>
      )}
      {content.kind === "evidence" && details !== undefined && (
        <>
          <p>
            <span className="muted">Basis: </span>
            <span className="badge">
              {"basis" in details ? details.basis.replaceAll("_", " ") : "—"}
            </span>
          </p>
          {"procedure" in details && details.procedure ? (
            <p>
              <span className="muted">Procedure: </span>
              {details.procedure}
            </p>
          ) : null}
          {"limitations" in details &&
            textList(details.limitations, "Limitations")}
        </>
      )}
      {content.kind === "result" && details !== undefined && (
        <>
          {"scope" in details && details.scope ? (
            <p>
              <span className="muted">Scope: </span>
              {details.scope}
            </p>
          ) : null}
          {"uncertainty" in details &&
            textList(details.uncertainty, "Uncertainty")}
        </>
      )}
      {content.kind === "gap" &&
        details !== undefined &&
        "resolvedWhen" in details &&
        textList(details.resolvedWhen, "Resolved when")}
      {content.kind === "proposal" && details !== undefined && (
        <>
          {"test" in details && details.test ? (
            <p>
              <span className="muted">Test: </span>
              {details.test}
            </p>
          ) : null}
          {"costEstimate" in details && details.costEstimate ? (
            <p>
              <span className="muted">Cost estimate: </span>
              {details.costEstimate}
            </p>
          ) : null}
        </>
      )}
      {content.kind === "method" && details !== undefined && (
        <>
          {"inputs" in details && textList(details.inputs, "Inputs")}
          {"preserves" in details && textList(details.preserves, "Preserves")}
          {"assumptions" in details &&
            textList(details.assumptions, "Assumptions")}
          {"failsWhen" in details && textList(details.failsWhen, "Fails when")}
        </>
      )}
      {content.kind === "tool" && details !== undefined && (
        <>
          <p>
            <span className="muted">Version: </span>
            {"version" in details ? details.version : "—"}
          </p>
          {"specification" in details && details.specification ? (
            <p>
              <span className="muted">Specification: </span>
              {details.specification}
            </p>
          ) : null}
          {"inputs" in details && textList(details.inputs, "Inputs")}
          {"outputs" in details && textList(details.outputs, "Outputs")}
          {"limitations" in details &&
            textList(details.limitations, "Limitations")}
          {"check" in details && details.check ? (
            <p>
              <span className="muted">Check: </span>
              {details.check}
            </p>
          ) : null}
        </>
      )}
      {content.kind === "review" && details !== undefined && (
        <>
          <p>
            <span className="muted">Check outcome: </span>
            <span className="badge">
              {"checkOutcome" in details ? details.checkOutcome : "—"}
            </span>
          </p>
          <p>
            <span className="muted">Addresses the question: </span>
            {"addressesQuestion" in details ? details.addressesQuestion : "—"}
          </p>
          {"uncertainty" in details &&
            textList(details.uncertainty, "Uncertainty")}
        </>
      )}
    </div>
  );
}

export function SourcesList({ revision }: { revision: RecordRevision }) {
  if (revision.provenance.sources.length === 0) {
    return <p className="muted">No sources cited.</p>;
  }
  const seen = new Map<string, number>();
  return (
    <ol className="plain-list">
      {revision.provenance.sources.map((source) => {
        const restricted =
          source.retrieval === undefined || source.retrieval.sha256 === null;
        const count = seen.get(source.citation) ?? 0;
        seen.set(source.citation, count + 1);
        const sourceKey =
          count === 0 ? source.citation : `${source.citation}-${count}`;
        return (
          <li key={sourceKey}>
            <span>{source.citation}</span>{" "}
            {source.retrieval !== undefined &&
            isSafeHttpUrl(source.retrieval.url) ? (
              <a
                href={source.retrieval.url}
                rel="noopener noreferrer"
                target="_blank"
              >
                Source
              </a>
            ) : null}{" "}
            {restricted ? (
              <span className="badge">Restricted / not copied</span>
            ) : source.retrieval?.sha256 ? (
              <span className="muted">
                copy <code>{shortSha(source.retrieval.sha256)}</code>
              </span>
            ) : null}
            {source.retrieval !== undefined ? (
              <span className="muted">
                {" "}
                retrieved {formatDateTime(source.retrieval.retrievedAt)}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function AttachmentsList({
  revision,
  attachments,
}: {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
}) {
  if (attachments.length === 0) {
    return <p className="muted">No attachments.</p>;
  }
  return (
    <ul className="plain-list">
      {attachments.map((attachment) => (
        <li key={attachment.sha256}>
          <a href={attachmentDownloadUrl(revision.ref, attachment.name)}>
            {attachment.name}
          </a>{" "}
          <span className="muted">
            {formatBytes(attachment.sizeBytes)} ·{" "}
            <code>{shortSha(attachment.sha256)}</code>
          </span>
        </li>
      ))}
    </ul>
  );
}

type LinkGroup = { label: string; links: RecordLink[] };

export function groupLinks(
  outgoing: RecordLink[],
  incoming: RecordLink[],
): LinkGroup[] {
  const groups = new Map<string, RecordLink[]>();
  const add = (label: string, link: RecordLink) => {
    const existing = groups.get(label) ?? [];
    existing.push(link);
    groups.set(label, existing);
  };
  for (const link of [...outgoing, ...incoming]) {
    const peerKind = link.peerSummary.kind;
    let label = "Other links";
    if (link.relation === "contradicts") label = "Competing interpretations";
    else if (peerKind === "assumption") label = "Assumptions";
    else if (peerKind === "attempt") label = "Attempts";
    else if (peerKind === "evidence") label = "Evidence";
    add(label, link);
  }
  const order = [
    "Assumptions",
    "Attempts",
    "Evidence",
    "Competing interpretations",
    "Other links",
  ];
  return order
    .filter((label) => groups.has(label))
    .map((label) => ({ label, links: groups.get(label) ?? [] }));
}

export function LinksGroups({
  outgoing,
  incoming,
}: {
  outgoing: RecordLink[];
  incoming: RecordLink[];
}) {
  const groups = groupLinks(outgoing, incoming);
  if (groups.length === 0) {
    return <p className="muted">No linked records.</p>;
  }
  return (
    <div className="stack">
      {groups.map((group) => (
        <div key={group.label}>
          <h3>{group.label}</h3>
          <ul className="plain-list">
            {group.links.map((link) => (
              <li
                key={`${link.from.revisionId}-${link.to.revisionId}-${link.relation}`}
              >
                <span className="badge">
                  {kindLabel(link.peerSummary.kind)}
                </span>{" "}
                <Link
                  href={`/projects/${encodeURIComponent(link.peerSummary.projectId)}/records/${encodeURIComponent(link.peerSummary.ref.recordId)}`}
                >
                  {link.peerSummary.title}
                </Link>{" "}
                <span className="muted">({relationLabel(link.relation)})</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function linkChoiceToKind(choice: LinkChoice) {
  if (choice === "competing") return "result" as const;
  return choice;
}

function linkChoiceToRelation(choice: LinkChoice) {
  return choice === "competing" ? "contradicts" : ("depends_on" as const);
}

export function RecordDetailView({
  projectId,
  recordId,
}: {
  projectId: string;
  recordId: string;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<RecordDetail | null>(null);
  const [revisions, setRevisions] = useState<RecordRevision[] | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRevise, setShowRevise] = useState(false);
  const [showAddLinked, setShowAddLinked] = useState(false);
  const [linkChoice, setLinkChoice] = useState<LinkChoice>("assumption");

  const load = useCallback(async () => {
    const [recordResult, revisionsResult, projectResult] =
      await Promise.allSettled([
        getRecord(recordId),
        listRevisions(recordId),
        getProject(projectId),
      ]);
    if (recordResult.status === "fulfilled") {
      setDetail(recordResult.value.record);
    } else {
      throw recordResult.reason;
    }
    if (revisionsResult.status === "fulfilled") {
      setRevisions(revisionsResult.value.revisions);
    }
    if (projectResult.status === "fulfilled") {
      setRole(projectResult.value.currentRole);
    }
  }, [projectId, recordId]);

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

  if (detail === null) {
    return (
      <>
        {error ? (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted">Record not found.</p>
        )}
        <p>
          <Link href={`/projects/${encodeURIComponent(projectId)}`}>
            Project home
          </Link>
        </p>
      </>
    );
  }

  const { revision } = detail;
  const editable = canEdit(role);
  const sortedRevisions =
    revisions !== null
      ? [...revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : [];

  return (
    <>
      <div className="row-between">
        <div>
          <span className="badge">{kindLabel(revision.content.kind)}</span>{" "}
          <span className="badge">{revision.visibility}</span>
        </div>
        <span className="muted">
          Revision <code>{shortId(revision.ref.revisionId)}</code>
        </span>
      </div>
      <h1>{revision.content.title}</h1>
      <p className="muted">
        By {contributorsLabel(revision)} · {formatDateTime(revision.createdAt)}{" "}
        · {reuseLabel(revision.reuseTerms)}
      </p>
      <p>
        <Link
          href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}/revisions/${encodeURIComponent(revision.ref.revisionId)}`}
        >
          Permalink to this revision
        </Link>{" "}
        ·{" "}
        <Link href={`/projects/${encodeURIComponent(projectId)}`}>
          Project home
        </Link>
      </p>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card" aria-label="Record body">
        <SafeTextView text={revision.content.body} />
        <KindDetails revision={revision} />
      </section>

      <section className="card" aria-label="Sources and citations">
        <h2>Sources &amp; Citations</h2>
        <SourcesList revision={revision} />
        {revision.provenance.note ? (
          <p>
            <span className="muted">Note: </span>
            {revision.provenance.note}
          </p>
        ) : null}
      </section>

      <section className="card" aria-label="Attachments">
        <h2>Attachments</h2>
        <AttachmentsList revision={revision} attachments={detail.attachments} />
      </section>

      <section className="card" aria-label="Related research">
        <h2>Related research</h2>
        <LinksGroups
          outgoing={detail.outgoingLinks}
          incoming={detail.incomingLinks}
        />
      </section>

      {editable ? (
        <>
          <div className="form-row">
            <Button type="button" onClick={() => setShowRevise((v) => !v)}>
              {showRevise ? "Close revise" : "Revise"}
            </Button>
            <Button type="button" onClick={() => setShowAddLinked((v) => !v)}>
              {showAddLinked ? "Close add linked record" : "Add linked record"}
            </Button>
          </div>
          {showRevise ? (
            <section className="card" aria-label="Revise record">
              <h2>Revise</h2>
              <RecordEditor
                mode="revise"
                projectId={projectId}
                record={revision}
                initialAttachments={detail.attachments}
                onCancel={() => setShowRevise(false)}
                onSaved={() => {
                  setShowRevise(false);
                  void load();
                }}
              />
            </section>
          ) : null}
          {showAddLinked ? (
            <section className="card" aria-label="Add linked record">
              <h2>Add linked record</h2>
              <Field>
                <FieldLabel>Link type</FieldLabel>
                <Select
                  items={linkChoiceItems}
                  value={linkChoice}
                  onValueChange={(value) => {
                    if (
                      value === "assumption" ||
                      value === "attempt" ||
                      value === "evidence" ||
                      value === "competing"
                    ) {
                      setLinkChoice(value);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {linkChoiceItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <RecordEditor
                key={linkChoice}
                mode="create"
                projectId={projectId}
                initialKind={linkChoiceToKind(linkChoice)}
                linkTo={{
                  ref: revision.ref,
                  relation: linkChoiceToRelation(linkChoice),
                }}
                onCancel={() => setShowAddLinked(false)}
                onCreated={(ref) => {
                  setShowAddLinked(false);
                  router.push(
                    `/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(ref.recordId)}`,
                  );
                }}
              />
            </section>
          ) : null}
        </>
      ) : null}

      <section className="card" aria-label="Revision history">
        <h2>Revision history</h2>
        {sortedRevisions.length === 0 ? (
          <p className="muted">No revision history available.</p>
        ) : (
          <ul className="plain-list">
            {sortedRevisions.map((item) => (
              <li key={item.ref.revisionId}>
                <Link
                  href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}/revisions/${encodeURIComponent(item.ref.revisionId)}`}
                >
                  {item.content.title}
                </Link>{" "}
                <span className="muted">
                  by {contributorsLabel(item)} ·{" "}
                  {formatDateTime(item.createdAt)} ·{" "}
                  <code>{shortId(item.ref.revisionId)}</code>
                </span>{" "}
                {item.ref.revisionId === revision.ref.revisionId ? (
                  <span className="badge">Current revision</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
