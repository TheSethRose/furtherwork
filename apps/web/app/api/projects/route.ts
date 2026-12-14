import {
  type CreateProjectInput,
  createProject,
  listVisibleProjects,
} from "@furtherwork/core/access";
import { getWebSql } from "../../../server/db";
import { withRequestLog } from "../../../server/request-log";
import {
  api,
  authenticate,
  json,
  readJson,
  requireAuth,
} from "../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = withRequestLog(
  "projects.list",
  api(async (request) => {
    const viewer = (await authenticate(request))?.account.actorId ?? null;
    return json({ projects: await listVisibleProjects(getWebSql(), viewer) });
  }),
);

export const POST = withRequestLog(
  "projects.create",
  api(async (request) => {
    const { account } = await requireAuth(request);
    const body = await readJson<CreateProjectInput>(request);
    const project = await createProject(getWebSql(), {
      ...body,
      actorId: account.actorId,
    });
    return json(
      { project, policy: project.policy, role: "owner" },
      { status: 201 },
    );
  }),
);
