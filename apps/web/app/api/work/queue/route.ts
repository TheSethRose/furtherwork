import { listWorkQueue } from "@furtherwork/core/work";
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
type Availability =
  | "open"
  | "claimed"
  | "checkpointed"
  | "submitted"
  | "completed"
  | "claimable";

// Read-only: anonymous visitors see the public work of public projects.
export const GET = apiHandler<Params>(
  "work.queue.list",
  async ({ request }) => {
    const items = await listWorkQueue(getWebSql(), {
      viewerActorId: await readViewer(request),
      projectId: queryValue(request, "projectId"),
      topic: queryValue(request, "topic"),
      maxMinutes: queryNumber(request, "maxMinutes"),
      skill: queryValue(request, "skill"),
      ownerActorId: queryValue(request, "ownerActorId"),
      // The service rejects an unknown availability.
      availability: queryValue(request, "availability") as
        | Availability
        | undefined,
      limit: queryNumber(request, "limit"),
    });
    return json({ items });
  },
);
