import { describe, expect, test } from "vitest";
import type { z } from "zod";
import {
  recordApiOpenApiDocument as apiDoc,
  apiErrorSchema,
  createRecordHeadersSchema as createHeaders,
  createRecordParamsSchema as createParams,
  createRecordPath,
  createRecordRequestSchema as createReq,
  createRecordResponseSchema as createRes,
  listRecordRevisionsHeadersSchema as listHeaders,
  listRecordRevisionsParamsSchema as listParams,
  listRecordRevisionsQuerySchema as listQuery,
  listRecordRevisionsPath,
  listRecordRevisionsResponseSchema as listRes,
  opaqueCursorSchema,
  retryableApiErrorCodes,
  versionConflictErrorSchema as versionErr,
} from "./http";
import {
  findRecordCollectionIssues,
  type RecordRevision,
  type RevisionRef,
} from "./records";

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORIGIN = id(1),
  PROJECT = id(10),
  RECORD = id(100),
  OP = id(20),
  REQ = id(21);
const ref = (n: number): RevisionRef => ({
  originId: ORIGIN,
  recordId: RECORD,
  revisionId: id(n),
});
const person = {
  type: "person",
  actor: { originId: ORIGIN, actorId: id(30) },
  displayName: "Contributor",
} as const;
const validRequest = {
  content: {
    kind: "question",
    title: "Why?",
    body: "What counts?",
    details: { answerCriteria: ["Decisive test"] },
  },
  visibility: "public",
  reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
  provenance: { sources: [] },
} as const;
function revision(over: Partial<RecordRevision> = {}): RecordRevision {
  return {
    schemaVersion: 1,
    ref: ref(1100),
    projectId: PROJECT,
    operationId: OP,
    parents: [],
    createdAt: "2026-12-13T20:00:00Z",
    contributors: [person],
    visibility: "public",
    reuseTerms: validRequest.reuseTerms,
    provenance: { sources: [] },
    content: { kind: "question", title: "Why?", body: "What counts?" },
    ...over,
  };
}
const accepts = (s: z.ZodTypeAny, v: unknown) => s.safeParse(v).success;

