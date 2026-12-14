import { MethodsView } from "../../../../features/methods/methods-view";

export const metadata = { title: "Methods · Furtherwork" };

export default async function ProjectMethodsPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return <MethodsView projectId={projectId} />;
}
