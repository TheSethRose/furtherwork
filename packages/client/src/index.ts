import {
  type Health,
  healthSchema,
  type Id,
  type RecordKind,
  type RecordRevision,
  type RevisionRef,
  type Visibility,
} from "@furtherwork/contracts";
import {
  type ApiErrorCode,
  apiErrorCodeSchema,
  retryableApiErrorCodes,
} from "@furtherwork/contracts/http";

export async function getHealth(baseUrl: string): Promise<Health> {
  const response = await fetch(new URL("/api/health", baseUrl));
  if (!response.ok) {
    throw new Error(`Health check failed with HTTP ${response.status}`);
  }
  return healthSchema.parse(await response.json());
}

/**
 * Package 13.06: the typed HTTP client for the `/api/v1` surface.
 *
 * Security invariants:
 * - `baseUrl` must be an `https:` origin, or `http:` on loopback.
 * - A bearer token is only ever sent to that origin. Redirects are refused
 *   (`redirect: "manual"`), cookies are never attached (`credentials:
 *   "omit"`), and every request URL is checked against the base origin.
 * - Mutating calls reuse one `Idempotency-Key` across safe retries, so a
 *   retried write can never run twice.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ["1"] as const;
export type SupportedProtocolVersion =
  (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

const PROTOCOL_VERSIONS: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS;

/** A server object the client passes through without re-validating it. */
export type ServerObject = Record<string, unknown>;

export type ClientErrorCode =
  | ApiErrorCode
  | "invalid_base_url"
  | "cross_origin_redirect_blocked"
  | "cross_origin_request_blocked"
  | "incompatible_protocol_version"
  | "network_error"
  | "aborted"
  | "invalid_response";

const RETRYABLE_CODES: readonly string[] = retryableApiErrorCodes;

const isRetryableCode = (code: ClientErrorCode): boolean =>
  RETRYABLE_CODES.includes(code);

const CODE_BY_STATUS: Record<number, ApiErrorCode> = {
  400: "validation_failed",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "version_conflict",
  422: "validation_failed",
  429: "rate_limited",
  500: "internal_error",
  503: "service_unavailable",
};

export interface FurtherworkClientErrorOptions {
  status?: number;
  code: ClientErrorCode;
  requestId?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
  currentRevision?: RevisionRef;
  lateDraftRef?: ServerObject;
  recovery?: ServerObject;
  cause?: unknown;
}

/** Every failure the client reports, with what a caller needs to recover. */
export class FurtherworkClientError extends Error {
  override readonly name: string = "FurtherworkClientError";
  readonly status: number;
  readonly code: ClientErrorCode;
  readonly requestId: string;
  readonly retryable: boolean;
  /** From `Retry-After` on 429/503, in seconds. */
  readonly retryAfterSeconds: number | undefined;
  /** Set on `version_conflict`: the revision to build on. */
  readonly currentRevision: RevisionRef | undefined;
  /** Set when a claim was lost: the draft that was saved instead. */
  readonly lateDraftRef: ServerObject | undefined;
  /** Set when a cursor must be rebuilt, e.g. `{ action: "resync" }`. */
  readonly recovery: ServerObject | undefined;

  constructor(message: string, options: FurtherworkClientErrorOptions) {
    super(message, { cause: options.cause });
    this.status = options.status ?? 0;
    this.code = options.code;
    this.requestId = options.requestId ?? "";
    this.retryable = options.retryable ?? isRetryableCode(options.code);
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.currentRevision = options.currentRevision;
    this.lateDraftRef = options.lateDraftRef;
    this.recovery = options.recovery;
  }
}

/** The server answered, but no protocol version the client speaks overlaps. */
export class IncompatibleServerError extends FurtherworkClientError {
  override readonly name: string = "IncompatibleServerError";
  readonly serverProtocolVersion: string;
  readonly supportedProtocolVersions: readonly string[];

