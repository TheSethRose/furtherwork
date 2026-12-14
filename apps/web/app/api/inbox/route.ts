import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  listInboxNotifications,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../server/db";
import { apiHandler, queryNumber, queryValue } from "../../../server/http";
import { json, requireAuth } from "../../../server/session";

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

// A personal inbox: rights are checked live, so revoked access hides old rows.
export const GET = apiHandler<Params>(
  "inbox.list",
  async ({ request, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    try {
      const notifications = await listInboxNotifications(getWebSql(), {
        actorId,
        unreadOnly: queryValue(request, "unreadOnly") === "true",
        limit: queryNumber(request, "limit"),
      });
      return json({ notifications });
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
