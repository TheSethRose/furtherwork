import { AccessError } from "@furtherwork/core/access";
import { getTaskDetail } from "@furtherwork/core/work";
import { getWebSql } from "../../../../server/db";
import { apiHandler, readViewer } from "../../../../server/http";
import { json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { taskId: string };

// Read-only: anonymous visitors see the public work of public projects.
export const GET = apiHandler<Params>(
  "tasks.get",
  async ({ request, params: { taskId } }) => {
    const task = await getTaskDetail(getWebSql(), {
      viewerActorId: await readViewer(request),
      taskId,
    });
    if (!task) throw new AccessError("not_found");
    return json({ task });
  },
);
