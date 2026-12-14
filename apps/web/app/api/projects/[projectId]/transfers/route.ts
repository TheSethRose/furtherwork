import {
  type RecordMethodTransferInput,
  recordMethodTransfer,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const POST = apiHandler<Params>(
  "projects.methods.transfer",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      ...body,
      actorId,
      operationId,
      projectId,
    } as unknown as RecordMethodTransferInput;
    const result = await recordMethodTransfer(getWebSql(), input);
    return json(result, { status: 201 });
  },
);
