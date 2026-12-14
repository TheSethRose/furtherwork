import { QuestionSummaryView } from "../../../../../../features/activity/question-summary-view";

export const metadata = { title: "Question summary · Furtherwork" };

export default async function QuestionSummaryPage({
  params,
}: {
  params: Promise<{ projectId: string; recordId: string }>;
}) {
  const { projectId, recordId } = await params;
  return <QuestionSummaryView projectId={projectId} recordId={recordId} />;
}
