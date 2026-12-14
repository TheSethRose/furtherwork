import type { Id } from "@furtherwork/contracts";
import {
  type RenewTaskClaimInput,
  renewTaskClaim,
  WorkError,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { taskId: string };

const workError = (error: WorkError, requestId: Id) =>
  json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: false,
      },
    },
    { status: error.status },
  );

export const POST = apiHandler<Params>(
  "tasks.renew",
  async ({ request, params: { taskId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      actorId,
      operationId,
      taskId,
      reservationId: body.reservationId,
      expectedGeneration: body.expectedGeneration,
      extendSeconds: body.extendSeconds,
    } as unknown as RenewTaskClaimInput;
    try {
      const claim = await renewTaskClaim(getWebSql(), input);
      return json({ ...claim, operationId });
    } catch (error) {
      if (error instanceof WorkError) return workError(error, requestId);
      throw error;
    }
  },
);
