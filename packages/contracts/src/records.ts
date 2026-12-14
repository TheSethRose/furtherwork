import { z } from "zod";

/**
 * Identifies an installation, project, record, revision, actor, or operation.
 * Lowercase only, so one ID never has two spellings.
 */
export const idSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )
  .meta({ format: "uuid" });

const nonBlank = /\S/;
const text = z.string().regex(nonBlank).max(20_000);
const textList = z.array(text).min(1).max(100);
const label = z.string().regex(nonBlank).max(300);

export const recordKindSchema = z.enum([
  "question",
  "assumption",
  "gap",
  "proposal",
  "attempt",
  "evidence",
  "method",
  "tool",
  "result",
  "review",
]);

function contentSchema<
  Kind extends z.infer<typeof recordKindSchema>,
  Details extends z.ZodRawShape,
>(kind: Kind, details: Details) {
  return z.strictObject({
    kind: z.literal(kind),
    title: label,
    body: z.string().regex(nonBlank).max(200_000),
    details: z.strictObject(details).optional(),
  });
}

/**
 * What a contributor writes. Task, review, and conclusion states live outside
 * content because they change without creating a revision.
 */
export const recordContentSchema = z.discriminatedUnion("kind", [
  contentSchema("question", { answerCriteria: textList.optional() }),
  contentSchema("assumption", {
    scope: text.optional(),
    falsifiedBy: textList.optional(),
  }),
  contentSchema("gap", { resolvedWhen: textList.optional() }),
  contentSchema("proposal", {
    test: text.optional(),
    costEstimate: text.optional(),
  }),
  contentSchema("attempt", {
    outcome: z.enum(["succeeded", "failed", "inconclusive"]),
    procedure: text.optional(),
    observations: textList.optional(),
  }),
  contentSchema("evidence", {
    basis: z.enum(["observation", "worked_example", "dataset", "proof"]),
    procedure: text.optional(),
    limitations: textList.optional(),
  }),
  contentSchema("method", {
    inputs: textList.optional(),
    preserves: textList.optional(),
    assumptions: textList.optional(),
    failsWhen: textList.optional(),
  }),
  contentSchema("tool", {
    version: label,
    specification: text.optional(),
    inputs: textList.optional(),
    outputs: textList.optional(),
    limitations: textList.optional(),
    check: text.optional(),
  }),
  contentSchema("result", {
    scope: text.optional(),
    uncertainty: textList.optional(),
  }),
  contentSchema("review", {
    checkOutcome: z.enum(["passed", "failed", "not_run"]),
    addressesQuestion: z.enum(["yes", "no", "unclear"]),
    uncertainty: textList.optional(),
  }),
]);

/** originId is the installation that created the revision, wherever it is now hosted. */
export const revisionRefSchema = z.strictObject({
  originId: idSchema,
  recordId: idSchema,
  revisionId: idSchema,
});

export const actorRefSchema = z.strictObject({
  originId: idSchema,
  actorId: idSchema,
});

const contributorFields = { actor: actorRefSchema, displayName: label };

/** An agent's operator is the person accountable for it. */
export const contributorSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("person"), ...contributorFields }),
  z.strictObject({
    type: z.literal("agent"),
    ...contributorFields,
    model: label,
    operator: actorRefSchema,
  }),
]);

export const visibilitySchema = z.enum(["public", "private"]);

export const reuseTermsSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("license"),
    spdxId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/)
      .max(100),
  }),
  z.strictObject({ type: z.literal("custom"), terms: text }),
  z.strictObject({ type: z.literal("no_reuse_granted") }),
]);

export const timestampSchema = z.iso.datetime();

/**
 * The citation must stand on its own. A URL can change, so it is only kept with
 * its retrieval time and a digest, or an explicit null when no copy was hashed.
 */
export const sourceSchema = z.strictObject({
  citation: text,
  retrieval: z
    .strictObject({
      url: z.url({ protocol: /^https?$/ }).max(2_000),
      retrievedAt: timestampSchema,
      sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
    })
    .optional(),
});

export const provenanceSchema = z.strictObject({
  sources: z.array(sourceSchema).max(200),
  note: text.optional(),
});

