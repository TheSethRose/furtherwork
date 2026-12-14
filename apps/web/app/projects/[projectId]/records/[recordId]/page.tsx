import { RecordDetailView } from "../../../../../features/records/record-detail-view";

export const metadata = { title: "Record · Furtherwork" };

export default async function RecordDetailPage({
  params,
}: {
  params: Promise<{ projectId: string; recordId: string }>;
}) {
  const { projectId, recordId } = await params;
  return <RecordDetailView projectId={projectId} recordId={recordId} />;
}
