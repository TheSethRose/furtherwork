import type { Id } from "@furtherwork/contracts";
import { getReviewDetail, ReviewError } from "@furtherwork/core/review";
import { getWebSql } from "../../../../server/db";
import { apiHandler, readViewer } from "../../../../server/http";
import { json } from "../../../../server/session";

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

// Read-only: null means the review or its subject is not readable.
export const GET = apiHandler<Params>(
  "reviews.detail.read",
  async ({ request, params: { reviewId }, requestId }) => {
    try {
      const review = await getReviewDetail(getWebSql(), {
        viewerActorId: await readViewer(request),
        reviewId,
      });
      if (review === null) {
        return json(
          {
            error: {
              code: "not_found",
              message: "Target does not exist",
              requestId,
              retryable: false,
            },
          },
          { status: 404 },
        );
      }
      return json({ review });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
