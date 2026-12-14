import type { RevisionRef } from "@furtherwork/contracts";
import {
  compareTools,
  INERT_EXECUTION_NOTICE,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../server/db";
import { apiHandler, readViewer } from "../../../../server/http";
import { json, readJson } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

// Read-only comparison: anonymous public tools can be compared, so this
// uses the optional viewer rather than requireAuth. Nothing is executed.
export const POST = apiHandler<Params>("tools.compare", async ({ request }) => {
  const body = await readJson<Record<string, unknown>>(request);
  const comparison = await compareTools(getWebSql(), {
    viewerActorId: await readViewer(request),
    leftRef: body.leftRef as RevisionRef,
    rightRef: body.rightRef as RevisionRef,
  });
  return json({ comparison, executionNotice: INERT_EXECUTION_NOTICE });
});
