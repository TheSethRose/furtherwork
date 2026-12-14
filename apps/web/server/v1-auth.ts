import { randomUUID } from "node:crypto";
import { type Id, revisionRefSchema } from "@furtherwork/contracts";
import {
  type ApiError,
  type ApiErrorCode,
  createRecordParamsSchema,
  retryableApiErrorCodes,
} from "@furtherwork/contracts/http";
import type { AccessAction, Account } from "@furtherwork/core/access";
import {
  AgentError,
  authenticateAgentToken,
  releaseAgentCapacity,
  reserveAgentCapacity,
} from "@furtherwork/core/agents";
import { CorrectionError } from "@furtherwork/core/corrections";
import { ReviewError } from "@furtherwork/core/review";
import { StaleReservationError, WorkError } from "@furtherwork/core/work";
import {
  CommandError,
  parseInput,
  type WriteIdentity,
} from "@furtherwork/db/operations";
import { getWebSql } from "./db";
import { apiV1Handler, invalidField, readOperationId } from "./http";
import {
  authenticate,
  json,
  readSessionToken,
  requireSameOrigin,
} from "./session";

export type V1Auth =
  | { kind: "human"; actorId: Id; account: Account }
  | {
      kind: "agent";
      agentId: Id;
      ownerId: Id;
      grantId: Id;
      projectId: Id;
      effectiveActions: AccessAction[];
      model: string;
    };

const STATUS: Partial<Record<ApiErrorCode, number>> = {
  validation_failed: 422,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  rate_limited: 429,
  service_unavailable: 503,
};

interface V1ErrorOptions {
  status?: number;
  retryAfterSeconds?: number | undefined;
  /** Sent beside the `ApiError` fields, for what a client needs to recover. */
  extra?: object;
}

export class V1Error extends Error {
  override readonly name = "V1Error";
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly options: V1ErrorOptions = {},
  ) {
    super(message);
  }

  toResponse(requestId: Id): Response {
    const { code, message } = this;
    const { extra, retryAfterSeconds } = this.options;
    const retryable = retryableApiErrorCodes.includes(code);
    const body: ApiError = { code, message, requestId, retryable };
    const status = this.options.status ?? STATUS[code] ?? 500;
    const response = json({ ...body, ...extra }, { status });
    if (status === 429 || status === 503) {
      response.headers.set("retry-after", String(retryAfterSeconds ?? 1));
    }
    return response;
  }
}

const CODE_BY_STATUS: Record<number, ApiErrorCode> = {
  400: "validation_failed",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "version_conflict",
  429: "rate_limited",
  503: "service_unavailable",
};

/** Null for errors that `apiV1Handler` already describes. */
function toV1Error(error: unknown): V1Error | null {
  if (error instanceof V1Error) return error;
  if (
    !(error instanceof AgentError) &&
    !(error instanceof WorkError) &&
    !(error instanceof ReviewError) &&
    !(error instanceof CorrectionError)
  ) {
    return null;
  }
  const code =
    error.code === "review_backlog_full"
      ? "service_unavailable"
      : (CODE_BY_STATUS[error.status] ?? "internal_error");
  return new V1Error(
    code,
    code === "internal_error" ? "Something went wrong" : error.message,
    {
      ...(error instanceof AgentError && {
        retryAfterSeconds: error.retryAfterSeconds,
      }),
      ...(error instanceof StaleReservationError && {
        extra: { lateDraftRef: error.lateDraftRef },
      }),
    },
  );
}

const MODEL_HEADER = "x-agent-model";

/** What the agent says it runs on, for attribution. It grants nothing. */
function readModel(request: Request): string {
  const model = request.headers.get(MODEL_HEADER)?.trim();
  if (!model) return "unspecified";
  if (model.length > 300) {
    throw invalidField(MODEL_HEADER, "At most 300 characters are allowed");
  }
  return model;
}

/**
 * A bearer token always wins, so a bad one is refused and never falls back to
 * the cookie. Null is an anonymous visitor.
 */
export async function authenticateV1(request: Request): Promise<V1Auth | null> {
  const authorization = request.headers.get("authorization") ?? "";
  const [scheme, token = ""] = authorization.trim().split(/\s+/);
  if (scheme?.toLowerCase() === "bearer") {
    const agent = await authenticateAgentToken(getWebSql(), token);
    if (!agent) {
      throw new V1Error("unauthorized", "Agent credential is invalid");
    }
    const { agentId, ownerId, grantId, projectId, effectiveActions } = agent;
    return {
      kind: "agent",
      agentId,
      ownerId,
      grantId,
      projectId,
      effectiveActions,
      model: readModel(request),
    };
  }
  if (readSessionToken(request) === null) return null;
  if (!["GET", "HEAD"].includes(request.method)) requireSameOrigin(request);
  const session = await authenticate(request);
  if (!session) return null;
  const { account } = session;
  return { kind: "human", actorId: account.actorId, account };
}

export function requireV1Auth(auth: V1Auth | null): V1Auth {
  if (auth) return auth;
  throw new V1Error("unauthorized", "Session cookie or bearer token required");
}

/** People need no slot. A retry leaves the slot to the request that took it. */
export async function withV1AgentCapacity<Result>(
  auth: V1Auth | null,
  slot: { operationId: Id; kind: "request" | "submission" },
  work: () => Promise<Result>,
): Promise<Result> {
  if (auth?.kind !== "agent") return work();
  const sql = getWebSql();
  const { grantId } = auth;
  const { slotId, replayed } = await reserveAgentCapacity(sql, {
    grantId,
    ...slot,
  });
  try {
    return await work();
  } finally {
    if (!replayed) {
      // The lease ends by itself, so a failure here must not hide the result.
      await releaseAgentCapacity(sql, { grantId, slotId }).catch(() => false);
    }
  }
}

