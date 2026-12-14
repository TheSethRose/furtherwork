import { randomUUID } from "node:crypto";
import {
  type Id,
  idSchema,
  type RecordKind,
  type RevisionRef,
  recordKindSchema,
  type Visibility,
} from "@furtherwork/contracts";
import type { Tx } from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction } from "../access/authorize";
import { AccessError } from "../access/errors";
import {
  buildSearchDocumentText,
  type MatchExplanation,
  rankPurposeSearch,
  type SearchableDocument,
  tokenize,
} from "./scoring";

/** Anything that can run a query: a pool or one open transaction. */
type Query = postgres.Sql | Tx;

const isTransaction = (q: Query): q is Tx =>
  typeof (q as { savepoint?: unknown }).savepoint === "function";

/**
 * One read-committed transaction, so the permissions it checks still hold when
 * the rows arrive. A caller that already owns a transaction keeps it.
 */
async function transact<Result>(
  q: Query,
  work: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  if (isTransaction(q)) return work(q);
  try {
    return (await q.begin("isolation level read committed", work)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new AccessError(busy ? "busy" : "storage_failure");
  }
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Ranking happens in one pass, so the candidate set is bounded and stable. */
const CANDIDATE_CEILING = 2000;
/** Unique folded terms kept from a query, joined with `|`. */
const MAX_QUERY_TERMS = 32;

const boundedLimit = (requested: number | undefined): number => {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(requested)));
};

// ---------------------------------------------------------------------------
// Indexing (11.01/11.02)
// ---------------------------------------------------------------------------

/** Validated input, so optional keys may also be passed as `undefined`. */
const indexRevisionInputSchema = z.strictObject({
  originId: idSchema,
  revisionId: idSchema,
});

export type IndexRevisionInput = z.input<typeof indexRevisionInputSchema>;

export interface IndexRevisionResult {
  originId: Id;
  revisionId: Id;
  recordId: Id;
  projectId: Id;
  kind: RecordKind;
  isCurrent: boolean;
  withdrawn: boolean;
  changeSeq: number;
}

const syncSearchIndexInputSchema = z.strictObject({
  projectId: idSchema.optional(),
  limit: z.number().int().min(1).max(5000).optional(),
});

export type SyncSearchIndexInput = z.input<typeof syncSearchIndexInputSchema>;

export interface SyncSearchIndexResult {
  /** Change rows read in this batch. */
  processed: number;
  /** Revisions that reached `search_documents`. */
  indexed: number;
  /** Highest change sequence this batch covered. */
  maxSeq: number;
}

export interface SearchIndexLag {
  maxCommittedSeq: number;
  maxIndexedSeq: number;
  /** Committed revisions that are still missing from the index. */
  lagCount: number;
  unindexedCurrentRevisions: number;
}

interface StoredRevisionRow {
  originId: Id;
  recordId: Id;
  revisionId: Id;
  projectId: Id;
  kind: RecordKind;
  visibility: Visibility;
  currentRevisionId: Id;
  document: unknown;
  methodPurpose: string | null;
  inputShape: string | null;
  preservedProperties: string[] | null;
  assumptions: string[] | null;
  failureConditions: string[] | null;
  fieldNames: string[] | null;
  methodWithdrawnAt: Date | string | null;
  toolExpectedOutputs: string | null;
  knownLimitations: string[] | null;
  requestedPermissions: string[] | null;
  workedExample: string | null;
  toolWithdrawnAt: Date | string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asTextList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function nonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    kept.push(trimmed);
  }
  return kept;
}

function excerptOf(body: string, limit = 400): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

function flatten(values: readonly string[]): string[] {
  return values
    .map((value) => value.replace(/\s+/g, " ").trim())
    .filter((value) => value !== "");
}

export interface SearchDocumentSections {
  /** Title and purpose. */
  A: string;
  /** Constraints and failure modes. */
  B: string;
  /** Original terms and project vocabulary. */
  C: string;
  /** Body, citations, and the folded structural terms. */
  D: string;
}

/**
 * Splits `buildSearchDocumentText` into its four labelled sections so the
 * database can weight each one. The folded terms from `tokenize` join the D
 * section, so a method written in another field's dialect still shares lexemes
 * with a query about the same structure.
 */
