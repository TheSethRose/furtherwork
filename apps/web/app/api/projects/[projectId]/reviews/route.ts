import type { Id } from "@furtherwork/contracts";
import {
  type RequestReviewInput,
  ReviewError,
  requestReview,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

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
  "projects.reviews.request",
  async ({ request, params: { projectId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Field by field, so a body can never name another writer's identity.
    const input = {
      actorId,
      operationId,
      projectId,
      subjectRef: body.subjectRef,
      taskId: body.taskId,
      expertise: body.expertise,
      dueAt: body.dueAt,
      assignedReviewerId: body.assignedReviewerId,
    } as unknown as RequestReviewInput;
    try {
      const created = await requestReview(getWebSql(), input);
      return json(
        { ...created, operationId },
        { status: created.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
