import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  type ResolveImpactInput,
  resolveCorrectionImpact,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { correctionId: string };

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

// Settles one correction for one conclusion. The conclusion stays pending
// until every correction is settled.
export const POST = apiHandler<Params>(
  "corrections.resolve",
  async ({ request, params: { correctionId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const input = {
      actorId,
      operationId,
      correctionId,
      conclusionId: body.conclusionId,
      resolution: body.resolution,
      reviewId: body.reviewId,
      replacementRevisionRef: body.replacementRevisionRef,
    } as unknown as ResolveImpactInput;
    try {
      const resolved = await resolveCorrectionImpact(getWebSql(), input);
      return json({ ...resolved, operationId });
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