export function searchDocumentSections(
  document: SearchableDocument,
): SearchDocumentSections {
  const normalized: SearchableDocument = {
    title: flatten([document.title]).join(" "),
    body: flatten([document.body]).join(" "),
    purpose: flatten([document.purpose]).join(" "),
    constraints: flatten(document.constraints ?? []),
    failureModes: flatten(document.failureModes ?? []),
    originalTerms: flatten(document.originalTerms ?? []),
    projectVocabulary: flatten(document.projectVocabulary ?? []),
    citations: flatten(document.citations ?? []),
  };
  const sections: SearchDocumentSections = { A: "", B: "", C: "", D: "" };
  for (const line of buildSearchDocumentText(normalized).split("\n")) {
    const label = line.slice(0, 1);
    if (line.slice(1, 2) !== ":" || !(label in sections)) continue;
    sections[label as keyof SearchDocumentSections] = line.slice(2).trim();
  }
  const folded = new Set(
    tokenize(
      [
        normalized.title,
        normalized.body,
        normalized.purpose,
        ...(normalized.constraints ?? []),
        ...(normalized.failureModes ?? []),
        ...(normalized.originalTerms ?? []),
        ...(normalized.projectVocabulary ?? []),
      ].join(" "),
    ),
  );
  sections.D = `${sections.D} ${[...folded].sort().join(" ")}`.trim();
  return sections;
}

function searchableFromRow(row: StoredRevisionRow): SearchableDocument {
  const content = asRecord(asRecord(row.document).content);
  const details = asRecord(content.details);
  const title = asText(content.title);
  const body = asText(content.body);
  const purpose =
    row.methodPurpose ??
    row.toolExpectedOutputs ??
    (asText(details.specification) || title);
  return {
    title,
    body,
    purpose,
    constraints: nonEmpty([
      ...asTextList(row.preservedProperties),
      ...asTextList(row.assumptions),
      ...asTextList(details.preserves),
      ...asTextList(details.assumptions),
      ...asTextList(row.knownLimitations),
      ...asTextList(details.limitations),
    ]),
    failureModes: nonEmpty([
      ...asTextList(row.failureConditions),
      ...asTextList(details.failsWhen),
      ...asTextList(row.knownLimitations),
    ]),
    originalTerms: nonEmpty([
      ...asTextList(details.inputs),
      ...(row.inputShape === null ? [] : [row.inputShape]),
      ...asTextList(details.outputs),
    ]),
    projectVocabulary: nonEmpty([
      ...asTextList(row.fieldNames),
      ...(row.toolExpectedOutputs === null ? [] : [row.toolExpectedOutputs]),
      ...asTextList(row.requestedPermissions),
      ...(row.workedExample === null ? [] : [row.workedExample]),
    ]),
  };
}

const withdrawnOf = (row: StoredRevisionRow): boolean =>
  row.methodWithdrawnAt !== null || row.toolWithdrawnAt !== null;

async function loadRevision(
  tx: Tx,
  { originId, revisionId }: IndexRevisionInput,
): Promise<StoredRevisionRow | null> {
  const [row] = await tx<StoredRevisionRow[]>`
    select r.origin_id as "originId", r.record_id as "recordId", r.id as "revisionId",
      r.project_id as "projectId", r.kind, r.visibility, r.document,
      c.current_revision_id as "currentRevisionId",
      m.purpose as "methodPurpose", m.input_shape as "inputShape",
      m.preserved_properties as "preservedProperties",
      m.assumptions, m.failure_conditions as "failureConditions",
      m.field_names as "fieldNames", m.withdrawn_at as "methodWithdrawnAt",
      t.expected_outputs as "toolExpectedOutputs",
      t.known_limitations as "knownLimitations",
      t.requested_permissions as "requestedPermissions",
      t.worked_example as "workedExample", t.withdrawn_at as "toolWithdrawnAt"
    from record_revisions r
    join records c on c.origin_id = r.origin_id and c.id = r.record_id
    left join method_cards m
      on m.origin_id = r.origin_id and m.revision_id = r.id
    left join tool_manifests t
      on t.origin_id = r.origin_id and t.revision_id = r.id
    where r.origin_id = ${originId} and r.id = ${revisionId}`;
  return row ?? null;
}

async function citationsOf(tx: Tx, row: StoredRevisionRow): Promise<string[]> {
  const rows = await tx<{ citation: string | null }[]>`
    select citation from revision_citations
    where origin_id = ${row.originId} and revision_id = ${row.revisionId}
    order by position`;
  return nonEmpty(rows.map(({ citation }) => asText(citation)));
}