  constructor(
    serverProtocolVersion: string,
    supportedProtocolVersions: readonly string[],
  ) {
    super(
      `Server protocol version ${serverProtocolVersion} is not supported; this client speaks ${PROTOCOL_VERSIONS.join(", ")}`,
      { code: "incompatible_protocol_version", retryable: false },
    );
    this.serverProtocolVersion = serverProtocolVersion;
    this.supportedProtocolVersions = supportedProtocolVersions;
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface FurtherworkClientOptions {
  /** `https://host[:port]`, or `http://loopback[:port]`. */
  baseUrl: string;
  /** An agent bearer token. A person's cookie is never forwarded. */
  token?: string;
  /** Sent as `x-agent-model`, for attribution. It grants nothing. */
  agentModel?: string;
  fetchImpl?: FetchLike;
  /** Retries for retryable 429/503/500 answers. Default 2. */
  maxRetries?: number;
}

export interface RequestOptions {
  signal?: AbortSignal | undefined;
  /** Overrides the generated key. Reuse the first one when resending by hand. */
  idempotencyKey?: string;
}

export interface MetaResponse {
  installationId: Id;
  protocolVersion: string;
  supportedProtocolVersions: string[];
  capabilities: string[];
  authModes: string[];
}

export interface SearchResultItem {
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
  snippet: string;
  visibility: Visibility;
  isCurrent: boolean;
  /** Withdrawn work is returned with its status, never hidden. */
  withdrawn: boolean;
  score: number;
  explanation: ServerObject;
}

export interface RelatedRecord {
  relation: string;
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
}

export interface SearchResults {
  items: SearchResultItem[];
  totalCount: number;
  nextCursor: string | null;
  relatedRecords: RelatedRecord[];
}

export interface RecordSummary {
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
  visibility: Visibility;
  updatedAt: string;
  attachmentCount: number;
  outgoingLinkCount: number;
  incomingLinkCount: number;
}

export interface RecordDetail {
  revision: RecordRevision;
  revisionCount: number;
  attachments: ServerObject[];
  outgoingLinks: ServerObject[];
  incomingLinks: ServerObject[];
}

export interface RevisionWriteResult {
  revision: RecordRevision;
  operationId: Id;
  requestId: Id;
  replayed: boolean;
}

export interface RevisionPage {
  recordId: Id;
  revisions: RecordRevision[];
  pageInfo: { nextCursor: string | null; limit: number };
}

export interface TaskReservation {
  reservationId: Id;
  generation: number;
  claimantId: Id;
  claimantKind: string;
  state: string;
  isLive: boolean;
  claimedAt: string;
  expiresAt: string;
  checkpointRevisionId?: Id | null;
  submittedRevisionId?: Id | null;
  checkpointRef?: RevisionRef | null;
  submittedRef?: RevisionRef | null;
}

export interface TaskClaim {
  taskState: string;
  reservation: TaskReservation;
  operationId: Id;
  replayed: boolean;
}

export interface SavedWork extends TaskClaim {
  accepted: boolean;
  revisionRef: RevisionRef;
}

export interface CreatedTask {
  taskId: Id;
  taskState: string;
  operationId: Id;
  replayed: boolean;
}

export interface WorkQueueListItem {
  taskId: Id;
  projectId: Id;
  title: string;
  state: string;
  claimable: boolean;
  topic: string | null;
  estimatedMinutes: number | null;
  skill: string | null;
  baseRevisionRef: RevisionRef | null;
  proposalRef: RevisionRef | null;
  evidenceRef: RevisionRef | null;
  latestReservation: TaskReservation | null;
  lateDraftCount: number;
}

export interface Change {
  seq: number;
  type: string;
  revisionRef: RevisionRef | null;
  recordKind: RecordKind | null;
  taskId: Id | null;
  reviewId: Id | null;
  actorId: Id;
  createdAt: string;
}

export interface ChangePage {
  changes: Change[];
  pageInfo: { nextCursor: string; hasMore: boolean; limit: number };
}

/** A write result the server owns; the client does not re-validate it. */
export interface WriteResult {
  operationId: Id;
  replayed?: boolean;
  revision?: RecordRevision;
  [key: string]: unknown;
}

export type SearchQuery = {
  q?: string;
  projectId?: Id;
  kind?: RecordKind;
  includeWithdrawn?: boolean;
  limit?: number;
  cursor?: string | null;
};

export type ListRecordsQuery = {
  kind?: RecordKind;
  limit?: number;
};

export type ListRevisionsQuery = {
  limit?: number;
  cursor?: string;
};

export type ListChangesQuery = {
  cursor?: string;
  limit?: number;
};

export type ListTasksQuery = {
  topic?: string;
  maxMinutes?: number;
  skill?: string;
  ownerActorId?: Id;
  availability?: string;
  limit?: number;
};

export type ListReviewsQuery = {
  expertise?: string;
  state?: string;
  onlyOverdue?: boolean;
  limit?: number;
};

type QueryValues = Record<string, string | number | boolean | null | undefined>;

interface RequestSpec {
  method: "GET" | "POST";
  path: string;
  query: QueryValues | undefined;
  body: unknown;
  signal: AbortSignal | undefined;
  idempotencyKey: string | undefined;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const randomUuid = (): string => globalThis.crypto.randomUUID();

const asRecord = (value: unknown): ServerObject | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as ServerObject)
    : null;

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asRevisionRef = (value: unknown): RevisionRef | undefined => {
  const record = asRecord(value);
  const originId = asString(record?.originId);
  const recordId = asString(record?.recordId);
  const revisionId = asString(record?.revisionId);
  return originId !== undefined &&
    recordId !== undefined &&
    revisionId !== undefined
    ? {
        originId: originId as Id,
        recordId: recordId as Id,
        revisionId: revisionId as Id,
      }
    : undefined;
};

const parseJson = (text: string): unknown => {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** `Retry-After` is seconds, or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d{1,6}$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function invalidBaseUrl(reason: string): FurtherworkClientError {
  return new FurtherworkClientError(`Invalid baseUrl: ${reason}`, {
    code: "invalid_base_url",
    retryable: false,
  });
}

/** An https origin, or http on loopback. No path, query, or credentials. */
function normalizeBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidBaseUrl("not an absolute URL");
  }
  const secure = url.protocol === "https:";
  const loopback =
    url.protocol === "http:" &&
    LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase());
  if (!secure && !loopback) {
    throw invalidBaseUrl("use https, or http on a loopback host");
  }
  if (url.hostname === "") throw invalidBaseUrl("host is missing");
  if (url.username !== "" || url.password !== "") {
    throw invalidBaseUrl("credentials are not allowed");
  }
  if (url.search !== "" || url.hash !== "") {
    throw invalidBaseUrl("a query or fragment is not allowed");
  }
  if (url.pathname !== "/") throw invalidBaseUrl("a path is not allowed");
  return url;
}

