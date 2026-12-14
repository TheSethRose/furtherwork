import { signOut } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import {
  api,
  clearedCookie,
  json,
  readSessionToken,
  requireSameOrigin,
} from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = withRequestLog(
  "account.sign-out",
  api(async (request) => {
    requireSameOrigin(request);
    const token = readSessionToken(request);
    if (token !== null) await signOut(getWebSql(), token);
    return json({ ok: true }, { cookie: clearedCookie() });
  }),
);
