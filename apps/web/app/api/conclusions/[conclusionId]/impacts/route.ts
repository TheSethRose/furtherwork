import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  listConclusionImpacts,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readViewer } from "../../../../../server/http";
import { json } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { conclusionId: string };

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

// Read-only: anonymous visitors see impacts on readable public conclusions.
// Impacts whose corrected premise the viewer may not read stay redacted.
export const GET = apiHandler<Params>(
  "conclusions.impacts.list",
  async ({ request, params: { conclusionId }, requestId }) => {
    try {
      const impacts = await listConclusionImpacts(getWebSql(), {
        viewerActorId: await readViewer(request),
        conclusionId,
      });
      return json({ impacts });
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