async function writeSearchDocument(
  tx: Tx,
  row: StoredRevisionRow,
  changeSeq: number,
): Promise<IndexRevisionResult> {
  const document = searchableFromRow(row);
  const citations = await citationsOf(tx, row);
  const searchable: SearchableDocument = { ...document, citations };
  const sections = searchDocumentSections(searchable);
  const withdrawn = withdrawnOf(row);
  const isCurrent = row.currentRevisionId === row.revisionId;
  await tx`
    insert into search_documents (
      origin_id, revision_id, record_id, project_id, kind, visibility,
      is_current, withdrawn, title, purpose, constraints, failure_modes,
      original_terms, project_vocabulary, citations, body_excerpt,
      search_vector, indexed_change_seq, indexed_at
    ) values (
      ${row.originId}, ${row.revisionId}, ${row.recordId}, ${row.projectId},
      ${row.kind}, ${row.visibility}, ${isCurrent}, ${withdrawn},
      ${searchable.title}, ${searchable.purpose},
      ${searchable.constraints ?? []}, ${searchable.failureModes ?? []},
      ${searchable.originalTerms ?? []}, ${searchable.projectVocabulary ?? []},
      ${citations}, ${excerptOf(searchable.body)},
      setweight(to_tsvector('simple', ${sections.A}), 'A')
        || setweight(to_tsvector('simple', ${sections.B}), 'B')
        || setweight(to_tsvector('simple', ${sections.C}), 'C')
        || setweight(to_tsvector('simple', ${sections.D}), 'D'),
      ${changeSeq}, now()
    )
    on conflict (origin_id, revision_id) do update set
      record_id = excluded.record_id, project_id = excluded.project_id,
      kind = excluded.kind, visibility = excluded.visibility,
      is_current = excluded.is_current, withdrawn = excluded.withdrawn,
      title = excluded.title, purpose = excluded.purpose,
      constraints = excluded.constraints, failure_modes = excluded.failure_modes,
      original_terms = excluded.original_terms,
      project_vocabulary = excluded.project_vocabulary,
      citations = excluded.citations, body_excerpt = excluded.body_excerpt,
      search_vector = excluded.search_vector,
      indexed_change_seq = excluded.indexed_change_seq,
      indexed_at = excluded.indexed_at`;
  // Whether a revision is current is a property of the record, so every row for
  // that record is refreshed together, never only the one just written.
  await tx`
    update search_documents d
    set is_current = (d.revision_id = c.current_revision_id)
    from records c
    where c.origin_id = d.origin_id and c.id = d.record_id
      and d.origin_id = ${row.originId} and d.record_id = ${row.recordId}`;
  return {
    originId: row.originId,
    revisionId: row.revisionId,
    recordId: row.recordId,
    projectId: row.projectId,
    kind: row.kind,
    isCurrent,
    withdrawn,
    changeSeq,
  };
}

async function projectChangeSeq(tx: Tx, projectId: Id): Promise<number> {
  const [row] = await tx<{ seq: string }[]>`
    select coalesce(last_change_seq, 0)::text as seq from projects
    where id = ${projectId}`;
  return Number(row?.seq ?? 0);
}

/**
 * 11.01: index one stored revision, with its method card or tool manifest and
 * its citations. Indexing the same revision twice leaves one identical row.
 */
export async function indexRevisionForSearch(
  q: Query,
  input: IndexRevisionInput,
): Promise<IndexRevisionResult> {
  const { originId, revisionId } = indexRevisionInputSchema.parse(input);
  return transact(q, async (tx) => {
    const row = await loadRevision(tx, { originId, revisionId });
    if (row === null) throw new AccessError("not_found");
    const changeSeq = await projectChangeSeq(tx, row.projectId);
    return writeSearchDocument(tx, row, changeSeq);
  });
}

/**
 * 11.02: catch the index up from committed project changes newer than what it
 * already covers. Rows without a revision carry no searchable work.
 */
export async function syncSearchIndexFromChanges(
  sql: Query,
  input: SyncSearchIndexInput = {},
): Promise<SyncSearchIndexResult> {
  const parsed = syncSearchIndexInputSchema.parse(input);
  const limit = parsed.limit ?? 500;
  return transact(sql, async (tx) => {
    const changes = await tx<{ originId: Id; revisionId: Id; seq: string }[]>`
      select c.revision_origin_id as "originId", c.revision_id as "revisionId",
        c.seq::text as seq
      from project_changes c
      where c.revision_origin_id is not null and c.revision_id is not null
        ${parsed.projectId === undefined ? tx`` : tx`and c.project_id = ${parsed.projectId}`}
        and not exists (
          select 1 from search_documents d
          where d.origin_id = c.revision_origin_id
            and d.revision_id = c.revision_id
            and d.indexed_change_seq >= c.seq)
      order by c.project_id, c.seq
      limit ${limit}`;
    let indexed = 0;
    let maxSeq = 0;
    for (const change of changes) {
      const row = await loadRevision(tx, change);
      if (row === null) continue;
      const seq = Number(change.seq);
      await writeSearchDocument(tx, row, seq);
      indexed += 1;
      maxSeq = Math.max(maxSeq, seq);
    }
    return { processed: changes.length, indexed, maxSeq };
  });
}

