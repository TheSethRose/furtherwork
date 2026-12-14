import { AccessError } from "@furtherwork/core/access";
import { getRevision } from "@furtherwork/core/records";
import { getWebSql } from "../../../../../../server/db";
import {
  apiHandler,
  queryValue,
  readViewer,
} from "../../../../../../server/http";
import { json } from "../../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = apiHandler<{ recordId: string; revisionId: string }>(
  "records.revisions.get",
  async ({ request, params: { recordId, revisionId } }) => {
    const detail = await getRevision(getWebSql(), {
      viewerActorId: await readViewer(request),
      recordId,
      revisionId,
      originId: queryValue(request, "originId"),
    });
    if (!detail) throw new AccessError("not_found");
    return json({ detail });
  },
);
