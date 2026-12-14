import {
  type RegistrationInput,
  registerWithInvitation,
} from "@furtherwork/core/access";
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
  "account.register",
  api(async (request) => {
    requireSameOrigin(request);
    const input = await readJson<RegistrationInput>(request);
    const registered = await registerWithInvitation(getWebSql(), input);
    const { account, session, backupCodes } = registered;
    return json(
      { account, session, recoveryCodes: backupCodes },
      { status: 201, cookie: sessionCookie(registered) },
    );
  }),
);
