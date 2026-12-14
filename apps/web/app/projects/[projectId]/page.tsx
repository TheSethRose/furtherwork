import { ProjectHomeView } from "../../../features/records/project-home-view";

export default async function ProjectHomePage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return <ProjectHomeView projectId={projectId} />;
}
