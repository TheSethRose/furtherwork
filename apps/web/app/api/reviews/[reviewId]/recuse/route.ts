import type { Id } from "@furtherwork/contracts";
import {
  type RecuseInput,
  ReviewError,
  recuseFromReview,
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

// People step back from a review themselves; no one is recused by another.
export const POST = apiHandler<Params>(
  "reviews.recuse",
  async ({ request, params: { reviewId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      actorId,
      operationId,
      reviewId,
    } as unknown as RecuseInput;
    try {
      const recused = await recuseFromReview(getWebSql(), input);
      return json({ ...recused, operationId });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
