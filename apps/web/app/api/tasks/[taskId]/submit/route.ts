import type { Id } from "@furtherwork/contracts";
import {
  StaleReservationError,
  type SubmitTaskWorkInput,
  submitTaskWork,
  WorkError,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { taskId: string };

const envelope = (code: string, message: string, requestId: Id) => ({
  error: { code, message, requestId, retryable: false },
});

/**
 * A lost claim still keeps the work as its own draft, so the response carries
 * the draft's revision for the UI to show.
 */
export const POST = apiHandler<Params>(
  "tasks.submit",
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
      basedOnRevisionId: body.basedOnRevisionId,
      content: body.content,
      visibility: body.visibility,
      reuseTerms: body.reuseTerms,
      provenance: body.provenance,
    } as unknown as SubmitTaskWorkInput;
    try {
      const saved = await submitTaskWork(getWebSql(), input);
      return json({ ...saved, operationId });
    } catch (error) {
      if (error instanceof StaleReservationError) {
        return json(
          {
            ...envelope(error.code, error.message, requestId),
            lateDraftRef: error.lateDraftRef,
          },
          { status: 409 },
        );
      }
      if (error instanceof WorkError) {
        return json(envelope(error.code, error.message, requestId), {
          status: error.status,
        });
      }
      throw error;
    }
  },
);
