"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { formatDateTime, listProjects } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";

type QuestionEntry = {
  projectId: string;
  projectTitle: string;
  record: RecordSummary;
};

export function QuestionsHomeView() {
  const [entries, setEntries] = useState<QuestionEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { projects } = await listProjects();
        const settled = await Promise.allSettled(
          projects.map(async (project) => {
            const { records } = await listRecords(project.id, "question", 20);
            return records.map((record) => ({
              projectId: project.id,
              projectTitle: project.title,
              record,
            }));
          }),
        );
        if (cancelled) return;
        const all: QuestionEntry[] = [];
        for (const result of settled) {
          if (result.status === "fulfilled") all.push(...result.value);
        }
        all.sort((a, b) =>
          b.record.updatedAt.localeCompare(a.record.updatedAt),
        );
        setEntries(all);
      } catch {
        // Quiet by design: the shell must render without errors when the
        // database is unconfigured or projects cannot be listed.
        if (!cancelled) setEntries([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      {loading ? (
        <p className="muted">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="muted">No questions to show.</p>
      ) : (
        <ul className="plain-list record-list">
          {entries.map((entry) => (
            <li key={entry.record.ref.revisionId}>
              <Link
                href={`/projects/${encodeURIComponent(entry.projectId)}/records/${encodeURIComponent(entry.record.ref.recordId)}`}
              >
                {entry.record.title}
              </Link>
              <p className="muted">
                {entry.projectTitle} · {entry.record.visibility} ·{" "}
                {formatDateTime(entry.record.updatedAt)}
              </p>
            </li>
          ))}
        </ul>
      )}
      <p>
        <Link href="/projects">Projects</Link> ·{" "}
        <Link href="/account">Account</Link>
      </p>
    </>
  );
}
