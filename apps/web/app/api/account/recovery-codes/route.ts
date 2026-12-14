import { generateBackupRecoveryCodes } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import { api, json, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = withRequestLog(
  "account.recovery-codes",
  api(async (request) => {
    const { account } = await requireAuth(request);
    return json({
      recoveryCodes: await generateBackupRecoveryCodes(
        getWebSql(),
        account.actorId,
      ),
    });
  }),
);
