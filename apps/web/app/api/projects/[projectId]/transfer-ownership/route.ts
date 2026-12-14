import {
  type TransferOwnershipInput,
  transferOwnership,
} from "@furtherwork/core/access";
import { getWebSql } from "../../../../../server/db";
import { withRequestLog } from "../../../../../server/request-log";
import {
  api,
  findProjectTarget,
  json,
  readJson,
  requireAuth,
} from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string }> };
type Body = Pick<TransferOwnershipInput, "previousOwnerRole"> & {
  username: string;
};

export const POST = (request: Request, ctx: Context) =>
  withRequestLog(
    "projects.transfer-ownership",
    api(async (req) => {
      const { actorId } = (await requireAuth(req)).account;
      const { projectId } = await ctx.params;
      const { username, previousOwnerRole } = await readJson<Body>(req);
      const target = await findProjectTarget(
        { actorId, projectId, action: "project.ownership.transfer" },
        username,
      );
      if (target.suspended) {
        return json(
          {
            error: {
              code: "account_suspended",
              message: "Target account is suspended",
            },
          },
          { status: 409 },
        );
      }
      await transferOwnership(getWebSql(), {
        actorId,
        projectId,
        newOwnerActorId: target.actorId,
        previousOwnerRole,
      });
      return json({ ok: true });
    }),
  )(request);
