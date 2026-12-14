import { redeemRecoveryToken } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import {
  api,
  clearedCookie,
  json,
  readJson,
  requireSameOrigin,
} from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = Parameters<typeof redeemRecoveryToken>[1];

export const POST = withRequestLog(
  "account.recover",
  api(async (request) => {
    requireSameOrigin(request);
    await redeemRecoveryToken(getWebSql(), await readJson<Body>(request));
    return json({ ok: true }, { cookie: clearedCookie() });
  }),
);
