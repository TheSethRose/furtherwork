import type { Id, ReviewState } from "@furtherwork/contracts";
import { listReviewQueue, ReviewError } from "@furtherwork/core/review";
import { getWebSql } from "../../../../server/db";
import {
  apiHandler,
  queryNumber,
  queryValue,
  readViewer,
} from "../../../../server/http";
import { json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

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

// Read-only: anonymous visitors see the public reviews of public projects.
export const GET = apiHandler<Params>(
  "reviews.queue.list",
  async ({ request, requestId }) => {
    const viewer = await readViewer(request);
    // Leaving out conflicts is about the person reading, so it needs a viewer.
    const conflictFree =
      queryValue(request, "conflictFree") === "true" && viewer !== null;
    try {
      const items = await listReviewQueue(getWebSql(), {
        viewerActorId: viewer,
        projectId: queryValue(request, "projectId"),
        expertise: queryValue(request, "expertise"),
        // The service rejects a state it does not know.
        state: queryValue(request, "state") as ReviewState | undefined,
        onlyOverdue: queryValue(request, "onlyOverdue") === "true",
        ...(conflictFree && viewer !== null
          ? { conflictFreeForActorId: viewer }
          : {}),
        limit: queryNumber(request, "limit"),
      });
      return json({ items });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