/**
 * Core checks an agent against all of its grants, so the token's own grant is
 * checked here.
 */
function requireGrantedActions(auth: V1Auth, actions: AccessAction[]): void {
  if (auth.kind !== "agent") return;
  const missing = actions.find((each) => !auth.effectiveActions.includes(each));
  if (missing) {
    throw new V1Error("forbidden", `Token does not allow ${missing}`);
  }
}

export function toWriteIdentity(
  auth: V1Auth,
  targetProjectId: Id,
  ...requiredActions: AccessAction[]
): WriteIdentity {
  if (auth.kind === "human") return { type: "person", actorId: auth.actorId };
  if (targetProjectId !== auth.projectId) {
    throw new CommandError("access_denied");
  }
  requireGrantedActions(auth, requiredActions);
  return { type: "agent", actorId: auth.agentId, model: auth.model };
}

interface V1Call<Params> {
  request: Request;
  params: Params;
  requestId: Id;
  auth: V1Auth | null;
}

/** Authenticates, and answers every error as a bare `ApiError`. */
export const v1Route = <Params = Record<string, never>>(
  route: string,
  handler: (call: V1Call<Params>) => Promise<Response>,
) =>
  apiV1Handler<Params>(route, async (call) => {
    try {
      return await handler({
        ...call,
        auth: await authenticateV1(call.request),
      });
    } catch (thrown) {
      // A wrapped command error names the fields that were wrong.
      const wrapped = thrown instanceof Error ? thrown.cause : undefined;
      const error = wrapped instanceof CommandError ? wrapped : thrown;
      const known = toV1Error(error);
      if (known) return known.toResponse(call.requestId);
      throw error;
    }
  });

/** Every agent read counts against the grant's hourly quota. */
export async function readAsViewer<Result>(
  auth: V1Auth | null,
  scope: { projectId: Id; actions: AccessAction[] },
  read: (viewerActorId: Id | null) => Promise<Result>,
): Promise<Result> {
  if (auth?.kind !== "agent") return read(auth?.actorId ?? null);
  if (scope.projectId !== auth.projectId) {
    throw new V1Error("not_found", "Target does not exist");
  }
  requireGrantedActions(auth, scope.actions);
  return withV1AgentCapacity(
    auth,
    { operationId: randomUUID(), kind: "request" },
    () => read(auth.agentId),
  );
}

export async function writeAs<Result>(
  { request, auth }: Pick<V1Call<unknown>, "request" | "auth">,
  scope: {
    projectId: Id;
    actions: AccessAction[];
    kind?: "request" | "submission";
  },
  write: (identity: WriteIdentity, operationId: Id) => Promise<Result>,
): Promise<Result> {
  const writer = requireV1Auth(auth);
  const operationId = readOperationId(request);
  const identity = toWriteIdentity(writer, scope.projectId, ...scope.actions);
  return withV1AgentCapacity(
    writer,
    { operationId, kind: scope.kind ?? "request" },
    () => write(identity, operationId),
  );
}

/** Stops one token from linking to what only another grant may read. */
export async function requireLinkTargets(
  auth: V1Auth | null,
  targets: unknown[],
): Promise<void> {
  if (auth?.kind !== "agent" || targets.length === 0) return;
  requireGrantedActions(auth, ["revision.link"]);
  const canRead = auth.effectiveActions.includes("record.read");
  for (const target of targets) {
    // Core reports a malformed or missing target.
    const ref = revisionRefSchema.safeParse(target).data;
    if (!ref) continue;
    const [found] = await getWebSql()<{ projectId: Id; isPublic: boolean }[]>`
      select r.project_id as "projectId",
        r.visibility = 'public' and p.visibility = 'public' as "isPublic"
      from record_revisions r join projects p on p.id = r.project_id
      where r.origin_id = ${ref.originId} and r.id = ${ref.revisionId}`;
    if (!found || found.isPublic) continue;
    if (!canRead || found.projectId !== auth.projectId) {
      throw new CommandError("access_denied");
    }
  }
}

/** Stops one token from attaching files that only another grant may read. */
export async function requireProjectFiles(
  auth: V1Auth | null,
  files: { sha256: string }[],
): Promise<void> {
  if (auth?.kind !== "agent" || files.length === 0) return;
  requireGrantedActions(auth, ["record.read"]);
  const digests = [...new Set(files.map(({ sha256 }) => sha256))];
  const held = await getWebSql()`
    select distinct f.sha256 from revision_assets f
    join record_revisions r
      on r.origin_id = f.origin_id and r.id = f.revision_id
    where r.project_id = ${auth.projectId} and f.sha256 = any(${digests})`;
  if (held.length < digests.length) throw new CommandError("access_denied");
}

export const readId = (params: { id: string }): Id =>
  parseInput(createRecordParamsSchema, params).id;

/** The project that holds a local target. Callers check access to it. */
export async function findProjectId(
  table: "records" | "tasks",
  id: Id,
): Promise<Id | null> {
  const sql = getWebSql();
  const local =
    table === "records"
      ? sql`and origin_id = (select id from installation)`
      : sql``;
  const [row] = await sql<{ projectId: Id }[]>`
    select project_id as "projectId" from ${sql(table)}
    where id = ${id} ${local}`;
  return row?.projectId ?? null;
}

/**
 * Refuses any field not named here, so a body can never set the writer,
 * project, or operation. Core validates the values.
 */
export function pickFields(
  body: Record<string, unknown>,
  names: readonly string[],
): Record<string, unknown> {
  const extra = Object.keys(body).find((name) => !names.includes(name));
  if (extra !== undefined) {
    throw invalidField(extra.slice(0, 500) || "body", "Unknown field");
  }
  return body;
}
