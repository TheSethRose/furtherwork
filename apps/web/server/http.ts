import { createHmac, timingSafeEqual } from "node:crypto";
import { type Id, idSchema, type RecordRevision } from "@furtherwork/contracts";
import {
  type ApiError,
  type ApiErrorCode,
  operationIdSchema,
  retryableApiErrorCodes,
} from "@furtherwork/contracts/http";
import {
  AccessError,
  type AccessErrorCode,
  authorizeDbAction,
} from "@furtherwork/core/access";
import { readRuntimeConfig } from "@furtherwork/core/config";
import {
  type AuthorizedDownload,
  RevisionConflictError,
  SizeLimitExceededError,
} from "@furtherwork/core/records";
import { AttachmentStoreError } from "@furtherwork/core/storage";
import { LocalAttachmentStore } from "@furtherwork/core/storage/local";
import {
  CommandError,
  type CommandErrorCode,
} from "@furtherwork/db/operations";
import type { RevisionAttachment } from "@furtherwork/db/revisions";
import type postgres from "postgres";
import { getWebSql } from "./db";
import { assertWritable, type Envelope } from "./maintenance";
import {
  REQUEST_ID_HEADER,
  resolveRequestId,
  withRequestLog,
} from "./request-log";
import { authenticate, json } from "./session";

type ErrorCode = ApiErrorCode | "payload_too_large";
type Failure = Omit<ApiError, "code" | "requestId" | "retryable"> & {
  status: number;
  code: ErrorCode;
  current?: RecordRevision;
};

const STATUS: Record<ErrorCode, number> = {
  validation_failed: 422,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  idempotency_conflict: 409,
  payload_too_large: 413,
  rate_limited: 429,
  service_unavailable: 503,
  internal_error: 500,
};

/** Codes the routes here cannot meet fall back to internal_error. */
const ACCESS_CODES: Partial<Record<AccessErrorCode, ErrorCode>> = {
  invalid_input: "validation_failed",
  account_suspended: "unauthorized",
  forbidden: "forbidden",
  access_denied: "forbidden",
  not_found: "not_found",
  busy: "service_unavailable",
};

const COMMAND_CODES: Record<CommandErrorCode, ErrorCode> = {
  invalid_input: "validation_failed",
  kind_changed: "validation_failed",
  identity_rejected: "forbidden",
  access_denied: "forbidden",
  idempotency_conflict: "idempotency_conflict",
  version_conflict: "version_conflict",
  busy: "service_unavailable",
  storage_failure: "internal_error",
};

const failure = (code: ErrorCode, message: string): Failure => ({
  status: STATUS[code],
  code,
  message: code === "internal_error" ? "Something went wrong" : message,
});

function describeCommandError(error: CommandError): Failure {
  const code = COMMAND_CODES[error.code];
  const { currentRevision } = error.details;
  const issues =
    error.details.issues ??
    (error.code === "kind_changed"
      ? [{ path: "content.kind", message: error.message }]
      : undefined);
  return {
    ...failure(code, error.message),
    ...(issues && {
      fieldIssues: issues.slice(0, 100).map(({ path, message }) => ({
        path: path.slice(0, 500) || "body",
        message: message.slice(0, 1000) || "Invalid value",
      })),
    }),
    ...(currentRevision && { currentRevision }),
    ...(error instanceof RevisionConflictError && { current: error.current }),
  };
}

/** `session.ts` keeps its HTTP error class private, so match on the fields. */
function describeSessionError(error: unknown): Failure | null {
  if (!(error instanceof Error) || !("status" in error)) return null;
  if (error.status === 401) return failure("unauthorized", error.message);
  if (error.status === 403) return failure("forbidden", error.message);
  return null;
}

function describeError(error: unknown): Failure {
  if (error instanceof CommandError) return describeCommandError(error);
  if (error instanceof AccessError) {
    return failure(ACCESS_CODES[error.code] ?? "internal_error", error.message);
  }
  if (error instanceof SizeLimitExceededError) {
    return failure("payload_too_large", "File is too large");
  }
  if (error instanceof AttachmentStoreError && error.code === "not_found") {
    return failure("not_found", "Target does not exist");
  }
  return (
    describeSessionError(error) ??
    failure("internal_error", "Something went wrong")
  );
}

function errorResponse(
  error: unknown,
  requestId: Id,
  envelope: "browser" | "v1",
): Response {
  const { status, current, ...rest } = describeError(error);
  const retryable = retryableApiErrorCodes.some((code) => code === rest.code);
  const body = { ...rest, requestId, retryable };
  const response = json(
    envelope === "v1"
      ? body
      : { error: body, ...(current !== undefined && { current }) },
    { status },
  );
  if (status === 503) response.headers.set("retry-after", "1");
  return response;
}

