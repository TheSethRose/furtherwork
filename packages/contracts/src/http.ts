import { z } from "zod";
import {
  idSchema,
  provenanceSchema,
  type RecordContent,
  recordContentSchema,
  recordRevisionSchema,
  reuseTermsSchema,
  revisionRefSchema,
  visibilitySchema,
} from "./records";

/** First two client operations only (TODO 02.06, 02.09). Specification, not a server. */
export const requestIdSchema = idSchema;
export const operationIdSchema = idSchema;
export const bearerAuthorizationSchema = z
  .string()
  .regex(/^Bearer \S+$/i)
  .max(8192);
export const sessionCookieSchema = z
  .string()
  .regex(/(?:^|;\s*)session=[^;\s][^;]*?(?:;|$)/)
  .max(8192);
const hasAuth = (h: { authorization?: unknown; cookie?: unknown }) =>
  h.authorization !== undefined || h.cookie !== undefined;
const authRequired = "Session cookie or bearer token required";

export const createRecordHeadersSchema = z
  .strictObject({
    "x-request-id": requestIdSchema,
    "idempotency-key": operationIdSchema,
    "content-type": z.literal("application/json"),
    authorization: bearerAuthorizationSchema.optional(),
    cookie: sessionCookieSchema.optional(),
  })
  .refine(hasAuth, { message: authRequired, path: ["authorization"] });
export const listRecordRevisionsHeadersSchema = z
  .strictObject({
    "x-request-id": requestIdSchema,
    authorization: bearerAuthorizationSchema.optional(),
    cookie: sessionCookieSchema.optional(),
  })
  .refine(hasAuth, { message: authRequired, path: ["authorization"] });
export const createRecordParamsSchema = z.strictObject({ id: idSchema });
export const listRecordRevisionsParamsSchema = z.strictObject({ id: idSchema });

/** Opaque: clients pass `nextCursor` back unchanged and never construct one. */
export const opaqueCursorSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+={0,2}$/)
  .max(2048);
export const listRecordRevisionsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: opaqueCursorSchema.optional(),
});
export const revisionPageInfoSchema = z.strictObject({
  nextCursor: opaqueCursorSchema.nullable(),
  limit: z.number().int().min(1).max(100),
});

export const apiErrorCodeSchema = z.enum([
  "validation_failed",
  "unauthorized",
  "forbidden",
  "not_found",
  "version_conflict",
  "idempotency_conflict",
  "rate_limited",
  "service_unavailable",
  "internal_error",
]);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
/** Only these may be retried automatically (with backoff / Retry-After). */
export const retryableApiErrorCodes: readonly ApiErrorCode[] = [
  "rate_limited",
  "service_unavailable",
  "internal_error",
];
export const apiErrorFieldIssueSchema = z.strictObject({
  path: z.string().min(1).max(500),
  message: z.string().regex(/\S/).max(1000),
});
export const apiErrorSchema = z.strictObject({
  code: apiErrorCodeSchema,
  message: z.string().regex(/\S/).max(1000),
  requestId: requestIdSchema,
  retryable: z.boolean(),
  fieldIssues: z.array(apiErrorFieldIssueSchema).max(100).optional(),
  currentRevision: revisionRefSchema.optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
export const versionConflictErrorSchema = apiErrorSchema.extend({
  code: z.literal("version_conflict"),
  retryable: z.literal(false),
  currentRevision: revisionRefSchema,
});
export type VersionConflictError = z.infer<typeof versionConflictErrorSchema>;

/** Question branch of the shared content union: this operation creates questions only. */
function findQuestionContent() {
  for (const option of recordContentSchema.options) {
    const kind = option.shape.kind;
    if ("value" in kind && kind.value === "question") return option;
  }
  throw new Error("recordContentSchema has no question content");
}
export const questionContentSchema = findQuestionContent() as z.ZodType<
  Extract<RecordContent, { kind: "question" }>
>;

/** Server assigns IDs, project, operation, authorship, timestamps, parents. Strict. */
export const createRecordRequestSchema = z.strictObject({
  content: questionContentSchema,
  visibility: visibilitySchema,
  reuseTerms: reuseTermsSchema,
  provenance: provenanceSchema,
});
export type CreateRecordRequest = z.infer<typeof createRecordRequestSchema>;

export const createRecordResponseSchema = z
  .strictObject({
    revision: recordRevisionSchema,
    operationId: operationIdSchema,
    requestId: requestIdSchema,
    replayed: z.boolean(),
  })
  .superRefine(({ revision, operationId }, ctx) => {
    if (revision.operationId !== operationId) {
      ctx.addIssue({
        code: "custom",
        path: ["revision", "operationId"],
        message: "Revision operationId must equal response operationId",
      });
    }
    if (revision.content.kind !== "question") {
      ctx.addIssue({
        code: "custom",
        path: ["revision", "content", "kind"],
        message: "Created revision must be a question",
      });
    }
    if (revision.parents.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["revision", "parents"],
        message: "Created revision must be a root with no parents",
      });
    }
  });
