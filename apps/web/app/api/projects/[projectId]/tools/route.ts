import {
  INERT_EXECUTION_NOTICE,
  type PublishToolInput,
  publishTool,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const POST = apiHandler<Params>(
  "projects.tools.publish",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      ...body,
      actorId,
      operationId,
      projectId,
    } as unknown as PublishToolInput;
    // Tools are inert data only; nothing here executes them or their checks.
    const result = await publishTool(getWebSql(), input);
    return json(
      { ...result, executionNotice: INERT_EXECUTION_NOTICE },
      { status: 201 },
    );
  },
);
