import type { Id } from "@furtherwork/contracts";
import {
  ReviewError,
  type ReviewReportInput,
  recordReviewReport,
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
  "reviews.report.record",
  async ({ request, params: { reviewId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Field by field, so a body can never name another writer's identity.
    // The check outcome and the question it answers are reported apart.
    const input = {
      actorId,
      operationId,
      reviewId,
      subjectRevisionId: body.subjectRevisionId,
      claimText: body.claimText,
      testMethod: body.testMethod,
      inputsText: body.inputsText,
      resultText: body.resultText,
      scopeText: body.scopeText,
      uncertaintyText: body.uncertaintyText,
      checkOutcome: body.checkOutcome,
      addressesQuestion: body.addressesQuestion,
    } as unknown as ReviewReportInput;
    try {
      const report = await recordReviewReport(getWebSql(), input);
      return json(
        { ...report, operationId },
        { status: report.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
