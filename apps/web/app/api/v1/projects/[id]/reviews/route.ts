import type { ReviewState } from "@furtherwork/contracts";
import {
  listReviewQueue,
  type RequestReviewInput,
  requestReview,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../../server/db";
import { queryNumber, queryValue } from "../../../../../../server/http";
import { json, readJson } from "../../../../../../server/session";
import {
  pickFields,
  readAsViewer,
  readId,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { id: string };

export const GET = v1Route<Params>(
  "v1.projects.reviews.list",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const reviews = await readAsViewer(
      auth,
      { projectId, actions: ["project.read", "record.read"] },
      (viewerActorId) =>
        listReviewQueue(getWebSql(), {
          viewerActorId,
          projectId,
          expertise: queryValue(request, "expertise"),
          // The service rejects an unknown state.
          state: queryValue(request, "state") as ReviewState | undefined,
          onlyOverdue: queryValue(request, "onlyOverdue") === "true",
          limit: queryNumber(request, "limit"),
        }),
    );
    return json({ reviews });
  },
);

export const POST = v1Route<Params>(
  "v1.projects.reviews.request",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const created = await writeAs(
      { request, auth },
      {
        projectId,
        actions: ["project.read", "record.read", "record.create"],
        // It adds to the review queue, so the project's backlog cap applies.
        kind: "submission",
      },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), [
          "subjectRef",
          "taskId",
          "expertise",
          "dueAt",
          "assignedReviewerId",
        ]);
        const input = { ...fields, identity, operationId, projectId };
        const review = await requestReview(
          getWebSql(),
          input as unknown as RequestReviewInput,
        );
        return { ...review, operationId };
      },
    );
    return json(created, { status: created.replayed ? 200 : 201 });
  },
);
