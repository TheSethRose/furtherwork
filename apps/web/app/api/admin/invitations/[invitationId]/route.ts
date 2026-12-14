import { revokeInvitation } from "@furtherwork/core/access";
import { getWebSql } from "../../../../../server/db";
import { withRequestLog } from "../../../../../server/request-log";
import { api, json, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ invitationId: string }> };

export const DELETE = (request: Request, ctx: Context) =>
  withRequestLog(
    "admin.invitations.revoke",
    api(async (req) => {
      const { account } = await requireAuth(req);
      const { invitationId } = await ctx.params;
      await revokeInvitation(getWebSql(), {
        adminActorId: account.actorId,
        invitationId,
      });
      return json({ ok: true });
    }),
  )(request);
