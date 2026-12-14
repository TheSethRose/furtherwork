import { RevisionDetailView } from "../../../../../../../features/records/revision-detail-view";

export const metadata = { title: "Version · Furtherwork" };

export default async function RevisionDetailPage({
  params,
}: {
  params: Promise<{ projectId: string; recordId: string; revisionId: string }>;
}) {
  const { projectId, recordId, revisionId } = await params;
  return (
    <RevisionDetailView
      projectId={projectId}
      recordId={recordId}
      revisionId={revisionId}
    />
  );
}