/**
 * One immutable version of a record. Any change is a new revision that names
 * its parents. projectId belongs to ref.originId.
 */
export const recordRevisionSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    ref: revisionRefSchema,
    projectId: idSchema,
    /** The write that created this revision. */
    operationId: idSchema,
    parents: z.array(revisionRefSchema).max(50),
    createdAt: timestampSchema,
    contributors: z.array(contributorSchema).min(1).max(200),
    visibility: visibilitySchema,
    reuseTerms: reuseTermsSchema,
    provenance: provenanceSchema,
    content: recordContentSchema,
  })
  .superRefine(({ ref, parents, contributors }, ctx) => {
    const reject = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const seen = new Set([revisionKey(ref)]);
    for (const [index, parent] of parents.entries()) {
      if (recordKey(parent) !== recordKey(ref)) {
        reject(["parents", index], "Parent must share the record and origin");
      } else if (seen.has(revisionKey(parent))) {
        reject(["parents", index], "Parent is repeated or is this revision");
      }
      seen.add(revisionKey(parent));
    }
    const actors = new Set<string>();
    for (const [index, { actor }] of contributors.entries()) {
      const key = `${actor.originId}/${actor.actorId}`;
      if (actors.has(key)) {
        reject(["contributors", index], "Duplicate contributor");
      }
      actors.add(key);
    }
  });

export const relationSchema = z.enum([
  "depends_on",
  "inspired_by",
  "contradicts",
  "reproduces",
  "replaces",
]);

/**
 * Reads as "from <relation> to": `from` is the later or dependent work and `to`
 * is the work it uses, disputes, repeats, or supersedes. Both ends are pinned.
 */
export const revisionLinkSchema = z
  .strictObject({
    from: revisionRefSchema,
    to: revisionRefSchema,
    relation: relationSchema,
  })
  .refine(({ from, to }) => revisionKey(from) !== revisionKey(to), {
    path: ["to"],
    message: "Revision cannot link to itself",
  });

const collectionShape = z.strictObject({
  revisions: z.array(recordRevisionSchema),
  links: z.array(revisionLinkSchema),
});

export type Id = z.infer<typeof idSchema>;
export type RecordKind = z.infer<typeof recordKindSchema>;
export type RecordContent = z.infer<typeof recordContentSchema>;
export type RevisionRef = z.infer<typeof revisionRefSchema>;
export type ActorRef = z.infer<typeof actorRefSchema>;
export type Contributor = z.infer<typeof contributorSchema>;
export type Visibility = z.infer<typeof visibilitySchema>;
export type ReuseTerms = z.infer<typeof reuseTermsSchema>;
export type Source = z.infer<typeof sourceSchema>;
export type Provenance = z.infer<typeof provenanceSchema>;
export type RecordRevision = z.infer<typeof recordRevisionSchema>;
export type Relation = z.infer<typeof relationSchema>;
export type RevisionLink = z.infer<typeof revisionLinkSchema>;
export type RecordCollection = z.infer<typeof collectionShape>;

const issueMessages = {
  duplicate_revision: "Revision appears more than once",
  ambiguous_revision: "Revision ID belongs to two records from one origin",
  dangling_ref: "Referenced revision is not in this collection",
  multiple_roots: "Record has more than one revision without parents",
  kind_changed: "Revisions of one record must share a kind",
  project_changed: "Revisions of one record must share a project",
  duplicate_link: "Link appears more than once",
  parent_cycle: "Revision parents form a cycle",
  depends_on_cycle: "depends_on links form a cycle",
  replaces_cycle: "replaces links form a cycle",
};

export interface RecordCollectionIssue {
  code: keyof typeof issueMessages;
  path: (string | number)[];
  message: string;
}

function recordKey(ref: RevisionRef): string {
  return `${ref.originId}/${ref.recordId}`;
}

function revisionKey(ref: RevisionRef): string {
  return `${recordKey(ref)}/${ref.revisionId}`;
}

