import { ProjectHomeView } from "../../../features/records/project-home-view";

export const metadata = { title: "Project · Furtherwork" };

export default async function ProjectHomePage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return <ProjectHomeView projectId={projectId} />;
}
