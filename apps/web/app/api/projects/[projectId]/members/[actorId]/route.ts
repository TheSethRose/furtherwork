import { removeMembership } from "@furtherwork/core/access";
import { getWebSql } from "../../../../../../server/db";
import { withRequestLog } from "../../../../../../server/request-log";
import { api, json, requireAuth } from "../../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string; actorId: string }> };

export const DELETE = (request: Request, ctx: Context) =>
  withRequestLog(
    "projects.members.remove",
    api(async (req) => {
      const { account } = await requireAuth(req);
      const { projectId, actorId: targetActorId } = await ctx.params;
      await removeMembership(getWebSql(), {
        actorId: account.actorId,
        projectId,
        targetActorId,
      });
      return json({ ok: true });
    }),
  )(request);
