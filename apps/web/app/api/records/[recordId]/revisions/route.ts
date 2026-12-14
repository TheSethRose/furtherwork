import { AccessError } from "@furtherwork/core/access";
import { listRecordRevisions } from "@furtherwork/core/records";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  queryNumber,
  queryValue,
  readViewer,
} from "../../../../../server/http";
import { json } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = apiHandler<{ recordId: string }>(
  "records.revisions.list",
  async ({ request, params: { recordId } }) => {
    const page = await listRecordRevisions(getWebSql(), {
      viewerActorId: await readViewer(request),
      recordId,
      originId: queryValue(request, "originId"),
      limit: queryNumber(request, "limit"),
      cursor: queryValue(request, "cursor"),
    });
    if (!page) throw new AccessError("not_found");
    return json(page);
  },
);
