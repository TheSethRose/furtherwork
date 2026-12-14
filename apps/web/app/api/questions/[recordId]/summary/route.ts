import type { Id } from "@furtherwork/contracts";
import {
  buildQuestionSummary,
  CorrectionError,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, queryValue, readViewer } from "../../../../../server/http";
import { json } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { recordId: string };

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

// Read-only: anonymous visitors read the public summary of a public question.
// Anything the viewer may not read is left out of the summary, without a trace.
export const GET = apiHandler<Params>(
  "questions.summary",
  async ({ request, params: { recordId }, requestId }) => {
    const originId = queryValue(request, "originId");
    try {
      const summary = await buildQuestionSummary(getWebSql(), {
        viewerActorId: await readViewer(request),
        questionRecordId: recordId,
        ...(originId === undefined ? {} : { originId }),
      });
      if (summary === null) {
        return json(
          {
            error: {
              code: "not_found",
              message: "Question does not exist",
              requestId,
              retryable: false,
            },
          },
          { status: 404 },
        );
      }
      return json({ summary });
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
