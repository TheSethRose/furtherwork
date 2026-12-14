import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  type RecordCorrectionInput,
  recordCorrection,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

/** The browser reads `error.code` and `error.message`. Never row data. */
const correctionError = (error: CorrectionError, requestId: Id) =>
  json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: error.code === "busy",
      },
    },
    { status: error.status },
  );

// A correction is a new revision, so the target revision never changes.
export const POST = apiHandler<Params>(
  "corrections.record",
  async ({ request, params: { projectId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Field by field, so a body can never name another writer's identity.
    const input = {
      actorId,
      operationId,
      projectId,
      targetRef: body.targetRef,
      content: body.content,
      visibility: body.visibility,
      reuseTerms: body.reuseTerms,
      provenance: body.provenance,
      links: body.links,
      note: body.note,
      taskId: body.taskId,
      reviewId: body.reviewId,
    } as unknown as RecordCorrectionInput;
    try {
      const recorded = await recordCorrection(getWebSql(), input);
      return json(
        { ...recorded, operationId },
        { status: recorded.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
