import { AccessError } from "@furtherwork/core/access";
import { getTaskDetail } from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { json } from "../../../../../server/session";
import {
  findProjectId,
  readAsViewer,
  readId,
  v1Route,
} from "../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = v1Route<{ id: string }>(
  "v1.tasks.get",
  async ({ params, auth }) => {
    const taskId = readId(params);
    const projectId = await findProjectId("tasks", taskId);
    if (!projectId) throw new AccessError("not_found");
    const task = await readAsViewer(
      auth,
      { projectId, actions: ["project.read", "record.read"] },
      (viewerActorId) => getTaskDetail(getWebSql(), { viewerActorId, taskId }),
    );
    if (!task) throw new AccessError("not_found");
    return json({ task });
  },
);