/**
 * 11.02: rebuild every search document from committed revisions. Deleting first
 * makes the result identical however often it runs.
 */
export async function rebuildSearchIndex(
  sql: Query,
  projectId?: Id,
): Promise<{ indexed: number }> {
  const scope = projectId === undefined ? undefined : idSchema.parse(projectId);
  return transact(sql, async (tx) => {
    await tx`delete from search_documents
      ${scope === undefined ? tx`` : tx`where project_id = ${scope}`}`;
    const revisions = await tx<
      { originId: Id; revisionId: Id; projectId: Id }[]
    >`
      select origin_id as "originId", id as "revisionId", project_id as "projectId"
      from record_revisions
      ${scope === undefined ? tx`` : tx`where project_id = ${scope}`}
      order by project_id, origin_id, id`;
    const seqs = new Map<Id, number>();
    let indexed = 0;
    for (const revision of revisions) {
      let seq = seqs.get(revision.projectId);
      if (seq === undefined) {
        seq = await projectChangeSeq(tx, revision.projectId);
        seqs.set(revision.projectId, seq);
      }
      const row = await loadRevision(tx, revision);
      if (row === null) continue;
      await writeSearchDocument(tx, row, seq);
      indexed += 1;
    }
    return { indexed };
  });
}

/** 11.02: what the index has not caught up with yet. */
export async function measureSearchIndexLag(
  sql: Query,
): Promise<SearchIndexLag> {
  return transact(sql, async (tx) => {
    const [committed] = await tx<{ seq: string }[]>`
      select coalesce(max(seq), 0)::text as seq from project_changes`;
    const [indexed] = await tx<{ seq: string }[]>`
      select coalesce(max(indexed_change_seq), 0)::text as seq
      from search_documents`;
    const [lag] = await tx<{ count: string }[]>`
      select count(*)::text as count
      from project_changes c
      where c.revision_origin_id is not null and c.revision_id is not null
        and not exists (
          select 1 from search_documents d
          where d.origin_id = c.revision_origin_id
            and d.revision_id = c.revision_id
            and d.indexed_change_seq >= c.seq)`;
    const [unindexed] = await tx<{ count: string }[]>`
      select count(*)::text as count
      from records c
      where not exists (
        select 1 from search_documents d
        where d.origin_id = c.origin_id
          and d.revision_id = c.current_revision_id
          and d.is_current)`;
    return {
      maxCommittedSeq: Number(committed?.seq ?? 0),
      maxIndexedSeq: Number(indexed?.seq ?? 0),
      lagCount: Number(lag?.count ?? 0),
      unindexedCurrentRevisions: Number(unindexed?.count ?? 0),
    };
  });
}

// ---------------------------------------------------------------------------
// Live permissions (11.03/11.04/11.08)
// ---------------------------------------------------------------------------

interface ReadablePair {
  projectId: Id;
  visibility: Visibility;
}

/**
 * Asks the live policy what the viewer may read in each project, in this
 * transaction. A removed membership, a suspended account, or an expired agent
 * grant is visible here even when `search_documents` still holds the rows.
 */
async function readablePairs(
  tx: Tx,
  viewerActorId: Id | null,
  projectIds: readonly Id[],
): Promise<ReadablePair[]> {
  const pairs: ReadablePair[] = [];
  for (const projectId of new Set(projectIds)) {
    for (const visibility of ["public", "private"] as const) {
      const { allowed } = await authorizeDbAction(tx, {
        actorId: viewerActorId,
        action: "record.read",
        projectId,
        recordVisibility: visibility,
      });
      if (allowed) pairs.push({ projectId, visibility });
    }
  }
  return pairs;
}

async function indexedProjectIds(tx: Tx): Promise<Id[]> {
  const rows = await tx<{ projectId: Id }[]>`
    select distinct project_id as "projectId" from search_documents
    order by project_id`;
  return rows.map(({ projectId }) => projectId);
}

