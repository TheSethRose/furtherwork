import { TaskDetailView } from "../../../features/work/task-detail-view";

export const metadata = { title: "Task · Furtherwork" };

export default async function TaskPage({
  params,
}: {
  params: Promise<{ taskId: string }>;
}) {
  const { taskId } = await params;
  return <TaskDetailView taskId={taskId} />;
}
