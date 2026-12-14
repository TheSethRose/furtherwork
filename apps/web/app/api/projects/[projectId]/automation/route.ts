import type { Id } from "@furtherwork/contracts";
import {
  AgentError,
  type SetProjectAutomationControlsInput,
  setProjectAutomationControls,
} from "@furtherwork/core/agents";
import { getWebSql } from "../../../../../server/db";
import { apiHandler } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

function agentError(error: AgentError, requestId: Id): Response {
  const response = json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: error.status === 503,
      },
    },
    { status: error.status },
  );
  if (error.retryAfterSeconds !== undefined) {
    response.headers.set("retry-after", String(error.retryAfterSeconds));
  } else if (error.status === 503) {
    response.headers.set("retry-after", "1");
  }
  return response;
}

function readCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return value;
  }
  throw new AgentError("invalid_input");
}

/** Only the project owner passes the core check. */
export const POST = apiHandler<Params>(
  "projects.automation.update",
  async ({ request, params: { projectId }, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Record<string, unknown>>(request);
      const changes: SetProjectAutomationControlsInput = {
        actorId: account.actorId,
        projectId,
      };
      if (body.automatedSubmissionsSuspended !== undefined) {
        if (typeof body.automatedSubmissionsSuspended !== "boolean") {
          throw new AgentError("invalid_input");
        }
        changes.automatedSubmissionsSuspended =
          body.automatedSubmissionsSuspended;
      }
      const maxUnresolvedReviews = readCount(body.maxUnresolvedReviews);
      if (maxUnresolvedReviews !== undefined) {
        changes.maxUnresolvedReviews = maxUnresolvedReviews;
      }
      const retryAfterSeconds = readCount(body.retryAfterSeconds);
      if (retryAfterSeconds !== undefined) {
        changes.retryAfterSeconds = retryAfterSeconds;
      }
      if (
        changes.automatedSubmissionsSuspended === undefined &&
        changes.maxUnresolvedReviews === undefined &&
        changes.retryAfterSeconds === undefined
      ) {
        throw new AgentError("invalid_input");
      }
      const controls = await setProjectAutomationControls(getWebSql(), changes);
      return json({ controls });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);