/** The live permission scope, as one SQL predicate over `d` and `r`. */
function readableScopeWhere(sql: Query, pairs: readonly ReadablePair[]) {
  if (pairs.length === 0) return sql`false`;
  return sql` or `.join(
    pairs.map(
      ({ projectId, visibility }) =>
        sql`(d.project_id = ${projectId} and r.visibility = ${visibility})`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Scoped search (11.03/11.04)
// ---------------------------------------------------------------------------

export interface SearchResultItem {
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
  snippet: string;
  visibility: Visibility;
  isCurrent: boolean;
  /** 11.04: withdrawn work is returned with its status, never hidden. */
  withdrawn: boolean;
  score: number;
  explanation: MatchExplanation;
}

export interface RelatedRecord {
  relation:
    | "depends_on"
    | "inspired_by"
    | "contradicts"
    | "reproduces"
    | "replaces";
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

interface CandidateRow {
  originId: Id;
  recordId: Id;
  revisionId: Id;
  projectId: Id;
  kind: RecordKind;
  visibility: Visibility;
  isCurrent: boolean;
  withdrawn: boolean;
  title: string;
  purpose: string;
  bodyExcerpt: string;
  constraints: string[];
  failureModes: string[];
  originalTerms: string[];
  projectVocabulary: string[];
  textScore: number;
}

const candidateColumns = (sql: Query) => sql`
  d.origin_id as "originId", d.record_id as "recordId",
  d.revision_id as "revisionId", d.project_id as "projectId",
  d.kind, r.visibility, (c.current_revision_id = d.revision_id) as "isCurrent",
  d.withdrawn, d.title, d.purpose, d.body_excerpt as "bodyExcerpt",
  d.constraints, d.failure_modes as "failureModes",
  d.original_terms as "originalTerms",
  d.project_vocabulary as "projectVocabulary",
  ts_rank_cd(d.search_vector, q.query, 32) as "textScore"`;

/** Only folded terms, joined with `|`, so a match never requires every word. */
function tsQueryText(query: string): string {
  const terms = [...new Set(tokenize(query))].slice(0, MAX_QUERY_TERMS);
  return terms.map((term) => `${term}:*`).join(" | ");
}

const cursorSchema = z.strictObject({
  v: z.literal(1),
  score: z.number(),
  originId: idSchema,
  revisionId: idSchema,
});

type Cursor = z.infer<typeof cursorSchema>;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    return cursorSchema.parse(parsed);
  } catch {
    throw new AccessError("invalid_input");
  }
}

/** Higher score first, then a fixed key order so pages never shuffle. */
function compareRanked(
  left: { score: number; ref: RevisionRef },
  right: { score: number; ref: RevisionRef },
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.ref.originId !== right.ref.originId) {
    return left.ref.originId < right.ref.originId ? -1 : 1;
  }
  if (left.ref.revisionId === right.ref.revisionId) return 0;
  return left.ref.revisionId < right.ref.revisionId ? -1 : 1;
}

const rankKeyOf = (entry: RankedCandidate) => ({
  score: entry.score,
  ref: refOf(entry.row),
});

const afterCursor = (entry: RankedCandidate, cursor: Cursor): boolean =>
  compareRanked(rankKeyOf(entry), {
    score: cursor.score,
    ref: {
      originId: cursor.originId,
      recordId: cursor.originId,
      revisionId: cursor.revisionId,
    },
  }) > 0;

const searchResearchInputSchema = z.strictObject({
  /** Null is an anonymous visitor: public projects and records only. */
  viewerActorId: idSchema.nullable(),
  query: z.string().trim().min(1).max(2000),
  projectId: idSchema.optional(),
  kind: recordKindSchema.optional(),
  /** Default true: withdrawn work is included and flagged. */
  includeWithdrawn: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).max(2000).nullable().optional(),
});

export type SearchResearchInput = z.input<typeof searchResearchInputSchema>;

/**
 * 11.03/11.04: purpose-first search over indexed revisions. Every row is joined
 * to the live project, revision, and policy before it can contribute a match,
 * a snippet, or a count. PostgreSQL `ts_rank_cd` retrieves and orders
 * candidates; `rankPurposeSearch` supplies the structural boost and the
 * explanation the reader sees.
 */
