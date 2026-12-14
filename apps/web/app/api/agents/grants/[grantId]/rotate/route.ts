import type { Id } from "@furtherwork/contracts";
import { AgentError, rotateAgentCredential } from "@furtherwork/core/agents";
import { getWebSql } from "../../../../../../server/db";
import { apiHandler } from "../../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../../server/session";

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

function readOptionalDate(value: unknown): Date | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new AgentError("invalid_input");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AgentError("invalid_input");
  return date;
}

/** Ends every token on the grant and returns the new one, once. */
export const POST = apiHandler<Params>(
  "agents.grants.rotate",
  async ({ request, params: { grantId }, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Record<string, unknown>>(request);
      const expiresAt = readOptionalDate(body.expiresAt);
      const rotated = await rotateAgentCredential(getWebSql(), {
        ownerActorId: account.actorId,
        grantId,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      return json(rotated, { status: 201 });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);
