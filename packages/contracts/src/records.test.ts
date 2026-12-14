import { describe, expect, test } from "vitest";
import { z } from "zod";
import fixture from "../../../fixtures/handoff/scenario.json";
import {
  findRecordCollectionIssues,
  idSchema,
  type RecordCollection,
  type RecordRevision,
  type RevisionRef,
  recordCollectionSchema,
  recordContentSchema,
  recordKindSchema,
  recordRevisionSchema,
  relationSchema,
  revisionLinkSchema,
  sourceSchema,
} from "./records";

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORIGIN = id(1);
const OTHER_ORIGIN = id(2);

const ref = (record: number, revision = record + 1000): RevisionRef => ({
  originId: ORIGIN,
  recordId: id(record),
  revisionId: id(revision),
});

function revision(overrides: Partial<RecordRevision> = {}): RecordRevision {
  return {
    schemaVersion: 1,
    ref: ref(100),
    projectId: id(10),
    operationId: id(20),
    parents: [],
    createdAt: "2026-12-13T20:00:00Z",
    contributors: [
      {
        type: "person",
        actor: { originId: ORIGIN, actorId: id(30) },
        displayName: "Contributor",
      },
    ],
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: { kind: "question", title: "Title", body: "Body" },
    ...overrides,
  };
}

function fixtureCollection() {
  const refs = new Map(
    fixture.records.map(({ key }, n) => [key, ref(n + 100)]),
  );
  const projects = fixture.projects.map(({ key }) => key);
  return {
    revisions: fixture.records.map(({ key, project, visibility, ...rest }) => ({
      ...revision(),
      ref: refs.get(key),
      projectId: id(10 + projects.indexOf(project)),
      visibility,
      content: rest,
    })),
    links: fixture.links.map(({ from, to, relation }) => ({
      from: refs.get(from),
      to: refs.get(to),
      relation,
    })),
  };
}

const codes = (
  revisions: RecordCollection["revisions"],
  links: RecordCollection["links"] = [],
) => findRecordCollectionIssues({ revisions, links }).map(({ code }) => code);
const accepts = (schema: z.ZodType, value: unknown) =>
  schema.safeParse(value).success;

describe("handoff fixture", () => {
  test("parses unchanged as a closed collection", () => {
    const collection = fixtureCollection();
    expect(recordCollectionSchema.parse(collection)).toEqual(collection);
  });

  test("covers every kind and relation", () => {
    const kinds = new Set<string>(fixture.records.map(({ kind }) => kind));
    const relations = new Set(fixture.links.map(({ relation }) => relation));
    expect(kinds).toEqual(new Set(recordKindSchema.options));
    expect(relations).toEqual(new Set(relationSchema.options));
  });

  test("rejects the collection when a private dependency is removed", () => {
    const { revisions, links } = fixtureCollection();
    const at = fixture.records.findIndex((r) => r.key === "input-roster-v1");
    const open = { revisions: revisions.toSpliced(at, 1), links };
    const result = recordCollectionSchema.safeParse(open);
    const ends = result.error?.issues.map(({ path }) => path.at(-1));
    expect(ends).toEqual(["to", "to"]);
  });
});

test("accepts lowercase, non-nil UUIDs only", () => {
  const nil = "00000000-0000-0000-0000-000000000000";
  expect(accepts(idSchema, id(255))).toBe(true);
  for (const value of [id(255).toUpperCase(), nil, "q-unique-time", 1]) {
    expect(accepts(idSchema, value)).toBe(false);
  }
});

describe("content", () => {
  test.each([
    ["attempt", { outcome: "failed" }],
    ["tool", { version: "1.0.0", limitations: ["Slow"] }],
    ["method", { failsWhen: ["Cost is cumulative"] }],
    ["review", { checkOutcome: "passed", addressesQuestion: "no" }],
  ])("accepts %s details", (kind, details) => {
    const content = { kind, title: "T", body: "B", details };
    expect(accepts(recordContentSchema, content)).toBe(true);
  });

  test.each([
    ["unknown kind", { kind: "note" }],
    ["blank title", { title: "  " }],
    ["blank body", { body: "" }],
    ["unknown field", { status: "accepted" }],
    ["details from another kind", { details: { outcome: "failed" } }],
  ])("rejects %s", (_name, change) => {
    const content = { kind: "question", title: "T", body: "B", ...change };
    expect(accepts(recordContentSchema, content)).toBe(false);
  });

  test("generates a strict JSON Schema for every kind", () => {
    const schema = z.toJSONSchema(recordContentSchema);
    const strict = { additionalProperties: false };
    expect(schema.oneOf).toMatchObject(
      recordKindSchema.options.map((kind) => ({
        ...strict,
        properties: { kind: { const: kind }, details: strict },
        required: ["kind", "title", "body"],
      })),
    );
  });
});

