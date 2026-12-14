import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  markNotificationRead,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../../server/db";
import { apiHandler } from "../../../../server/http";
import { json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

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

// Safe to repeat: an already-read notification keeps its first read time.
export const POST = apiHandler<Params>(
  "inbox.read",
  async ({ request, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    try {
      const read = await markNotificationRead(getWebSql(), {
        actorId,
        projectId: body.projectId,
        changeSeq: body.changeSeq,
      } as unknown as { actorId: Id; projectId: Id; changeSeq: number });
      return json(read);
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
