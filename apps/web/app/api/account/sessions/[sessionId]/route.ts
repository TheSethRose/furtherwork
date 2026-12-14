import { revokeAllSessions, revokeSession } from "@furtherwork/core/access";
import { getWebSql } from "../../../../../server/db";
import { withRequestLog } from "../../../../../server/request-log";
import {
  api,
  clearedCookie,
  json,
  requireAuth,
} from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ sessionId: string }> };

export const DELETE = (request: Request, ctx: Context) =>
  withRequestLog(
    "account.sessions.revoke",
    api(async (req) => {
      const { account, session } = await requireAuth(req);
      const { actorId } = account;
      const { sessionId } = await ctx.params;
      const all = sessionId === "all";
      if (all) await revokeAllSessions(getWebSql(), actorId);
      else await revokeSession(getWebSql(), { actorId, sessionId });
      const endsCurrent = all || sessionId === session.id;
      return json({ ok: true }, endsCurrent ? { cookie: clearedCookie() } : {});
    }),
  )(request);
