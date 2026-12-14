import {
  AccessError,
  getProject,
  listVisibleProjects,
} from "@furtherwork/core/access";
import { listProjectRecords } from "@furtherwork/core/records";
import { getWebSql } from "../../../../../server/db";
import { json } from "../../../../../server/session";
import { readAsViewer, readId, v1Route } from "../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The project with its rules, and the newest questions the viewer may read. */
export const GET = v1Route<{ id: string }>(
  "v1.projects.get",
  async ({ params, auth }) => {
    const projectId = readId(params);
    const sql = getWebSql();
    const body = await readAsViewer(
      auth,
      { projectId, actions: ["project.read"] },
      async (viewerActorId) => {
        const project = await getProject(sql, { viewerActorId, projectId });
        if (!project) throw new AccessError("not_found");
        const visible =
          auth?.kind === "human"
            ? await listVisibleProjects(sql, viewerActorId)
            : [];
        const canReadRecords =
          auth?.kind !== "agent" ||
          auth.effectiveActions.includes("record.read");
        const questions = canReadRecords
          ? await listProjectRecords(sql, {
              viewerActorId,
              projectId,
              kind: "question",
            })
          : [];
        return {
          project,
          currentRole: visible.find(({ id }) => id === projectId)?.role ?? null,
          questions,
        };
      },
    );
    return json(body);
  },
);
