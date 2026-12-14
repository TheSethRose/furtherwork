import type { Id, RecordKind } from "@furtherwork/contracts";
import { searchResearch } from "@furtherwork/core/search";
import { getWebSql } from "../../../../server/db";
import { queryNumber, queryValue } from "../../../../server/http";
import { json } from "../../../../server/session";
import { readAsViewer, V1Error, v1Route } from "../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Withdrawn work is included by default and always carries its status. */
const readFlag = (value: string | undefined): boolean =>
  value === undefined ? true : !["false", "0", "no"].includes(value);

/**
 * 13.03: purpose-first search over `/api/v1`.
 *
 * An anonymous visitor sees public projects only, a person sees what their
 * session may read, and an agent sees its own grant. Every agent read reserves
 * an hourly capacity slot through `readAsViewer`, and a request for another
 * project answers `not_found` rather than confirming it exists.
 */
export const GET = v1Route("v1.search", async ({ request, auth }) => {
  const query = queryValue(request, "q") ?? "";
  const requestedProjectId = queryValue(request, "projectId") as Id | undefined;
  // The service rejects an unknown kind.
  const kind = queryValue(request, "kind") as RecordKind | undefined;
  const includeWithdrawn = readFlag(queryValue(request, "includeWithdrawn"));
  const limit = queryNumber(request, "limit");
  const cursor = queryValue(request, "cursor") ?? null;
  const search = (viewerActorId: Id | null, projectId: Id | undefined) =>
    searchResearch(getWebSql(), {
      viewerActorId,
      query,
      projectId,
      kind,
      includeWithdrawn,
      limit,
      cursor,
    });
  if (auth?.kind !== "agent") {
    return json(
      await search(
        auth?.kind === "human" ? auth.actorId : null,
        requestedProjectId,
      ),
    );
  }
  // The token's project is the whole scope a search may cover.
  if (
    requestedProjectId !== undefined &&
    requestedProjectId !== auth.projectId
  ) {
    throw new V1Error("not_found", "Target does not exist");
  }
  const { projectId } = auth;
  const results = await readAsViewer(
    auth,
    { projectId, actions: ["project.read", "record.read"] },
    (viewerActorId) => search(viewerActorId, projectId),
  );
  return json(results);
});