export async function searchResearch(
  sql: Query,
  input: SearchResearchInput,
): Promise<SearchResults> {
  const parsed = searchResearchInputSchema.parse(input);
  const limit = boundedLimit(parsed.limit);
  const includeWithdrawn = parsed.includeWithdrawn ?? true;
  const cursor =
    parsed.cursor === undefined || parsed.cursor === null
      ? null
      : decodeCursor(parsed.cursor);
  const queryText = tsQueryText(parsed.query);
  if (queryText === "") {
    return { items: [], totalCount: 0, nextCursor: null, relatedRecords: [] };
  }
  return transact(sql, async (tx) => {
    const pairs = await readablePairs(
      tx,
      parsed.viewerActorId,
      await indexedProjectIds(tx),
    );
    if (pairs.length === 0) {
      return { items: [], totalCount: 0, nextCursor: null, relatedRecords: [] };
    }
    const scope = readableScopeWhere(tx, pairs);
    const filters = tx`
      and c.current_revision_id = d.revision_id
      and d.search_vector @@ q.query
      ${parsed.projectId === undefined ? tx`` : tx`and d.project_id = ${parsed.projectId}`}
      ${parsed.kind === undefined ? tx`` : tx`and d.kind = ${parsed.kind}`}
      ${includeWithdrawn ? tx`` : tx`and d.withdrawn = false`}`;
    const [counted] = await tx<{ count: string }[]>`
      select count(*)::text as count
      from search_documents d
      join record_revisions r on r.origin_id = d.origin_id and r.id = d.revision_id
      join records c on c.origin_id = d.origin_id and c.id = d.record_id
      join projects p on p.id = d.project_id
      cross join (select to_tsquery('simple', ${queryText}) as query) q
      where (${scope}) ${filters}`;
    const rows = await tx<CandidateRow[]>`
      select ${candidateColumns(tx)}
      from search_documents d
      join record_revisions r on r.origin_id = d.origin_id and r.id = d.revision_id
      join records c on c.origin_id = d.origin_id and c.id = d.record_id
      join projects p on p.id = d.project_id
      cross join (select to_tsquery('simple', ${queryText}) as query) q
      where (${scope}) ${filters}
      order by "textScore" desc, d.title, d.origin_id, d.revision_id
      limit ${CANDIDATE_CEILING}`;
    const ranked = rankCandidates(rows, parsed.query);
    const visible = ranked.filter((entry) =>
      cursor === null ? true : afterCursor(entry, cursor),
    );
    const page = visible.slice(0, limit);
    // Defence in depth: the policy answers again for each row that leaves here.
    const items: SearchResultItem[] = [];
    for (const entry of page) {
      const { allowed } = await authorizeDbAction(tx, {
        actorId: parsed.viewerActorId,
        action: "record.read",
        projectId: entry.row.projectId,
        recordVisibility: entry.row.visibility,
      });
      if (!allowed) continue;
      items.push(toResultItem(entry));
    }
    const last = page[page.length - 1];
    const nextCursor =
      last !== undefined && visible.length > limit
        ? encodeCursor({
            v: 1,
            score: last.score,
            originId: last.row.originId,
            revisionId: last.row.revisionId,
          })
        : null;
    const relatedRecords = await relatedTo(
      tx,
      parsed.viewerActorId,
      page.map(({ row }) => row),
    );
    return {
      items,
      totalCount: Math.max(
        0,
        Number(counted?.count ?? 0) - (page.length - items.length),
      ),
      nextCursor,
      relatedRecords,
    };
  });
}

interface RankedCandidate {
  row: CandidateRow;
  score: number;
  explanation: MatchExplanation;
}

function rankCandidates(
  rows: readonly CandidateRow[],
  query: string,
): RankedCandidate[] {
  if (rows.length === 0) return [];
  const searchable = rows.map((row) => ({
    title: row.title,
    body: row.bodyExcerpt,
    purpose: row.purpose,
    constraints: row.constraints,
    failureModes: row.failureModes,
    originalTerms: row.originalTerms,
    projectVocabulary: row.projectVocabulary,
  }));
  const byDocument = new Map<SearchableDocument, CandidateRow>();
  rows.forEach((row, index) => {
    const document = searchable[index];
    if (document !== undefined) byDocument.set(document, row);
  });
  const structural = rankPurposeSearch(query, searchable);
  const maxText = rows.reduce((max, row) => Math.max(max, row.textScore), 0);
  const maxStructural = structural.reduce(
    (max, match) => Math.max(max, Math.max(0, match.score)),
    0,
  );
  const ranked: RankedCandidate[] = [];
  for (const match of structural) {
    const row = byDocument.get(match.document);
    if (row === undefined) continue;
    const text = maxText === 0 ? 0 : row.textScore / maxText;
    const shaped =
      maxStructural === 0 ? 0 : Math.max(0, match.score) / maxStructural;
    ranked.push({
      row,
      score: 0.4 * text + 0.6 * shaped,
      explanation: match.explanation,
    });
  }
  return ranked.sort((left, right) =>
    compareRanked(rankKeyOf(left), rankKeyOf(right)),
  );
}

const refOf = (row: CandidateRow): RevisionRef => ({
  originId: row.originId,
  recordId: row.recordId,
  revisionId: row.revisionId,
});

function toResultItem(entry: RankedCandidate): SearchResultItem {
  return {
    ref: refOf(entry.row),
    projectId: entry.row.projectId,
    kind: entry.row.kind,
    title: entry.row.title,
    snippet: entry.row.bodyExcerpt,
    visibility: entry.row.visibility,
    isCurrent: entry.row.isCurrent,
    withdrawn: entry.row.withdrawn,
    score: entry.score,
    explanation: entry.explanation,
  };
}

