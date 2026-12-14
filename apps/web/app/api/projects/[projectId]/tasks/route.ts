import type { Id } from "@furtherwork/contracts";
import {
  type CreateTaskInput,
  createTask,
  WorkError,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

/** The work error envelope the browser client reads. Never carries row data. */
const workError = (error: WorkError, requestId: Id) =>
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

export const POST = apiHandler<Params>(
  "projects.tasks.create",
  async ({ request, params: { projectId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Field by field, so a body can never name another writer's identity.
    const input = {
      actorId,
      operationId,
      projectId,
      title: body.title,
      baseRevisionRef: body.baseRevisionRef,
      proposalRef: body.proposalRef,
      exclusive: body.exclusive,
      topic: body.topic,
      estimatedMinutes: body.estimatedMinutes,
      skill: body.skill,
    } as unknown as CreateTaskInput;
    try {
      const created = await createTask(getWebSql(), input);
      return json(
        { ...created, operationId },
        { status: created.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof WorkError) return workError(error, requestId);
      throw error;
    }
  },
);