describe("revision", () => {
  const person = revision().contributors[0];
  const foreignParent = { ...ref(100, 1), originId: OTHER_ORIGIN };
  const badRevisions: [string, object][] = [
    ["unknown schema version", { schemaVersion: 2 }],
    ["missing origin", { ref: { ...ref(100), originId: undefined } }],
    ["URL in a reference", { ref: { ...ref(100), url: "https://a.org" } }],
    ["unknown visibility", { visibility: "unlisted" }],
    ["timestamp with offset", { createdAt: "2026-12-13T20:00:00+02:00" }],
    ["impossible date", { createdAt: "2026-02-30T20:00:00Z" }],
    ["no contributors", { contributors: [] }],
    ["repeated contributor", { contributors: [person, person] }],
    ["missing reuse terms", { reuseTerms: undefined }],
    ["blank license", { reuseTerms: { type: "license", spdxId: "" } }],
    ["self parent", { parents: [ref(100)] }],
    ["repeated parent", { parents: [ref(100, 1), ref(100, 1)] }],
    ["parent from another record", { parents: [ref(101)] }],
    ["parent from another origin", { parents: [foreignParent] }],
    ["mutable state", { updatedAt: "2026-12-13T20:00:00Z" }],
  ];

  const acceptsWith = (change: object) =>
    accepts(recordRevisionSchema, { ...revision(), ...change });

  test.each(badRevisions)("rejects %s", (_name, change) => {
    expect(acceptsWith(change)).toBe(false);
  });

  test("requires an agent's model and accountable operator", () => {
    const actor = { originId: ORIGIN, actorId: id(31) };
    const operator = { originId: ORIGIN, actorId: id(30) };
    const agent = { type: "agent", actor, displayName: "Agent", model: "m-1" };
    expect(acceptsWith({ contributors: [{ ...agent, operator }] })).toBe(true);
    expect(acceptsWith({ contributors: [agent] })).toBe(false);
  });

  test("accepts custom and withheld reuse terms", () => {
    for (const reuseTerms of [
      { type: "custom", terms: "Ask" },
      { type: "no_reuse_granted" },
    ])
      expect(acceptsWith({ reuseTerms })).toBe(true);
  });

  test("never keeps a bare or non-web source URL", () => {
    const retrieval = {
      url: "https://example.org/paper",
      retrievedAt: "2026-12-13T20:00:00Z",
      sha256: "a".repeat(64),
    };
    const source = (value: object) =>
      accepts(sourceSchema, { citation: "Paper, 2026", retrieval: value });
    expect(accepts(sourceSchema, { citation: "Printed book" })).toBe(true);
    expect(source(retrieval)).toBe(true);
    expect(source({ ...retrieval, sha256: null })).toBe(true);
    expect(source({ url: retrieval.url })).toBe(false);
    expect(source({ ...retrieval, sha256: undefined })).toBe(false);
    expect(source({ ...retrieval, url: "file:///etc/hosts" })).toBe(false);
  });
});

describe("links and collections", () => {
  const a = revision();
  const b = revision({ ref: ref(101) });
  const link = (
    from: RevisionRef,
    to: RevisionRef,
    relation: z.infer<typeof relationSchema> = "depends_on",
  ) => ({ from, to, relation });

  test("rejects malformed links", () => {
    const good = link(a.ref, b.ref);
    expect(accepts(revisionLinkSchema, good)).toBe(true);
    for (const bad of [
      { ...good, relation: "related_to" },
      { ...good, to: { originId: ORIGIN, recordId: id(101) } },
      { ...good, to: a.ref },
      { from: good.from, relation: good.relation },
    ]) {
      expect(accepts(revisionLinkSchema, bad)).toBe(false);
    }
  });

  test("accepts branches and merges in one record", () => {
    const version = (n: number, ...parents: number[]) =>
      revision({
        ref: ref(100, n),
        parents: parents.map((parent) => ref(100, parent)),
      });
    const branches = [version(3, 1), version(2, 1), version(1)];
    expect(codes([version(4, 2, 3), ...branches])).toEqual([]);
  });

  test("matches references by origin", () => {
    const foreign = revision({ ref: { ...a.ref, originId: OTHER_ORIGIN } });
    const toForeign = link(b.ref, foreign.ref);
    expect(codes([a, b], [toForeign])).toEqual(["dangling_ref"]);
    expect(codes([a, b, foreign], [toForeign])).toEqual([]);
  });

  test("reports duplicate, ambiguous, and dangling revisions", () => {
    const sameRevisionId = revision({ ref: ref(102, 1100) });
    const orphan = revision({ ref: ref(103), parents: [ref(103, 1)] });
    expect(codes([a, a])).toEqual(["duplicate_revision"]);
    expect(codes([a, sameRevisionId])).toEqual(["ambiguous_revision"]);
    expect(codes([orphan])).toEqual(["dangling_ref"]);
  });

  test("reports inconsistent record history", () => {
    const moved = revision({
      ref: ref(100, 2),
      parents: [a.ref],
      projectId: id(11),
    });
    expect(codes([a, moved])).toEqual(["project_changed"]);
    expect(codes([moved, a])).toEqual(["project_changed"]);
    const changedKind = revision({
      ref: ref(100, 1),
      parents: [a.ref],
      content: { kind: "gap", title: "T", body: "B" },
    });
    const loop = [
      revision({ ref: ref(100, 1), parents: [ref(100, 2)] }),
      revision({ ref: ref(100, 2), parents: [ref(100, 1)] }),
    ];
    expect(codes([a, revision({ ref: ref(100, 1) })])).toEqual([
      "multiple_roots",
    ]);
    expect(codes([a, changedKind])).toEqual(["kind_changed"]);
    expect(codes(loop)).toEqual(["parent_cycle"]);
  });

  test("rejects repeated links and cycles where order matters", () => {
    const repeated = link(a.ref, b.ref);
    const both = (relation: z.infer<typeof relationSchema>) =>
      codes(
        [a, b],
        [link(a.ref, b.ref, relation), link(b.ref, a.ref, relation)],
      );
    expect(both("depends_on")).toEqual(["depends_on_cycle"]);
    expect(both("replaces")).toEqual(["replaces_cycle"]);
    expect(both("contradicts")).toEqual([]);
    expect(codes([a, b], [repeated, repeated])).toEqual(["duplicate_link"]);
  });
});
