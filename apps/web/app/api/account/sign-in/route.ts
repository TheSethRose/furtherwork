import { type SignInInput, signIn } from "@furtherwork/core/access";
import { getWebSql } from "../../../../server/db";
import { withRequestLog } from "../../../../server/request-log";
import {
  api,
  json,
  readJson,
  requireSameOrigin,
  sessionCookie,
} from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = withRequestLog(
  "account.sign-in",
  api(async (request) => {
    requireSameOrigin(request);
    const { username, password, label } = await readJson<SignInInput>(request);
    const signedIn = await signIn(getWebSql(), { username, password, label });
    const { account, session } = signedIn;
    return json({ account, session }, { cookie: sessionCookie(signedIn) });
  }),
);