interface Call<Params> {
  request: Request;
  params: Params;
  requestId: Id;
}
type Handler<Params> = (call: Call<Params>) => Promise<Response>;
type Context<Params> = { params: Promise<Params> };

const HOST_PATTERN =
  /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?$/;
const PROTOCOLS = new Set(["http", "https"]);

const firstValue = (header: string | null): string | null => {
  const value = header?.split(",")[0]?.trim() ?? "";
  return value === "" ? null : value;
};

/**
 * The origin a trusted reverse proxy reports. Null unless TRUST_PROXY=true, and
 * null unless that origin is one this installation already allows, so a forged
 * header can never widen what the app accepts.
 */
export function trustedProxyOrigin(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env.TRUST_PROXY?.trim().toLowerCase() !== "true") return null;
  const proto = firstValue(request.headers.get("x-forwarded-proto"));
  const host = firstValue(request.headers.get("x-forwarded-host"));
  if (proto === null || host === null) return null;
  if (!PROTOCOLS.has(proto.toLowerCase()) || !HOST_PATTERN.test(host))
    return null;
  let origin: string;
  try {
    origin = new URL(`${proto.toLowerCase()}://${host}`).origin;
  } catch {
    return null;
  }
  try {
    const { allowedOrigins } = readRuntimeConfig(env);
    return allowedOrigins.includes(origin) ? origin : null;
  } catch {
    return null;
  }
}

/**
 * The URL the client used, when a trusted proxy says so. Unset TRUST_PROXY (the
 * default) keeps the request's own URL, so local installs are unaffected.
 */
export function externalRequestUrl(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): URL {
  const url = new URL(request.url);
  const origin = trustedProxyOrigin(request, env);
  return origin === null
    ? url
    : new URL(`${origin}${url.pathname}${url.search}`);
}

const createHandler =
  (envelope: Envelope) =>
  <Params>(route: string, handler: Handler<Params>) =>
  (request: Request, context: Context<Params>): Promise<Response> => {
    const incoming = resolveRequestId(request);
    const requestId = idSchema.safeParse(incoming).success
      ? incoming
      : crypto.randomUUID();
    // The request log reads this header, so body, header, and log share one ID.
    request.headers.set(REQUEST_ID_HEADER, requestId);
    return withRequestLog(route, async (req) => {
      try {
        // Reads stay open; a write is refused before any work is done.
        const blocked = assertWritable(req, requestId, process.env, envelope);
        if (blocked) return blocked;
        const params = await context.params;
        return await handler({ request: req, params, requestId });
      } catch (error) {
        return errorResponse(error, requestId, envelope);
      }
    })(request);
  };

/** Errors are `{ error: ApiError, current? }`. */
export const apiHandler = createHandler("browser");
/** Errors are a bare `ApiError`, as the /api/v1 contract requires. */
export const apiV1Handler = createHandler("v1");

export async function readViewer(request: Request): Promise<Id | null> {
  return (await authenticate(request))?.account.actorId ?? null;
}

/** A query value, or undefined when it is missing or empty. */
export const queryValue = (request: Request, name: string) =>
  externalRequestUrl(request).searchParams.get(name) || undefined;

export function queryNumber(
  request: Request,
  name: string,
): number | undefined {
  const value = queryValue(request, name);
  return value === undefined ? undefined : Number(value);
}

export const invalidField = (path: string, message: string) =>
  new CommandError("invalid_input", { issues: [{ path, message }] });

/** Leave out `bodyOperationId` where the header is required. */
export function readOperationId(
  request: Request,
  bodyOperationId?: unknown,
): Id {
  const value = request.headers.get("idempotency-key") ?? bodyOperationId;
  const parsed = operationIdSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw invalidField("idempotency-key", "A lowercase UUID is required");
}

const stores = new Map<string, LocalAttachmentStore>();

export function getAttachmentStore(): LocalAttachmentStore {
  const { fileRoot, maxUploadBytes } = readRuntimeConfig(process.env);
  const key = `${maxUploadBytes}:${fileRoot}`;
  let store = stores.get(key);
  if (!store) {
    store = new LocalAttachmentStore({
      rootDir: fileRoot,
      maxBytes: maxUploadBytes,
    });
    stores.set(key, store);
  }
  return store;
}

interface UploadClaim {
  actorId: Id;
  projectId: Id;
  sha256: string;
  sizeBytes: number;
}