describe("first client contract", () => {
  test("valid question; rejects overpost, non-question, operation mismatch", () => {
    expect(createReq.parse(validRequest)).toEqual(validRequest);
    const ok = {
      revision: revision(),
      operationId: OP,
      requestId: REQ,
      replayed: false,
    };
    expect(createRes.parse(ok)).toEqual(ok);
    expect(accepts(createRes, { ...ok, operationId: id(99) })).toBe(false);
    expect(
      accepts(createRes, {
        ...ok,
        revision: revision({ parents: [ref(1099)] }),
      }),
    ).toBe(false);
    expect(
      accepts(createRes, {
        ...ok,
        revision: revision({
          content: { kind: "gap", title: "G", body: "B" },
        }),
      }),
    ).toBe(false);
    for (const f of [
      "contributors",
      "createdAt",
      "ref",
      "projectId",
      "operationId",
      "schemaVersion",
      "parents",
      "status",
    ]) {
      expect(accepts(createReq, { ...validRequest, [f]: {} }), f).toBe(false);
    }
    expect(
      accepts(createReq, {
        ...validRequest,
        content: { kind: "gap", title: "G", body: "B" },
      }),
    ).toBe(false);
    expect(accepts(createReq, { ...validRequest, reuseTerms: undefined })).toBe(
      false,
    );
  });

  test("linked history intact; rejects wrong record, origin, duplicates", () => {
    const first = revision();
    const second = revision({
      ref: ref(1101),
      operationId: id(22),
      parents: [first.ref],
      createdAt: "2026-12-13T21:00:00Z",
    });
    const page = {
      recordId: RECORD,
      revisions: [first, second],
      pageInfo: { nextCursor: "cursor_next-page-2", limit: 50 },
    };
    expect(listRes.parse(page)).toEqual(page);
    expect(
      findRecordCollectionIssues({ revisions: page.revisions, links: [] }),
    ).toEqual([]);
    const base = {
      recordId: RECORD,
      pageInfo: { nextCursor: null, limit: 50 },
    };
    for (const revisions of [
      [revision({ ref: { ...ref(1102), recordId: id(101) } })],
      [revision(), revision({ ref: { ...ref(1103), originId: id(2) } })],
      [revision(), revision()],
      [first, revision({ ref: ref(1105), projectId: id(11) })],
      [
        first,
        revision({
          ref: ref(1104),
          content: { kind: "gap", title: "G", body: "B" },
        }),
      ],
      [second, first],
    ])
      expect(accepts(listRes, { ...base, revisions })).toBe(false);
    expect(
      accepts(listRes, {
        ...base,
        revisions: [first, second],
        pageInfo: { nextCursor: null, limit: 1 },
      }),
    ).toBe(false);
    // Second page: parent is off-page (previous page), still valid.
    const secondPage = {
      recordId: RECORD,
      revisions: [second],
      pageInfo: { nextCursor: null, limit: 1 },
    };
    expect(listRes.parse(secondPage)).toEqual(secondPage);
  });

  test("required headers/auth, path params, coerced limit, opaque cursor", () => {
    const post = {
      "x-request-id": REQ,
      "idempotency-key": OP,
      "content-type": "application/json",
    };
    expect(accepts(createHeaders, { ...post, cookie: "session=abc" })).toBe(
      true,
    );
    expect(
      accepts(createHeaders, { ...post, authorization: "Bearer t1" }),
    ).toBe(true);
    expect(accepts(createHeaders, post)).toBe(false);
    for (const cookie of [
      "session=abc",
      "theme=dark; session=abc123",
      "session=abc; theme=dark",
    ])
      expect(accepts(createHeaders, { ...post, cookie }), cookie).toBe(true);
    for (const cookie of [
      "foo=bar",
      "session=",
      "session=; theme=dark",
      "session= ",
      "xsession=abc",
      "theme=dark",
    ])
      expect(accepts(createHeaders, { ...post, cookie }), cookie).toBe(false);
    expect(accepts(createHeaders, { ...post, authorization: "t1" })).toBe(
      false,
    );
    expect(
      accepts(createHeaders, { ...post, cookie: "s=1", "x-admin": "true" }),
    ).toBe(false);
    for (const m of [
      "x-request-id",
      "idempotency-key",
      "content-type",
    ] as const) {
      const h = { ...post, cookie: "session=abc" };
      delete h[m];
      expect(accepts(createHeaders, h), m).toBe(false);
    }
    expect(
      accepts(listHeaders, { "x-request-id": REQ, cookie: "session=abc" }),
    ).toBe(true);
    expect(accepts(listHeaders, { cookie: "session=abc" })).toBe(false);
    expect(accepts(createParams, { id: PROJECT })).toBe(true);
    expect(accepts(listParams, { id: id(255).toUpperCase() })).toBe(false);
    expect(accepts(createParams, { id: PROJECT, other: "x" })).toBe(false);
    expect(listQuery.parse({ limit: "25" }).limit).toBe(25);
    for (const q of [
      { limit: "0" },
      { limit: "101" },
      { cursor: "has space" },
    ]) {
      expect(accepts(listQuery, q)).toBe(false);
    }
    expect(accepts(opaqueCursorSchema, "cursor_next-page-2")).toBe(true);
  });

  test("retryable set and version-conflict envelope", () => {
    expect(retryableApiErrorCodes).toEqual([
      "rate_limited",
      "service_unavailable",
      "internal_error",
    ]);
    const conflict = {
      code: "version_conflict",
      message: "Stale",
      requestId: REQ,
      retryable: false,
      currentRevision: ref(1100),
    };
    expect(versionErr.parse(conflict)).toEqual(conflict);
    expect(apiErrorSchema.parse(conflict)).toEqual(conflict);
    expect(accepts(apiErrorSchema, { ...conflict, extra: 1 })).toBe(false);
    expect(accepts(versionErr, { ...conflict, retryable: true })).toBe(false);
  });

  test("OpenAPI 3.1: two operations, auth, required params, refs, closed schemas", () => {
    const doc = apiDoc as unknown as {
      openapi: string;
      paths: Record<
        string,
        Record<string, { parameters?: { name: string; required?: boolean }[] }>
      >;
      components: {
        securitySchemes: Record<string, unknown>;
        schemas: Record<string, Record<string, unknown>>;
      };
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).sort()).toEqual(
      [createRecordPath, listRecordRevisionsPath].sort(),
    );
    expect(Object.keys(doc.paths[createRecordPath] ?? {})).toEqual(["post"]);
    expect(Object.keys(doc.paths[listRecordRevisionsPath] ?? {})).toEqual([
      "get",
    ]);
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual([
      "bearerAuth",
      "sessionCookie",
    ]);
    const required = (p: string, m: string) =>
      (doc.paths[p]?.[m]?.parameters ?? [])
        .filter((x) => x.required)
        .map((x) => x.name)
        .sort();
    expect(required(createRecordPath, "post")).toEqual([
      "content-type",
      "id",
      "idempotency-key",
      "x-request-id",
    ]);
    expect(required(listRecordRevisionsPath, "get")).toEqual([
      "id",
      "x-request-id",
    ]);
    const names = [
      ...new Set(
        [...JSON.stringify(doc.paths).matchAll(/schemas\/(\w+)/g)].map(
          (m) => m[1],
        ),
      ),
    ];
    for (const n of names)
      expect(doc.components.schemas[n ?? ""], n).toBeDefined();
    const create = doc.components.schemas.CreateRecordRequest ?? {};
    expect(create.additionalProperties).toBe(false);
    expect(Object.keys((create.properties as object) ?? {}).sort()).toEqual([
      "content",
      "provenance",
      "reuseTerms",
      "visibility",
    ]);
    const content = doc.components.schemas.QuestionContent ?? {};
    expect((content.properties as { kind: { const: string } }).kind.const).toBe(
      "question",
    );
    expect(doc.components.schemas.VersionConflictError).toBeDefined();
  });
});
