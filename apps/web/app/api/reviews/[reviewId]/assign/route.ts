import type { Id } from "@furtherwork/contracts";
import {
  type AssignReviewerInput,
  assignReviewer,
  ReviewError,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { reviewId: string };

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

export const POST = apiHandler<Params>(
  "reviews.assign",
  async ({ request, params: { reviewId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Field by field, so a body can never name another writer's identity.
    const input = {
      actorId,
      operationId,
      reviewId,
      reviewerActorId: body.reviewerActorId,
    } as unknown as AssignReviewerInput;
    try {
      const assigned = await assignReviewer(getWebSql(), input);
      return json({ ...assigned, operationId });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
