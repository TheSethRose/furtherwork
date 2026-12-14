import type { Id } from "@furtherwork/contracts";
import { ACCESS_ACTIONS, isAgentAllowedAction } from "@furtherwork/core/access";
import {
  AgentError,
  listOwnerAgentsAndGrants,
  registerAgent,
  SERVER_ENFORCEMENT_BOUNDARY,
} from "@furtherwork/core/agents";
import { getWebSql } from "../../../server/db";
import { apiHandler } from "../../../server/http";
import { json, readJson, requireAuth } from "../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Grants belong to people, so a signed-in person is required. */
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

export const GET = apiHandler("agents.list", async ({ request, requestId }) => {
  const { account } = await requireAuth(request);
  try {
    const agents = await listOwnerAgentsAndGrants(getWebSql(), account.actorId);
    return json({
      agents,
      actions: ACCESS_ACTIONS.filter(isAgentAllowedAction),
      enforcementBoundary: SERVER_ENFORCEMENT_BOUNDARY,
    });
  } catch (error) {
    if (error instanceof AgentError) return agentError(error, requestId);
    throw error;
  }
});

export const POST = apiHandler(
  "agents.register",
  async ({ request, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Record<string, unknown>>(request);
      const { displayName } = body;
      if (typeof displayName !== "string") {
        throw new AgentError("invalid_input");
      }
      const agent = await registerAgent(getWebSql(), {
        ownerActorId: account.actorId,
        displayName,
      });
      return json({ agent }, { status: 201 });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);
