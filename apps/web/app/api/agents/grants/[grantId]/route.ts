import type { Id } from "@furtherwork/contracts";
import {
  AgentError,
  revokeAgentGrant,
  setAgentGrantPaused,
} from "@furtherwork/core/agents";
import { getWebSql } from "../../../../../server/db";
import { apiHandler } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { grantId: string };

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

export const DELETE = apiHandler<Params>(
  "agents.grants.revoke",
  async ({ request, params: { grantId }, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const revoked = await revokeAgentGrant(getWebSql(), {
        ownerActorId: account.actorId,
        grantId,
      });
      return json({ grantId, revoked });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);

export const PATCH = apiHandler<Params>(
  "agents.grants.pause",
  async ({ request, params: { grantId }, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Record<string, unknown>>(request);
      const { paused } = body;
      if (typeof paused !== "boolean") throw new AgentError("invalid_input");
      await setAgentGrantPaused(getWebSql(), {
        ownerActorId: account.actorId,
        grantId,
        paused,
      });
      return json({ grantId, paused });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);
