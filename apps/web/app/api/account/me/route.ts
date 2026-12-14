import { withRequestLog } from "../../../../server/request-log";
import { api, authenticate, json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = withRequestLog(
  "account.me",
  api(async (request) =>
    json((await authenticate(request)) ?? { account: null, session: null }),
  ),
);