function abortedError(signal: AbortSignal | undefined): FurtherworkClientError {
  return new FurtherworkClientError("Request was aborted", {
    code: "aborted",
    retryable: false,
    ...(signal?.reason !== undefined && { cause: signal.reason }),
  });
}

const isRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" ||
  (response.status >= 300 && response.status < 400);

const sessionKey = (id: Id): string => encodeURIComponent(id);

export class FurtherworkClient {
  readonly baseUrl: string;
  readonly origin: string;
  readonly token: string | undefined;
  readonly agentModel: string | undefined;
  readonly maxRetries: number;
  private readonly base: URL;
  private readonly fetchImpl: FetchLike;

  constructor(options: FurtherworkClientOptions) {
    this.base = normalizeBaseUrl(options.baseUrl);
    this.baseUrl = this.base.toString().replace(/\/$/, "");
    this.origin = this.base.origin;
    this.token = options.token;
    this.agentModel = options.agentModel;
    this.maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 2));
    const provided = options.fetchImpl;
    this.fetchImpl =
      provided ?? ((input, init) => globalThis.fetch(input, init));
  }

  // Discovery -------------------------------------------------------------

  getMeta(opts?: RequestOptions): Promise<MetaResponse> {
    return this.get<MetaResponse>("/api/v1/meta", undefined, opts);
  }

  /**
   * Refuses a server with no protocol version this client speaks. A newer
   * server that still lists ours is compatible, since the intersection is not
   * empty.
   */
  async checkCompatibility(opts?: RequestOptions): Promise<MetaResponse> {
    const meta = await this.getMeta(opts);
    const offered = Array.isArray(meta.supportedProtocolVersions)
      ? meta.supportedProtocolVersions
      : [meta.protocolVersion];
    const shared = offered.filter((version) =>
      PROTOCOL_VERSIONS.includes(version),
    );
    if (shared.length === 0) {
      throw new IncompatibleServerError(meta.protocolVersion, offered);
    }
    return meta;
  }

  // Projects --------------------------------------------------------------

  listProjects(opts?: RequestOptions): Promise<{ projects: ServerObject[] }> {
    return this.get<{ projects: ServerObject[] }>(
      "/api/v1/projects",
      undefined,
      opts,
    );
  }

  getProject(
    projectId: Id,
    opts?: RequestOptions,
  ): Promise<{ project: ServerObject; questions: RecordSummary[] }> {
    return this.get<{ project: ServerObject; questions: RecordSummary[] }>(
      `/api/v1/projects/${sessionKey(projectId)}`,
      undefined,
      opts,
    );
  }

  listChanges(
    projectId: Id,
    query?: ListChangesQuery,
    opts?: RequestOptions,
  ): Promise<ChangePage> {
    return this.get<ChangePage>(
      `/api/v1/projects/${sessionKey(projectId)}/changes`,
      query,
      opts,
    );
  }

  // Search ----------------------------------------------------------------

  search(
    query: string | SearchQuery,
    opts?: RequestOptions,
  ): Promise<SearchResults> {
    const input = typeof query === "string" ? { q: query } : query;
    return this.get<SearchResults>("/api/v1/search", input, opts);
  }

  // Records ---------------------------------------------------------------

  listRecords(
    projectId: Id,
    query?: ListRecordsQuery,
    opts?: RequestOptions,
  ): Promise<{ records: RecordSummary[] }> {
    return this.get<{ records: RecordSummary[] }>(
      `/api/v1/projects/${sessionKey(projectId)}/records`,
      query,
      opts,
    );
  }

  createRecord(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<RevisionWriteResult> {
    return this.post<RevisionWriteResult>(
      `/api/v1/projects/${sessionKey(projectId)}/records`,
      body,
      opts,
    );
  }

  getRecord(
    recordId: Id,
    opts?: RequestOptions,
  ): Promise<{ record: RecordDetail }> {
    return this.get<{ record: RecordDetail }>(
      `/api/v1/records/${sessionKey(recordId)}`,
      undefined,
      opts,
    );
  }

  reviseRecord(
    recordId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<RevisionWriteResult> {
    return this.post<RevisionWriteResult>(
      `/api/v1/records/${sessionKey(recordId)}`,
      body,
      opts,
    );
  }

  listRevisions(
    recordId: Id,
    query?: ListRevisionsQuery,
    opts?: RequestOptions,
  ): Promise<RevisionPage> {
    return this.get<RevisionPage>(
      `/api/v1/records/${sessionKey(recordId)}/revisions`,
      query,
      opts,
    );
  }

  // Tasks -----------------------------------------------------------------

  listTasks(
    projectId: Id,
    query?: ListTasksQuery,
    opts?: RequestOptions,
  ): Promise<{ tasks: WorkQueueListItem[] }> {
    return this.get<{ tasks: WorkQueueListItem[] }>(
      `/api/v1/projects/${sessionKey(projectId)}/tasks`,
      query,
      opts,
    );
  }

  createTask(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<CreatedTask> {
    return this.post<CreatedTask>(
      `/api/v1/projects/${sessionKey(projectId)}/tasks`,
      body,
      opts,
    );
  }

  getTask(taskId: Id, opts?: RequestOptions): Promise<{ task: ServerObject }> {
    return this.get<{ task: ServerObject }>(
      `/api/v1/tasks/${sessionKey(taskId)}`,
      undefined,
      opts,
    );
  }

  claimTask(
    taskId: Id,
    body?: ServerObject,
    opts?: RequestOptions,
  ): Promise<TaskClaim> {
    return this.post<TaskClaim>(
      `/api/v1/tasks/${sessionKey(taskId)}/claim`,
      body ?? {},
      opts,
    );
  }

  renewTask(
    taskId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<TaskClaim> {
    return this.post<TaskClaim>(
      `/api/v1/tasks/${sessionKey(taskId)}/renew`,
      body,
      opts,
    );
  }

  releaseTask(
    taskId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<TaskClaim> {
    return this.post<TaskClaim>(
      `/api/v1/tasks/${sessionKey(taskId)}/release`,
      body,
      opts,
    );
  }

  expireTask(
    taskId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<TaskClaim> {
    return this.post<TaskClaim>(
      `/api/v1/tasks/${sessionKey(taskId)}/expire`,
      body,
      opts,
    );
  }

  checkpointTask(
    taskId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<SavedWork> {
    return this.post<SavedWork>(
      `/api/v1/tasks/${sessionKey(taskId)}/checkpoint`,
      body,
      opts,
    );
  }

  submitTask(
    taskId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<SavedWork> {
    return this.post<SavedWork>(
      `/api/v1/tasks/${sessionKey(taskId)}/submit`,
      body,
      opts,
    );
  }

  // Methods and proposals ------------------------------------------------

  listMethods(
    projectId: Id,
    opts?: RequestOptions,
  ): Promise<{ methods: ServerObject[] }> {
    return this.get<{ methods: ServerObject[] }>(
      `/api/v1/projects/${sessionKey(projectId)}/methods`,
      undefined,
      opts,
    );
  }

  publishMethod(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<WriteResult> {
    return this.post<WriteResult>(
      `/api/v1/projects/${sessionKey(projectId)}/methods`,
      body,
      opts,
    );
  }

  createProposal(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<WriteResult> {
    return this.post<WriteResult>(
      `/api/v1/projects/${sessionKey(projectId)}/proposals`,
      body,
      opts,
    );
  }

  // Reviews and corrections ----------------------------------------------

  listReviews(
    projectId: Id,
    query?: ListReviewsQuery,
    opts?: RequestOptions,
  ): Promise<{ reviews: ServerObject[] }> {
    return this.get<{ reviews: ServerObject[] }>(
      `/api/v1/projects/${sessionKey(projectId)}/reviews`,
      query,
      opts,
    );
  }

  requestReview(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<WriteResult> {
    return this.post<WriteResult>(
      `/api/v1/projects/${sessionKey(projectId)}/reviews`,
      body,
      opts,
    );
  }

  decideReview(
    reviewId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<WriteResult> {
    return this.post<WriteResult>(
      `/api/v1/reviews/${sessionKey(reviewId)}/decide`,
      body,
      opts,
    );
  }

  recordCorrection(
    projectId: Id,
    body: ServerObject,
    opts?: RequestOptions,
  ): Promise<WriteResult> {
    return this.post<WriteResult>(
      `/api/v1/projects/${sessionKey(projectId)}/corrections`,
      body,
      opts,
    );
  }

  // Transport -------------------------------------------------------------

  private get<Result>(
    path: string,
    query: QueryValues | undefined,
    opts: RequestOptions | undefined,
  ): Promise<Result> {
    return this.send<Result>({
      method: "GET",
      path,
      query,
      body: undefined,
      signal: opts?.signal,
      idempotencyKey: undefined,
    });
  }

  private post<Result>(
    path: string,
    body: ServerObject,
    opts: RequestOptions | undefined,
  ): Promise<Result> {
    return this.send<Result>({
      method: "POST",
      path,
      query: undefined,
      body,
      signal: opts?.signal,
      idempotencyKey: opts?.idempotencyKey ?? randomUuid(),
    });
  }

  /** The request URL, proven to stay on the base origin. */
  private urlFor(path: string, query: QueryValues | undefined): URL {
    const url = new URL(path, this.base);
    if (url.origin !== this.origin) {
      throw new FurtherworkClientError(
        "Request target is not on the base origin",
        { code: "cross_origin_request_blocked", retryable: false },
      );
    }
    if (query) {
      for (const [name, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(name, String(value));
      }
    }
    return url;
  }

  private headersFor(
    spec: RequestSpec,
    requestId: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-request-id": requestId,
    };
    // One key per logical write, reused on every retry of it.
    if (spec.idempotencyKey !== undefined) {
      headers["idempotency-key"] = spec.idempotencyKey;
    }
    if (this.token !== undefined)
      headers.authorization = `Bearer ${this.token}`;
    if (this.agentModel !== undefined) {
      headers["x-agent-model"] = this.agentModel;
    }
    if (spec.body !== undefined) headers["content-type"] = "application/json";
    return headers;
  }

  private async send<Result>(spec: RequestSpec): Promise<Result> {
    if (spec.signal?.aborted) throw abortedError(spec.signal);
    const url = this.urlFor(spec.path, spec.query);
    const requestId = randomUuid();
    let attempt = 0;
    for (;;) {
      const headers = this.headersFor(spec, requestId);
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method: spec.method,
          headers,
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          ...(spec.body === undefined
            ? {}
            : { body: JSON.stringify(spec.body) }),
          ...(spec.signal === undefined ? {} : { signal: spec.signal }),
        });
      } catch (error) {
        if (spec.signal?.aborted) throw abortedError(spec.signal);
        throw new FurtherworkClientError(
          `Request failed: ${error instanceof Error ? error.message : "unknown error"}`,
          { code: "network_error", requestId, retryable: false, cause: error },
        );
      }
      // A redirect could carry the token to another origin, so none is followed.
      if (isRedirect(response)) {
        throw new FurtherworkClientError(
          "Refused to follow a redirect away from the base origin",
          {
            code: "cross_origin_redirect_blocked",
            status: response.status,
            requestId,
            retryable: false,
          },
        );
      }
      const text = await this.readBody(response, requestId, spec.signal);
      if (!response.ok) {
        const failure = this.failureFrom(response, parseJson(text), requestId);
        if (failure.retryable && attempt < this.maxRetries) {
          attempt += 1;
          await this.wait(failure.retryAfterSeconds, attempt, spec.signal);
          continue;
        }
        throw failure;
      }
      const payload = parseJson(text);
      if (payload === undefined) return undefined as Result;
      return payload as Result;
    }
  }

  private async readBody(
    response: Response,
    requestId: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      if (signal?.aborted) throw abortedError(signal);
      throw new FurtherworkClientError("Reading the response failed", {
        code: "network_error",
        status: response.status,
        requestId,
        retryable: false,
        cause: error,
      });
    }
  }

  private failureFrom(
    response: Response,
    payload: unknown,
    requestId: string,
  ): FurtherworkClientError {
    const body = asRecord(payload);
    const parsedCode = apiErrorCodeSchema.safeParse(body?.code).data;
    const code: ClientErrorCode =
      parsedCode ?? CODE_BY_STATUS[response.status] ?? "internal_error";
    const currentRevision = asRevisionRef(body?.currentRevision);
    const lateDraftRef = asRecord(body?.lateDraftRef);
    const recovery = asRecord(body?.recovery);
    const retryAfterSeconds = parseRetryAfter(
      response.headers.get("retry-after"),
    );
    return new FurtherworkClientError(
      asString(body?.message) ?? `Request failed with HTTP ${response.status}`,
      {
        status: response.status,
        code,
        requestId:
          asString(body?.requestId) ??
          response.headers.get("x-request-id") ??
          requestId,
        retryable: asBoolean(body?.retryable) ?? isRetryableCode(code),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        ...(currentRevision === undefined ? {} : { currentRevision }),
        ...(lateDraftRef === null ? {} : { lateDraftRef }),
        ...(recovery === null ? {} : { recovery }),
      },
    );
  }

  /** Honors `Retry-After`, else backs off briefly. Never outlives an abort. */
  private async wait(
    retryAfterSeconds: number | undefined,
    attempt: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const delayMs =
      retryAfterSeconds === undefined
        ? Math.min(1000, 50 * 2 ** (attempt - 1))
        : Math.max(0, retryAfterSeconds) * 1000;
    if (delayMs === 0) {
      if (signal?.aborted) throw abortedError(signal);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortedError(signal));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      // An abort that landed between the guard and the listener still ends it.
      if (signal?.aborted) onAbort();
    });
  }
}
