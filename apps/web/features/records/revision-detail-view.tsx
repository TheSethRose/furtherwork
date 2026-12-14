"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { errorMessage, formatDateTime } from "../account/api";
import type { RevisionDetail } from "./api";
import {
  contributorsLabel,
  getRevision,
  kindLabel,
  reuseLabel,
  shortId,
} from "./api";
import {
  AttachmentsList,
  KindDetails,
  LinksGroups,
  SourcesList,
} from "./record-detail-view";
import { SafeTextView } from "./safe-text-view";

export function RevisionDetailView({
  projectId,
  recordId,
  revisionId,
}: {
  projectId: string;
  recordId: string;
  revisionId: string;
}) {
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<RevisionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await getRevision(recordId, revisionId);
        if (!cancelled) setDetail(result.detail);
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [recordId, revisionId]);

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
          <p className="muted">Revision not found.</p>
        )}
        <p>
          <Link
            href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}`}
          >
            Latest record
          </Link>
        </p>
      </>
    );
  }

  const { revision } = detail;

  return (
    <>
      <div className="row-between">
        <div>
          <span className="badge">{kindLabel(revision.content.kind)}</span>{" "}
          <span className="badge">{revision.visibility}</span>{" "}
          {detail.isCurrent ? (
            <span className="badge">Current revision</span>
          ) : (
            <span className="badge">Historical revision</span>
          )}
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
          href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}`}
        >
          Latest record
        </Link>{" "}
        ·{" "}
        <Link href={`/projects/${encodeURIComponent(projectId)}`}>
          Project home
        </Link>
      </p>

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

      <section className="card" aria-label="Links">
        <h2>Links</h2>
        <LinksGroups
          outgoing={detail.outgoingLinks}
          incoming={detail.incomingLinks}
        />
      </section>
    </>
  );
}
