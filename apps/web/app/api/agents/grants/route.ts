import type { Id } from "@furtherwork/contracts";
import { ACCESS_ACTIONS, type AccessAction } from "@furtherwork/core/access";
import {
  AgentError,
  type IssueAgentGrantInput,
  issueAgentGrant,
  revokeAllOwnerGrants,
} from "@furtherwork/core/agents";
import { getWebSql } from "../../../../server/db";
import { apiHandler, queryValue } from "../../../../server/http";
import { json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type LimitsInput = NonNullable<IssueAgentGrantInput["limits"]>;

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

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function readDate(value: unknown): Date {
  if (typeof value !== "string") throw new AgentError("invalid_input");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AgentError("invalid_input");
  return date;
}

function readActions(value: unknown): AccessAction[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AgentError("invalid_input");
  }
  const picked: AccessAction[] = [];
  for (const entry of value) {
    const match = ACCESS_ACTIONS.find((action) => action === entry);
    if (match === undefined) throw new AgentError("invalid_input");
    picked.push(match);
  }
  return picked;
}

function readHour(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value)) {
    if (value < 0 || value > 23) throw new AgentError("invalid_input");
    return value;
  }
  throw new AgentError("invalid_input");
}

function readCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return value;
  }
  throw new AgentError("invalid_input");
}

function readLimits(value: unknown): LimitsInput {
  const raw = asRecord(value);
  const limits: LimitsInput = {};
  const startHour = readHour(raw.allowedStartHour);
  if (startHour !== undefined) limits.allowedStartHour = startHour;
  const endHour = readHour(raw.allowedEndHour);
  if (endHour !== undefined) limits.allowedEndHour = endHour;
  const maxConcurrency = readCount(raw.maxConcurrency);
  if (maxConcurrency !== undefined) limits.maxConcurrency = maxConcurrency;
  const maxRequestsPerHour = readCount(raw.maxRequestsPerHour);
  if (maxRequestsPerHour !== undefined) {
    limits.maxRequestsPerHour = maxRequestsPerHour;
  }
  const maxWorkSubmissionsPerDay = readCount(raw.maxWorkSubmissionsPerDay);
  if (maxWorkSubmissionsPerDay !== undefined) {
    limits.maxWorkSubmissionsPerDay = maxWorkSubmissionsPerDay;
  }
  return limits;
}

export const POST = apiHandler(
  "agents.grants.issue",
  async ({ request, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Record<string, unknown>>(request);
      const { agentId, projectId } = body;
      if (typeof agentId !== "string" || typeof projectId !== "string") {
        throw new AgentError("invalid_input");
      }
      const issued = await issueAgentGrant(getWebSql(), {
        ownerActorId: account.actorId,
        agentId,
        projectId,
        actions: readActions(body.actions),
        expiresAt: readDate(body.expiresAt),
        limits: readLimits(body.limits),
      });
      return json(issued, { status: 201 });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);

export const DELETE = apiHandler(
  "agents.grants.revoke_all",
  async ({ request, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const agentId = queryValue(request, "agentId");
      const revoked = await revokeAllOwnerGrants(getWebSql(), {
        ownerActorId: account.actorId,
        ...(agentId === undefined ? {} : { agentId }),
      });
      return json({ revoked });
    } catch (error) {
      if (error instanceof AgentError) return agentError(error, requestId);
      throw error;
    }
  },
);