export type CreateRecordResponse = z.infer<typeof createRecordResponseSchema>;

/**
 * Oldest first. Every revision belongs to `recordId`, one origin, project, and
 * kind. Bounded by `pageInfo.limit`; a parent in this page must precede its child.
 */
export const listRecordRevisionsResponseSchema = z
  .strictObject({
    recordId: idSchema,
    revisions: z.array(recordRevisionSchema).max(100),
    pageInfo: revisionPageInfoSchema,
  })
  .superRefine(({ recordId, revisions, pageInfo }, ctx) => {
    const origins = new Set<string>();
    const projects = new Set<string>();
    const kinds = new Set<string>();
    const seen = new Set<string>();
    const indexes = new Map<string, number>();
    const reject = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (revisions.length > pageInfo.limit)
      reject(["revisions"], "revisions exceeds pageInfo.limit");
    for (const [i, { ref, projectId, content }] of revisions.entries()) {
      if (ref.recordId !== recordId)
        reject(["revisions", i, "ref", "recordId"], "recordId mismatch");
      origins.add(ref.originId);
      projects.add(projectId);
      kinds.add(content.kind);
      const key = `${ref.originId}/${ref.recordId}/${ref.revisionId}`;
      if (seen.has(key))
        reject(["revisions", i, "ref", "revisionId"], "duplicate revision");
      seen.add(key);
      if (!indexes.has(key)) indexes.set(key, i);
    }
    if (origins.size > 1) reject(["revisions"], "mixed origins");
    if (projects.size > 1) reject(["revisions"], "mixed projects");
    if (kinds.size > 1) reject(["revisions"], "mixed kinds");
    for (const [i, { parents }] of revisions.entries()) {
      for (const [j, p] of parents.entries()) {
        const at = indexes.get(`${p.originId}/${p.recordId}/${p.revisionId}`);
        if (at !== undefined && at > i)
          reject(
            ["revisions", i, "parents", j],
            "parent appears later in page",
          );
      }
    }
  });
export type ListRecordRevisionsResponse = z.infer<
  typeof listRecordRevisionsResponseSchema
>;
export const createRecordPath = "/api/v1/projects/{id}/records" as const;
export const listRecordRevisionsPath =
  "/api/v1/records/{id}/revisions" as const;

type JsonSchema = Record<string, unknown>;
function jsonSchema(schema: z.ZodType): JsonSchema {
  const copy = { ...z.toJSONSchema(schema) } as JsonSchema;
  delete copy.$schema;
  return copy;
}
function propertiesOf(schema: z.ZodType): Record<string, JsonSchema> {
  return (jsonSchema(schema) as { properties: Record<string, JsonSchema> })
    .properties;
}
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const param = (
  name: string,
  where: string,
  required: boolean,
  schema: unknown,
) => ({ name, in: where, required, schema });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const err = (description: string, retryAfter = false) => ({
  description,
  ...(retryAfter
    ? {
        headers: { "retry-after": { schema: { type: "integer", minimum: 0 } } },
      }
    : {}),
  content: json("ApiError"),
});
const stdErrors = {
  "401": err("Missing or invalid session cookie or bearer token."),
  "403": err("Authenticated actor lacks permission."),
  "429": err("Rate limited; retry after the delay.", true),
  "500": err("Internal error; retryable."),
  "503": err("Service unavailable; retryable.", true),
};
const reqIdHeader = { description: "Echo of x-request-id.", schema: ref("Id") };
const ok = (description: string, schema: string, extra = {}) => ({
  description,
  headers: { "x-request-id": reqIdHeader, ...extra },
  content: json(schema),
});

