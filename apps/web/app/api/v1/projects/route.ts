import { getProject, listVisibleProjects } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { json } from "../../../../server/session";
import { readAsViewer, v1Route } from "../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** An agent sees only the project its token was issued for. */
export const GET = v1Route("v1.projects.list", async ({ auth }) => {
  const sql = getWebSql();
  if (auth?.kind !== "agent") {
    const viewer = auth?.actorId ?? null;
    return json({ projects: await listVisibleProjects(sql, viewer) });
  }
  const { projectId } = auth;
  const project = await readAsViewer(
    auth,
    { projectId, actions: ["project.read"] },
    (viewerActorId) => getProject(sql, { viewerActorId, projectId }),
  );
  return json({ projects: project ? [{ ...project, role: null }] : [] });
});