/** Records the matched work points at, filtered by the same live policy. */
async function relatedTo(
  tx: Tx,
  viewerActorId: Id | null,
  rows: readonly CandidateRow[],
): Promise<RelatedRecord[]> {
  if (rows.length === 0) return [];
  const tuples = rows.map(
    (row) => tx`(${row.originId}::uuid, ${row.revisionId}::uuid)`,
  );
  const tupleList = tx`,`.join(tuples);
  type Row = {
    relation: RelatedRecord["relation"];
    originId: Id;
    recordId: Id;
    revisionId: Id;
    projectId: Id;
    kind: RecordKind;
    title: string;
    visibility: Visibility;
  };
  const linked = await tx<Row[]>`
    select l.relation, l.to_origin_id as "originId", l.to_record_id as "recordId",
      l.to_revision_id as "revisionId", r.project_id as "projectId", r.kind,
      r.document #>> '{content,title}' as title, r.visibility
    from revision_links l
    join record_revisions r on r.origin_id = l.to_origin_id and r.id = l.to_revision_id
    where (l.from_origin_id, l.from_revision_id) in (${tupleList})
    order by l.relation, r.project_id, l.to_revision_id
    limit 40`;
  const pairs = await readablePairs(
    tx,
    viewerActorId,
    linked.map(({ projectId }) => projectId),
  );
  const readable = new Set(
    pairs.map(({ projectId, visibility }) => `${projectId}:${visibility}`),
  );
  const seen = new Set<string>();
  const related: RelatedRecord[] = [];
  for (const row of linked) {
    if (!readable.has(`${row.projectId}:${row.visibility}`)) continue;
    const key = `${row.originId}:${row.revisionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    related.push({
      relation: row.relation,
      ref: {
        originId: row.originId,
        recordId: row.recordId,
        revisionId: row.revisionId,
      },
      projectId: row.projectId,
      kind: row.kind,
      title: row.title,
    });
    if (related.length >= 10) break;
  }
  return related;
}

// ---------------------------------------------------------------------------
// Prior work and feedback (11.05)
// ---------------------------------------------------------------------------

export interface PriorWorkSuggestion {
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
  purpose: string;
  snippet: string;
  withdrawn: boolean;
  score: number;
  explanation: MatchExplanation;
}

export interface QuerySuggestion {
  text: string;
  reason: "purpose" | "vocabulary" | "constraint";
}

export interface PriorWorkSuggestions {
  suggestions: PriorWorkSuggestion[];
  querySuggestions: QuerySuggestion[];
}

const suggestPriorWorkInputSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  draftTitle: z.string().max(300),
  draftPurpose: z.string().max(20_000),
  draftConstraints: z.array(z.string().max(20_000)).max(100).optional(),
  projectId: idSchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

export type SuggestPriorWorkInput = z.input<typeof suggestPriorWorkInputSchema>;

const SUGGESTED_KINDS: readonly RecordKind[] = ["method", "tool", "attempt"];

/**
 * 11.05: reusable prior work while a gap or method is being drafted. Same live
 * policy scope as search, so a removed membership removes the suggestion too.
 */
export async function suggestPriorWork(
  sql: Query,
  input: SuggestPriorWorkInput,
): Promise<PriorWorkSuggestions> {
  const parsed = suggestPriorWorkInputSchema.parse(input);
  const limit = boundedLimit(parsed.limit);
  const constraints = [...(parsed.draftConstraints ?? [])];
  const queryText = tsQueryText(
    [parsed.draftTitle, parsed.draftPurpose, ...constraints].join(" "),
  );
  if (queryText === "") {
    return { suggestions: [], querySuggestions: [] };
  }
  return transact(sql, async (tx) => {
    const pairs = await readablePairs(
      tx,
      parsed.viewerActorId,
      await indexedProjectIds(tx),
    );
    if (pairs.length === 0) {
      return { suggestions: [], querySuggestions: [] };
    }
    const rows = await tx<CandidateRow[]>`
      select ${candidateColumns(tx)}
      from search_documents d
      join record_revisions r on r.origin_id = d.origin_id and r.id = d.revision_id
      join records c on c.origin_id = d.origin_id and c.id = d.record_id
      join projects p on p.id = d.project_id
      cross join (select to_tsquery('simple', ${queryText}) as query) q
      where (${readableScopeWhere(tx, pairs)})
        and c.current_revision_id = d.revision_id
        and d.withdrawn = false
        and d.kind = any(${[...SUGGESTED_KINDS]}::text[])
        and d.search_vector @@ q.query
        ${parsed.projectId === undefined ? tx`` : tx`and d.project_id = ${parsed.projectId}`}
      order by "textScore" desc, d.title, d.origin_id, d.revision_id
      limit ${CANDIDATE_CEILING}`;
    const ranked = rankCandidates(
      rows,
      [parsed.draftTitle, parsed.draftPurpose, ...constraints].join(" ").trim(),
    ).slice(0, limit);
    const suggestions: PriorWorkSuggestion[] = [];
    for (const entry of ranked) {
      const { allowed } = await authorizeDbAction(tx, {
        actorId: parsed.viewerActorId,
        action: "record.read",
        projectId: entry.row.projectId,
        recordVisibility: entry.row.visibility,
      });
      if (!allowed) continue;
      suggestions.push({
        ref: refOf(entry.row),
        projectId: entry.row.projectId,
        kind: entry.row.kind,
        title: entry.row.title,
        purpose: entry.row.purpose,
        snippet: entry.row.bodyExcerpt,
        withdrawn: entry.row.withdrawn,
        score: entry.score,
        explanation: entry.explanation,
      });
    }
    return {
      suggestions,
      querySuggestions: suggestQueries(parsed, suggestions),
    };
  });
}

function suggestQueries(
  input: {
    draftTitle: string;
    draftPurpose: string;
    draftConstraints?: readonly string[] | undefined;
  },
  suggestions: readonly PriorWorkSuggestion[],
): QuerySuggestion[] {
  // Suggestions describe prior work the viewer can read now; with none, there
  // is nothing to suggest and nothing to derive terms from.
  if (suggestions.length === 0) return [];
  const draftTerms = new Set(
    tokenize(
      [
        input.draftTitle,
        input.draftPurpose,
        ...(input.draftConstraints ?? []),
      ].join(" "),
    ),
  );
  const out: QuerySuggestion[] = [];
  const seen = new Set<string>();
  const push = (text: string, reason: QuerySuggestion["reason"]) => {
    const trimmed = text.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === "" || seen.has(key) || out.length >= 8) return;
    seen.add(key);
    out.push({ text: trimmed, reason });
  };
  for (const suggestion of suggestions.slice(0, 3)) {
    for (const term of tokenize(suggestion.purpose)) {
      if (!draftTerms.has(term)) push(term, "vocabulary");
    }
    for (const constraint of suggestion.explanation.matchedConstraints) {
      push(constraint, "constraint");
    }
  }
  for (const term of tokenize(input.draftPurpose)) push(term, "purpose");
  return out;
}

const recordSearchFeedbackInputSchema = z.strictObject({
  actorId: idSchema,
  projectId: idSchema.optional(),
  queryText: z.string().trim().min(1).max(2000),
  originId: idSchema,
  revisionId: idSchema,
  verdict: z.enum(["irrelevant", "helpful"]),
});

export type RecordSearchFeedbackInput = z.input<
  typeof recordSearchFeedbackInputSchema
>;

export interface RecordSearchFeedbackResult {
  feedbackId: Id;
  verdict: "irrelevant" | "helpful";
}

/**
 * 11.05: records that a match was wrong (or right). The writer must be able to
 * read the revision right now, not when it was indexed.
 */
export async function recordSearchFeedback(
  sql: Query,
  input: RecordSearchFeedbackInput,
): Promise<RecordSearchFeedbackResult> {
  const parsed = recordSearchFeedbackInputSchema.parse(input);
  return transact(sql, async (tx) => {
    const [target] = await tx<{ projectId: Id; visibility: Visibility }[]>`
      select project_id as "projectId", visibility from record_revisions
      where origin_id = ${parsed.originId} and id = ${parsed.revisionId}`;
    if (target === undefined) throw new AccessError("not_found");
    if (
      parsed.projectId !== undefined &&
      parsed.projectId !== target.projectId
    ) {
      throw new AccessError("invalid_input");
    }
    const { allowed } = await authorizeDbAction(tx, {
      actorId: parsed.actorId,
      action: "record.read",
      projectId: target.projectId,
      recordVisibility: target.visibility,
    });
    if (!allowed) throw new AccessError("forbidden");
    const feedbackId = randomUUID();
    await tx`
      insert into search_feedback (
        id, actor_id, project_id, query_text, origin_id, revision_id, verdict
      ) values (
        ${feedbackId}, ${parsed.actorId}, ${target.projectId},
        ${parsed.queryText}, ${parsed.originId}, ${parsed.revisionId},
        ${parsed.verdict}
      )`;
    return { feedbackId, verdict: parsed.verdict };
  });
}
