import {
  listProjectMethods,
  type PublishMethodInput,
  publishMethod,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  readOperationId,
  readViewer,
} from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const GET = apiHandler<Params>(
  "projects.methods.list",
  async ({ request, params: { projectId } }) => {
    const methods = await listProjectMethods(getWebSql(), {
      viewerActorId: await readViewer(request),
      projectId,
    });
    return json({ methods });
  },
);

export const POST = apiHandler<Params>(
  "projects.methods.publish",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      ...body,
      actorId,
      operationId,
      projectId,
    } as unknown as PublishMethodInput;
    const result = await publishMethod(getWebSql(), input);
    return json(result, { status: 201 });
  },
);
