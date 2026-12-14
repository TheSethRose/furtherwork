import { recordSearchFeedback } from "@furtherwork/core/search";
import { getWebSql } from "../../../../server/db";
import { apiHandler } from "../../../../server/http";
import { json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

/** "This match was wrong" needs a signed-in reader who may read it now. */
export const POST = apiHandler<Params>(
  "search.feedback",
  async ({ request }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const result = await recordSearchFeedback(getWebSql(), {
      ...body,
      actorId,
    } as unknown as Parameters<typeof recordSearchFeedback>[1]);
    return json(result, { status: 201 });
  },
);
