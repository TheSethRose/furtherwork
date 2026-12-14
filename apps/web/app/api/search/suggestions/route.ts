import { suggestPriorWork } from "@furtherwork/core/search";
import { getWebSql } from "../../../../server/db";
import {
  apiHandler,
  queryNumber,
  queryValue,
  readViewer,
} from "../../../../server/http";
import { json } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

/**
 * Prior work for a gap or method being drafted. Every suggestion is filtered by
 * the live policy in the same transaction that ranks it, so a revoked
 * membership disappears from suggestions without reindexing.
 */
export const GET = apiHandler<Params>(
  "search.suggestions",
  async ({ request }) => {
    const params = new URL(request.url).searchParams;
    const title = params.get("title") ?? "";
    const purpose = params.get("purpose") ?? params.get("q") ?? "";
    const result = await suggestPriorWork(getWebSql(), {
      viewerActorId: await readViewer(request),
      draftTitle: title,
      draftPurpose: purpose,
      draftConstraints: params.getAll("constraint").slice(0, 100),
      projectId: queryValue(request, "projectId"),
      limit: queryNumber(request, "limit"),
    });
    return json(result);
  },
);
