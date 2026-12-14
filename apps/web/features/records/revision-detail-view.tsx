"use client";

import { Button } from "@ui-sdk/react/button";
import Link from "next/link";
import { useEffect, useState } from "react";
import { StatusBadge } from "../../components/badges";
import { EmptyState } from "../../components/empty-state";
import { InfoIcon, LinkIcon } from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { countOf } from "../../lib/format";
import { errorMessage } from "../account/api";
import type { RevisionDetail } from "./api";
import { getRevision, shortId } from "./api";
import {
  KindDetails,
  LinksGroups,
  RecordFiles,
  RecordMeta,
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
          <EmptyState>Version not found.</EmptyState>
        )}
        <p>
          <Link
            href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}`}
          >
            Latest version
          </Link>
        </p>
      </>
    );
  }

  const { revision } = detail;

  const linkCount = detail.outgoingLinks.length + detail.incomingLinks.length;

  return (
    <>
      <PageHeader
        actions={
          <Button
            render={
              <Link
                href={`/projects/${encodeURIComponent(projectId)}/records/${encodeURIComponent(recordId)}`}
              />
            }
          >
            Latest version
          </Button>
        }
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          {
            label: "Project home",
            href: `/projects/${encodeURIComponent(projectId)}`,
          },
        ]}
        icon={<KindIcon kind={revision.content.kind} size={40} />}
        meta={
          <RecordMeta revision={revision}>
            {detail.isCurrent ? (
              <StatusBadge icon="check" tone="success">
                Current version
              </StatusBadge>
            ) : (
              <StatusBadge icon="clock" tone="warning">
                Older version
              </StatusBadge>
            )}
          </RecordMeta>
        }
        title={revision.content.title}
        variant="record"
      />

      <div className="split record-split">
        <div className="flow">
          <section aria-label="Record body">
            <SafeTextView text={revision.content.body} />
          </section>
          <KindDetails revision={revision} />
          <Section
            count={linkCount}
            icon={<LinkIcon />}
            label="Links"
            title="Links"
          >
            <LinksGroups
              incoming={detail.incomingLinks}
              kind={revision.content.kind}
              outgoing={detail.outgoingLinks}
            />
          </Section>
        </div>

        <aside className="aside-panel" aria-label="About this version">
          <Section icon={<InfoIcon />} title="Details">
            <dl className="def-grid">
              <div>
                <dt>Record</dt>
                <dd>
                  <Mono title={revision.ref.recordId}>
                    {shortId(revision.ref.recordId)}
                  </Mono>
                </dd>
              </div>
              <div>
                <dt>Based on</dt>
                <dd>{countOf(revision.parents.length, "earlier version")}</dd>
              </div>
            </dl>
          </Section>
          <RecordFiles attachments={detail.attachments} revision={revision} />
        </aside>
      </div>
    </>
  );
}
