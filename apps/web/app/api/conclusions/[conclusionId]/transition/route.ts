import type { Id } from "@furtherwork/contracts";
import {
  ReviewError,
  type TransitionConclusionInput,
  transitionConclusionState,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { conclusionId: string };

/** The browser reads `error.code` and `error.message`. Never row data. */
const reviewError = (error: ReviewError, requestId: Id) =>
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

// Finishing a task never moves a conclusion, so this is the only way it moves.
export const POST = apiHandler<Params>(
  "conclusions.transition",
  async ({ request, params: { conclusionId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      actorId,
      operationId,
      conclusionId,
      action: body.action,
      reviewId: body.reviewId,
      replacementConclusionId: body.replacementConclusionId,
    } as unknown as TransitionConclusionInput;
    try {
      const next = await transitionConclusionState(getWebSql(), input);
      return json({ ...next, operationId });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
