import type { Id } from "@furtherwork/contracts";
import {
  type DecideReviewInput,
  decideReview,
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
  "reviews.decide",
  async ({ request, params: { reviewId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // The exact revision under review comes from the caller and is checked by
    // the service, so a decision can never land on a newer revision.
    const input = {
      actorId,
      operationId,
      reviewId,
      subjectRevisionId: body.subjectRevisionId,
      action: body.action,
      dissentId: body.dissentId,
      dissentToResolveId: body.dissentToResolveId,
      note: body.note,
    } as unknown as DecideReviewInput;
    try {
      const decided = await decideReview(getWebSql(), input);
      return json({ ...decided, operationId });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
