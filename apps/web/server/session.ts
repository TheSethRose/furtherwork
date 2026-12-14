import { type Id, idSchema } from "@furtherwork/contracts";
import {
  type AccessAction,
  AccessError,
  type AccessErrorCode,
  type AccountSummary,
  authenticateSession,
  authorizeDbAction,
  findAccountByUsername,
  type SignedIn,
} from "@furtherwork/core/access";
import { readRuntimeConfig } from "@furtherwork/core/config";
import { getWebSql } from "./db";
import type { RouteHandler } from "./request-log";

const SESSION_COOKIE = "fw_session";

type Authenticated = NonNullable<
  Awaited<ReturnType<typeof authenticateSession>>
>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const STATUS: Record<AccessErrorCode, number> = {
  invalid_input: 400,
  invalid_password: 400,
  invalid_invitation: 400,
  invalid_recovery: 400,
  invalid_credentials: 401,
  account_suspended: 401,
  forbidden: 403,
  access_denied: 403,
  self_suspension: 403,
  last_admin: 403,
  not_found: 404,
  username_taken: 409,
  already_bootstrapped: 409,
  last_owner: 409,
  busy: 409,
  storage_failure: 500,
};

export function json(
  body: unknown,
  { status = 200, cookie }: { status?: number; cookie?: string } = {},
): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (cookie !== undefined) headers.set("set-cookie", cookie);
  return Response.json(body, { status, headers });
}

function errorResponse(error: unknown): Response {
  const status =
    error instanceof AccessError
      ? STATUS[error.code]
      : error instanceof HttpError
        ? error.status
        : 500;
  const { code, message } =
    status === 500
      ? { code: "internal_error", message: "Something went wrong" }
      : (error as AccessError | HttpError);
  return json({ error: { code, message } }, { status });
}

/** Turns anything thrown into the API error format. */
export function api(handler: RouteHandler): RouteHandler {
  return async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

/** Field types are only claimed here. The access functions validate them. */
export async function readJson<Body extends object>(
  request: Request,
): Promise<Body> {
  let body: unknown;
  try {
    body = JSON.parse((await request.text()) || "{}");
  } catch {
    throw new AccessError("invalid_input");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AccessError("invalid_input");
  }
  return body as Body;
}

function serializeCookie(value: string, maxAge: number): string {
  const { publicUrl } = readRuntimeConfig(process.env);
  const secure = publicUrl.startsWith("https://") ? "; Secure" : "";
  return `${SESSION_COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export function sessionCookie({ token, session }: SignedIn): string {
  const seconds = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
  return serializeCookie(token, Math.max(0, seconds));
}

export const clearedCookie = () => serializeCookie("", 0);

export function readSessionToken(request: Request): string | null {
  const prefix = `${SESSION_COOKIE}=`;
  const cookie = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie?.slice(prefix.length) || null;
}

export function requireSameOrigin(request: Request): void {
  const referer = request.headers.get("referer") ?? "";
  const origin =
    request.headers.get("origin") ??
    (URL.canParse(referer) ? new URL(referer).origin : null);
  const { allowedOrigins } = readRuntimeConfig(process.env);
  if (origin === null || !allowedOrigins.includes(origin)) {
    throw new HttpError(403, "forbidden", "Cross-origin request rejected");
  }
}

export async function authenticate(
  request: Request,
): Promise<Authenticated | null> {
  const token = readSessionToken(request);
  return token === null ? null : authenticateSession(getWebSql(), token);
}

/** Every request that can change something must also be same-origin. */
export async function requireAuth(request: Request): Promise<Authenticated> {
  if (!["GET", "HEAD"].includes(request.method)) requireSameOrigin(request);
  const current = await authenticate(request);
  if (!current) throw new HttpError(401, "unauthenticated", "Sign in first");
  return current;
}

/** Checks the caller first, so only people with the right can probe usernames. */
export async function findProjectTarget(
  scope: { actorId: Id; projectId: string; action: AccessAction },
  username: unknown,
): Promise<AccountSummary> {
  if (!idSchema.safeParse(scope.projectId).success) {
    throw new AccessError("invalid_input");
  }
  const { allowed } = await authorizeDbAction(getWebSql(), scope);
  if (!allowed) throw new AccessError("forbidden");
  if (typeof username !== "string") throw new AccessError("invalid_input");
  const account = await findAccountByUsername(getWebSql(), username);
  if (!account) throw new AccessError("not_found");
  return account;
}