function hasCycle(edges: [from: string, to: string][]): boolean {
  const outgoing = Map.groupBy(edges, ([from]) => from);
  const incoming = new Map(edges.flat().map((key) => [key, 0]));
  for (const [, to] of edges) incoming.set(to, (incoming.get(to) ?? 0) + 1);
  const ready = [...incoming].filter(([, n]) => n === 0).map(([key]) => key);
  let visited = 0;
  for (let key = ready.pop(); key !== undefined; key = ready.pop()) {
    visited++;
    for (const [, target] of outgoing.get(key) ?? []) {
      const remaining = (incoming.get(target) ?? 0) - 1;
      incoming.set(target, remaining);
      if (remaining === 0) ready.push(target);
    }
  }
  return visited < incoming.size;
}

/**
 * Checks references across an already parsed, closed collection. References
 * match on the full origin, record, and revision triple. An equal ID from a
 * different origin never satisfies one, and nothing is fetched.
 */
export function findRecordCollectionIssues({
  revisions,
  links,
}: RecordCollection): RecordCollectionIssue[] {
  const issues: RecordCollectionIssue[] = [];
  const report = (
    code: RecordCollectionIssue["code"],
    ...path: RecordCollectionIssue["path"]
  ) => issues.push({ code, path, message: issueMessages[code] });
  const known = new Set<string>();
  const revisionIds = new Set<string>();
  const kinds = new Map<string, RecordKind>();
  const projects = new Map<string, Id>();
  const rooted = new Set<string>();

  for (const [
    index,
    { ref, parents, content, projectId },
  ] of revisions.entries()) {
    const at = ["revisions", index] as const;
    const record = recordKey(ref);
    const revisionId = `${ref.originId}/${ref.revisionId}`;
    if (known.has(revisionKey(ref))) {
      report("duplicate_revision", ...at, "ref");
      continue;
    }
    if (revisionIds.has(revisionId)) report("ambiguous_revision", ...at, "ref");
    known.add(revisionKey(ref));
    revisionIds.add(revisionId);

    const kind = kinds.get(record) ?? content.kind;
    if (kind !== content.kind) report("kind_changed", ...at, "content", "kind");
    kinds.set(record, kind);
    const project = projects.get(record) ?? projectId;
    if (project !== projectId) report("project_changed", ...at, "projectId");
    projects.set(record, project);

    if (parents.length > 0) continue;
    if (rooted.has(record)) report("multiple_roots", ...at, "parents");
    rooted.add(record);
  }

  const requireKnown = (ref: RevisionRef, ...path: (string | number)[]) => {
    if (!known.has(revisionKey(ref))) report("dangling_ref", ...path);
  };

  const parentEdges: [string, string][] = [];
  for (const [index, { ref, parents }] of revisions.entries()) {
    for (const [parentIndex, parent] of parents.entries()) {
      requireKnown(parent, "revisions", index, "parents", parentIndex);
      parentEdges.push([revisionKey(ref), revisionKey(parent)]);
    }
  }
  if (hasCycle(parentEdges)) report("parent_cycle", "revisions");

  const seenLinks = new Set<string>();
  const dependencyEdges: [string, string][] = [];
  const replacementEdges: [string, string][] = [];
  for (const [index, { from, to, relation }] of links.entries()) {
    requireKnown(from, "links", index, "from");
    requireKnown(to, "links", index, "to");
    const edge: [string, string] = [revisionKey(from), revisionKey(to)];
    const key = `${relation}:${edge.join(">")}`;
    if (seenLinks.has(key)) {
      report("duplicate_link", "links", index);
      continue;
    }
    seenLinks.add(key);
    if (relation === "depends_on") dependencyEdges.push(edge);
    if (relation === "replaces") replacementEdges.push(edge);
  }
  if (hasCycle(dependencyEdges)) report("depends_on_cycle", "links");
  if (hasCycle(replacementEdges)) report("replaces_cycle", "links");
  return issues;
}

/** A self-contained set: every parent and link end must be present exactly once. */
export const recordCollectionSchema = collectionShape.superRefine(
  (collection, ctx) => {
    for (const { code, ...issue } of findRecordCollectionIssues(collection)) {
      ctx.addIssue({ code: "custom", ...issue, params: { code } });
    }
  },
);
