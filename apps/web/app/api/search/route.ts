import type { RecordKind } from "@furtherwork/contracts";
import { searchResearch } from "@furtherwork/core/search";
import { getWebSql } from "../../../server/db";
import {
  apiHandler,
  queryNumber,
  queryValue,
  readViewer,
} from "../../../server/http";
import { json } from "../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

/** Withdrawn work is included by default and always carries its status. */
const readFlag = (value: string | undefined): boolean =>
  value === undefined ? true : !["false", "0", "no"].includes(value);

export const GET = apiHandler<Params>("search.query", async ({ request }) => {
  const results = await searchResearch(getWebSql(), {
    viewerActorId: await readViewer(request),
    query: queryValue(request, "q") ?? "",
    projectId: queryValue(request, "projectId"),
    // The service rejects an unknown kind.
    kind: queryValue(request, "kind") as RecordKind | undefined,
    includeWithdrawn: readFlag(queryValue(request, "includeWithdrawn")),
    limit: queryNumber(request, "limit"),
    cursor: queryValue(request, "cursor") ?? null,
  });
  return json(results);
});
