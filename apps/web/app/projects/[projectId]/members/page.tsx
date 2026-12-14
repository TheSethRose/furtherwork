import { MembersView } from "../../../../features/projects/members-view";

export const metadata = { title: "Members · Furtherwork" };

export default async function ProjectMembersPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return <MembersView projectId={projectId} />;
}
