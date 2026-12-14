import {
  AccessError,
  getProject,
  listVisibleProjects,
} from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { apiHandler, readViewer } from "../../../../server/http";
import { json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = apiHandler<{ projectId: string }>(
  "projects.get",
  async ({ request, params: { projectId } }) => {
    const viewerActorId = await readViewer(request);
    const sql = getWebSql();
    const project = await getProject(sql, { viewerActorId, projectId });
    if (!project) throw new AccessError("not_found");
    const visible =
      viewerActorId === null
        ? []
        : await listVisibleProjects(sql, viewerActorId);
    const currentRole =
      visible.find(({ id }) => id === project.id)?.role ?? null;
    return json({ project, currentRole });
  },
);
