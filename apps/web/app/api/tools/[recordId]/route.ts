import { AccessError } from "@furtherwork/core/access";
import {
  getToolDetail,
  INERT_EXECUTION_NOTICE,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../server/db";
import { apiHandler, queryValue, readViewer } from "../../../../server/http";
import { json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { recordId: string };

export const GET = apiHandler<Params>(
  "tools.get",
  async ({ request, params: { recordId } }) => {
    const detail = await getToolDetail(getWebSql(), {
      viewerActorId: await readViewer(request),
      recordId,
      originId: queryValue(request, "originId"),
    });
    if (!detail) throw new AccessError("not_found");
    return json({ detail, executionNotice: INERT_EXECUTION_NOTICE });
  },
);
