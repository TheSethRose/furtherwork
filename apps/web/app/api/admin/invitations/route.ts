import {
  createInvitation,
  type InvitationInput,
  listInvitations,
} from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import { api, json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The access functions check for an active administrator in the same transaction.
export const GET = withRequestLog(
  "admin.invitations.list",
  api(async (request) => {
    const { account } = await requireAuth(request);
    return json({
      invitations: await listInvitations(getWebSql(), account.actorId),
    });
  }),
);

export const POST = withRequestLog(
  "admin.invitations.create",
  api(async (request) => {
    const { account } = await requireAuth(request);
    const { note, ttlSeconds } = await readJson<InvitationInput>(request);
    const created = await createInvitation(getWebSql(), {
      adminActorId: account.actorId,
      note,
      ttlSeconds,
    });
    return json(created, { status: 201 });
  }),
);
