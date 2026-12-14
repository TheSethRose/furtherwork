import {
  type WithdrawMethodOrToolInput,
  withdrawMethodOrTool,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const POST = apiHandler<Params>(
  "projects.methods-tools.withdraw",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      actorId,
      operationId,
      projectId,
      originId: body.originId,
      revisionId: body.revisionId,
      reason: body.reason,
    } as unknown as WithdrawMethodOrToolInput;
    const result = await withdrawMethodOrTool(getWebSql(), input);
    return json(result);
  },
);
