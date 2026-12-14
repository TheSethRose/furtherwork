import { listSessions } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import { api, json, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = withRequestLog(
  "account.sessions.list",
  api(async (request) => {
    const { account, session } = await requireAuth(request);
    const sessions = await listSessions(getWebSql(), account.actorId);
    return json({ sessions, currentSessionId: session.id });
  }),
);