const uploadMac = (claim: UploadClaim, expiresAt: number) =>
  createHmac("sha256", readRuntimeConfig(process.env).sessionSecret)
    .update(
      `${claim.actorId}:${claim.projectId}:${claim.sha256}:${claim.sizeBytes}:${expiresAt}`,
    )
    .digest();

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Proves that this actor sent these bytes to this project. */
export function signUploadToken({
  ttlSeconds = 3600,
  ...claim
}: UploadClaim & { ttlSeconds?: number }): string {
  const expiresAt = nowSeconds() + ttlSeconds;
  return `${expiresAt}.${uploadMac(claim, expiresAt).toString("hex")}`;
}

export function verifyUploadToken(token: string, claim: UploadClaim): boolean {
  const [, expiry, mac] = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token) ?? [];
  if (expiry === undefined || mac === undefined) return false;
  const expiresAt = Number(expiry);
  const matches = timingSafeEqual(
    Buffer.from(mac, "hex"),
    uploadMac(claim, expiresAt),
  );
  return matches && expiresAt > nowSeconds();
}

async function canReadFile(
  sql: postgres.Sql,
  actorId: Id,
  projectId: Id,
  sha256: string,
): Promise<boolean> {
  const holders = await sql<
    { projectId: Id; visibility: "public" | "private" }[]
  >`
    select r.project_id as "projectId", r.visibility
    from revision_assets f
    join record_revisions r
      on r.origin_id = f.origin_id and r.id = f.revision_id
    where f.sha256 = ${sha256}
    group by r.project_id, r.visibility
    order by r.project_id = ${projectId} desc, r.visibility desc`;
  for (const holder of holders) {
    const { allowed } = await authorizeDbAction(sql, {
      actorId,
      action: "record.read",
      projectId: holder.projectId,
      recordVisibility: holder.visibility,
    });
    if (allowed) return true;
  }
  return false;
}

type ClaimedAttachment = RevisionAttachment & { uploadToken?: unknown };

/**
 * Knowing a digest is not a right to the file. The writer must have uploaded it
 * to this project or already be able to read it. Every refusal looks the same,
 * so it never reveals whether a digest is stored.
 */
export async function authorizeAttachmentsForWrite(
  sql: postgres.Sql,
  input: { actorId: Id; projectId: Id; attachments: ClaimedAttachment[] },
): Promise<void> {
  const { actorId, projectId, attachments } = input;
  for (const { sha256, sizeBytes, uploadToken } of attachments) {
    const claim = { actorId, projectId, sha256, sizeBytes };
    if (
      typeof uploadToken === "string" &&
      verifyUploadToken(uploadToken, claim)
    )
      continue;
    if (await canReadFile(sql, actorId, projectId, sha256)) continue;
    throw new AccessError("forbidden");
  }
}

/** Parses a draft without its upload tokens, then checks each file with them. */
export async function readAuthorizedDraft<
  Draft extends { projectId: Id; attachments: RevisionAttachment[] },
>(
  actorId: Id,
  body: Record<string, unknown>,
  parse: (body: object) => Draft,
): Promise<Draft> {
  const tokens: unknown[] = [];
  const strip = (file: unknown) => {
    const { uploadToken, ...rest } = Object(file);
    tokens.push(uploadToken);
    return rest;
  };
  const { attachments } = body;
  const draft = parse({
    ...body,
    attachments: Array.isArray(attachments)
      ? attachments.map(strip)
      : attachments,
  });
  await authorizeAttachmentsForWrite(getWebSql(), {
    actorId,
    projectId: draft.projectId,
    attachments: draft.attachments.map((file, index) => ({
      ...file,
      uploadToken: tokens[index],
    })),
  });
  return draft;
}

/** Types a browser never runs. Everything else is sent as plain bytes. */
const INERT_TYPES = new Map([
  ["text/plain", "text/plain; charset=utf-8"],
  ["text/csv", "text/csv; charset=utf-8"],
  ["application/pdf", "application/pdf"],
  ["application/json", "application/json"],
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/webp", "image/webp"],
]);

export function downloadHeaders(
  file: Omit<AuthorizedDownload, "stream">,
): Headers {
  const type = file.mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  const filename = file.name.replace(/[^A-Za-z0-9._ -]/g, "_");
  return new Headers({
    "content-type": INERT_TYPES.get(type) ?? "application/octet-stream",
    "content-disposition": `attachment; filename="${filename}"`,
    "content-length": String(file.sizeBytes),
    "content-security-policy": "sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    etag: `"${file.sha256}"`,
  });
}
