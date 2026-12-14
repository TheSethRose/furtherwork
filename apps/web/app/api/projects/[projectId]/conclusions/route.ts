import type { Id } from "@furtherwork/contracts";
import {
  type CreateConclusionInput,
  createConclusion,
  listProjectConclusions,
  ReviewError,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  readOperationId,
  readViewer,
} from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

/** The browser reads `error.code` and `error.message`. Never row data. */
const reviewError = (error: ReviewError, requestId: Id) =>
  json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: false,
      },
    },
    { status: error.status },
  );

export const GET = apiHandler<Params>(
  "projects.conclusions.list",
  async ({ request, params: { projectId }, requestId }) => {
    try {
      const conclusions = await listProjectConclusions(getWebSql(), {
        viewerActorId: await readViewer(request),
        projectId,
      });
      return json({ conclusions });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);

export const POST = apiHandler<Params>(
  "projects.conclusions.create",
  async ({ request, params: { projectId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // The state is never taken from the body: a conclusion starts unreviewed.
    const input = {
      actorId,
      operationId,
      projectId,
      subjectRef: body.subjectRef,
      questionRef: body.questionRef,
    } as unknown as CreateConclusionInput;
    try {
      const created = await createConclusion(getWebSql(), input);
      return json(
        { ...created, operationId },
        { status: created.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