export function createRecordApiOpenApiDocument() {
  const q = propertiesOf(listRecordRevisionsQuerySchema);
  const ch = propertiesOf(createRecordHeadersSchema);
  const lh = propertiesOf(listRecordRevisionsHeadersSchema);
  return {
    openapi: "3.1.0",
    info: {
      title: "Furtherwork API",
      version: "1.0.0",
      description:
        "Contract for the first two client operations only: create a question and read revision history. Other /api/v1 routes are not specified. Errors use the ApiError envelope. Retry only retryable codes, with backoff, honoring Retry-After on 429/503.",
    },
    security: [{ sessionCookie: [] }, { bearerAuth: [] }],
    paths: {
      [createRecordPath]: {
        post: {
          summary: "Create a question record in a project",
          description:
            "Project follows the path; server assigns IDs, authorship, timestamps, empty parents. Idempotency-Key is the operation identity: same key + same body replays the original (200, replayed true); same key + different body is 409 idempotency_conflict; version_conflict names currentRevision. Never retry other 4xx.",
          parameters: [
            param("id", "path", true, ref("Id")),
            param("x-request-id", "header", true, ch["x-request-id"]),
            param("idempotency-key", "header", true, ch["idempotency-key"]),
            param("content-type", "header", true, ch["content-type"]),
          ],
          requestBody: { required: true, content: json("CreateRecordRequest") },
          responses: {
            ...stdErrors,
            "201": ok(
              "Created. Location is the history URL.",
              "CreateRecordResponse",
              {
                location: { schema: { type: "string" } },
              },
            ),
            "200": ok(
              "Idempotent replay (replayed true).",
              "CreateRecordResponse",
            ),
            "404": err("Project not found."),
            "409": err("Idempotency conflict or version_conflict."),
            "422": err("Validation failed, including managed fields."),
          },
        },
      },
      [listRecordRevisionsPath]: {
        get: {
          summary: "Read a record's revision history, oldest first",
          description:
            "Safe to retry. Page with limit (1-100, default 50) and pageInfo.nextCursor passed back unchanged as cursor; null nextCursor ends the history.",
          parameters: [
            param("id", "path", true, ref("Id")),
            param("x-request-id", "header", true, lh["x-request-id"]),
            param("limit", "query", false, q.limit),
            param("cursor", "query", false, q.cursor),
          ],
          responses: {
            ...stdErrors,
            "200": ok("One page, oldest first.", "ListRecordRevisionsResponse"),
            "404": err("Record not found."),
            "422": err("Validation failed (bad cursor or limit)."),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        sessionCookie: { type: "apiKey", in: "cookie", name: "session" },
        bearerAuth: { type: "http", scheme: "bearer" },
      },
      schemas: {
        Id: jsonSchema(idSchema),
        QuestionContent: jsonSchema(questionContentSchema),
        CreateRecordRequest: jsonSchema(createRecordRequestSchema),
        RecordRevision: jsonSchema(recordRevisionSchema),
        CreateRecordResponse: jsonSchema(createRecordResponseSchema),
        ListRecordRevisionsResponse: jsonSchema(
          listRecordRevisionsResponseSchema,
        ),
        ApiError: jsonSchema(apiErrorSchema),
        VersionConflictError: jsonSchema(versionConflictErrorSchema),
      },
    },
  };
}
export const recordApiOpenApiDocument = createRecordApiOpenApiDocument();
export type RecordApiOpenApiDocument = ReturnType<
  typeof createRecordApiOpenApiDocument
>;
