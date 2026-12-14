import { type DecideReviewInput, decideReview } from "@furtherwork/core/review";
import { getWebSql } from "../../../../../../server/db";
import { readOperationId } from "../../../../../../server/http";
import { json, readJson } from "../../../../../../server/session";
import {
  pickFields,
  readId,
  requireV1Auth,
  V1Error,
  v1Route,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = v1Route<{ id: string }>(
  "v1.reviews.decide",
  async ({ request, params, auth }) => {
    const reviewer = requireV1Auth(auth);
    if (reviewer.kind === "agent") {
      throw new V1Error("forbidden", "Only a person can decide a review");
    }
    const reviewId = readId(params);
    const operationId = readOperationId(request);
    const fields = pickFields(await readJson(request), [
      "subjectRevisionId",
      "action",
      "dissentId",
      "dissentToResolveId",
      "note",
    ]);
    const { actorId } = reviewer;
    const input = { ...fields, actorId, operationId, reviewId };
    const decided = await decideReview(
      getWebSql(),
      input as unknown as DecideReviewInput,
    );
    return json({ ...decided, operationId });
  },
);
