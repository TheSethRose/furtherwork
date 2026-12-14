import {
  type Id,
  idSchema,
  type RecordKind,
  type RecordRevision,
  type Relation,
  type RevisionLink,
  type RevisionRef,
  recordKindSchema,
  recordRevisionSchema,
  type Visibility,
} from "@furtherwork/contracts";
import { opaqueCursorSchema } from "@furtherwork/contracts/http";
import {
  CommandError,
  type Tx,
  type WriteIdentity,
} from "@furtherwork/db/operations";
import {
  type AppendRevisionInput,
  type Authorize,
  appendRevision,
  attachmentNameSchema,
  type CreateRecordInput,
  createRecord,
  loadAttachments,
  type RevisionAttachment,
  type RevisionWrite,
  type WriteContext,
} from "@furtherwork/db/revisions";
import postgres from "postgres";
import { z } from "zod";
import {
  authorizeDbAction,
  createDbRevisionAuthorizer,
} from "../access/authorize";
import { AccessError } from "../access/errors";
import type { AttachmentStore } from "../storage";

/** `uploadAttachment` rejects with this when a file is too large (HTTP 413). */
export { SizeLimitExceededError } from "../storage";

export interface LinkedRecordSummary {
  ref: RevisionRef;
  projectId: Id;
  kind: RecordKind;
  title: string;
  visibility: Visibility;
  isCurrent: boolean;
}

export interface RecordLink extends RevisionLink {
  /** The record at the other end. */
  peerSummary: LinkedRecordSummary;
}

/** Describes the current revision. Counts cover only what the viewer may read. */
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

interface RevisionView {
  revision: RecordRevision;
  attachments: RevisionAttachment[];
  outgoingLinks: RecordLink[];
  incomingLinks: RecordLink[];
}

/** Incoming links may point at any revision, so an edit does not hide them. */
export interface RecordDetail extends RevisionView {
  /** Revisions the viewer may read. */
  revisionCount: number;
}

/** Incoming links point at exactly this revision. */
export interface RevisionDetail extends RevisionView {
  isCurrent: boolean;
}

export interface RevisionPage {
  recordId: Id;
  /** Oldest first. */
  revisions: RecordRevision[];
  attachmentsByRevision: Record<Id, RevisionAttachment[]>;
  pageInfo: { nextCursor: string | null; limit: number };
}

export type UploadedAttachment = RevisionAttachment;

export interface AuthorizedDownload extends RevisionAttachment {
  stream: AsyncIterable<Uint8Array>;
}

const limitSchema = z.number().int().min(1).max(100).default(50);
const viewerActorId = idSchema.nullable();
const listRecordsSchema = z.strictObject({
  viewerActorId,
  projectId: idSchema,
  kind: recordKindSchema.optional(),
  limit: limitSchema,
});
const recordSchema = z.strictObject({
  viewerActorId,
  recordId: idSchema,
  /** Defaults to this installation. */
  originId: idSchema.optional(),
});
const revisionSchema = recordSchema.extend({ revisionId: idSchema });
const historySchema = recordSchema.extend({
  limit: limitSchema,
  cursor: opaqueCursorSchema.optional(),
});
const uploadSchema = z.strictObject({
  actorId: idSchema,
  projectId: idSchema,
  filename: attachmentNameSchema.refine((name) => name.isWellFormed()),
  mediaType: z
    .string()
    .max(200)
    .regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:;[ -~]+)?$/),
  maxBytes: z.number().int().nonnegative(),
});
const downloadSchema = z.strictObject({
  viewerActorId,
  originId: idSchema,
  revisionId: idSchema,
  name: attachmentNameSchema,
});

function parse<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new AccessError("invalid_input");
  return result.data;
}

/** One transaction, so the rights it checks hold until it has read the data. */
async function transact<Result>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  try {
    return (await sql.begin("isolation level read committed", work)) as Result;
  } catch (error) {
    if (!(error instanceof postgres.PostgresError)) throw error;
    const busy = ["40001", "40P01", "55P03"].includes(error.code);
    throw new AccessError(busy ? "busy" : "storage_failure");
  }
}

/** The revision visibilities the viewer may read in a project. */
type Readable = (projectId: Id) => Promise<Visibility[]>;

/** Remembers answers for one transaction, whose locks keep them true. */
function readableBy(tx: Tx, actorId: Id | null): Readable {
  const known = new Map<Id, Visibility[]>();
  return async (projectId) => {
    const cached = known.get(projectId);
    if (cached) return cached;
    const readable: Visibility[] = [];
    for (const recordVisibility of ["public", "private"] as const) {
      const { allowed } = await authorizeDbAction(tx, {
        actorId,
        action: "record.read",
        projectId,
        recordVisibility,
      });
      if (allowed) readable.push(recordVisibility);
    }
    known.set(projectId, readable);
    return readable;
  };
}

/**
 * Loads links whose ends match `where`, with `f` the from end and `t` the to
 * end. A link is dropped unless the viewer may read both ends.
 */
async function loadLinks(
  tx: Tx,
  readable: Readable,
  peer: "from" | "to",
  where: postgres.Fragment,
): Promise<RecordLink[]> {
  type Row = Record<"from" | "to", LinkedRecordSummary> & {
    relation: Relation;
  };
  const rows = await tx<Row[]>`
    with ends as not materialized (
      select r.origin_id, r.record_id, r.id, jsonb_build_object(
        'ref', r.document -> 'ref', 'projectId', r.project_id, 'kind', r.kind,
        'title', r.document #> '{content,title}', 'visibility', r.visibility,
        'isCurrent', r.id = c.current_revision_id) as summary
      from record_revisions r
      join records c on c.origin_id = r.origin_id and c.id = r.record_id
    )
    select l.relation, f.summary as "from", t.summary as "to"
    from revision_links l
    join ends f on f.origin_id = l.from_origin_id and f.id = l.from_revision_id
    join ends t on t.origin_id = l.to_origin_id and t.id = l.to_revision_id
    where ${where}
    order by l.recorded_at, l.from_revision_id, l.relation, l.to_revision_id`;
  const links: RecordLink[] = [];
  for (const { relation, from, to } of rows) {
    if (!(await readable(from.projectId)).includes(from.visibility)) continue;
    if (!(await readable(to.projectId)).includes(to.visibility)) continue;
    const peerSummary = peer === "from" ? from : to;
    links.push({ relation, from: from.ref, to: to.ref, peerSummary });
  }
  return links;
}

const outgoingLinks = (
  tx: Tx,
  readable: Readable,
  originId: Id,
  revisionIds: Id[],
) =>
  loadLinks(
    tx,
    readable,
    "to",
    tx`f.origin_id = ${originId} and f.id = any(${revisionIds}::uuid[])`,
  );

const incomingLinks = (
  tx: Tx,
  readable: Readable,
  originId: Id,
  recordIds: Id[],
) =>
  loadLinks(
    tx,
    readable,
    "from",
    tx`t.origin_id = ${originId} and t.record_id = any(${recordIds}::uuid[])`,
  );

/** Throws not_found for every refusal, so a private project stays unknown. */
export async function listProjectRecords(
  sql: postgres.Sql,
  input: z.input<typeof listRecordsSchema>,
): Promise<RecordSummary[]> {
  const { projectId, kind, limit, ...viewer } = parse(listRecordsSchema, input);
  return transact(sql, async (tx) => {
    const { allowed } = await authorizeDbAction(tx, {
      actorId: viewer.viewerActorId,
      action: "project.read",
      projectId,
    });
    if (!allowed) throw new AccessError("not_found");
    const readable = readableBy(tx, viewer.viewerActorId);
    type Row = Omit<RecordSummary, "outgoingLinkCount" | "incomingLinkCount">;
    const rows = await tx<Row[]>`
      select r.document -> 'ref' as ref, r.project_id as "projectId", r.kind,
        r.document #>> '{content,title}' as title, r.visibility,
        r.document ->> 'createdAt' as "updatedAt",
        (select count(*)::int from revision_assets a
          where a.origin_id = r.origin_id and a.revision_id = r.id
        ) as "attachmentCount"
      from records c
      join record_revisions r
        on r.origin_id = c.origin_id and r.id = c.current_revision_id
      where c.project_id = ${projectId}
        and r.visibility = any(${await readable(projectId)}::text[])
        ${kind ? tx`and c.kind = ${kind}` : tx``}
      order by r.recorded_at desc, r.id
      limit ${limit}`;
    const [first] = rows;
    if (!first) return [];
    // A project and all of its records share one origin.
    const { originId } = first.ref;
    const revisionIds = rows.map(({ ref }) => ref.revisionId);
    const recordIds = rows.map(({ ref }) => ref.recordId);
    const outgoing = Map.groupBy(
      await outgoingLinks(tx, readable, originId, revisionIds),
      ({ from }) => from.recordId,
    );
    const incoming = Map.groupBy(
      await incomingLinks(tx, readable, originId, recordIds),
      ({ to }) => to.recordId,
    );
    return rows.map((row) => ({
      ...row,
      outgoingLinkCount: outgoing.get(row.ref.recordId)?.length ?? 0,
      incomingLinkCount: incoming.get(row.ref.recordId)?.length ?? 0,
    }));
  });
}

/** Loads one revision the viewer may read: the current one unless named. */
async function findRevision(
  tx: Tx,
  readable: Readable,
  target: { recordId: Id; originId?: Id | undefined; revisionId?: Id },
) {
  const { recordId, originId, revisionId } = target;
  const [row] = await tx<{ document: unknown; isCurrent: boolean }[]>`
    select r.document, r.id = c.current_revision_id as "isCurrent"
    from records c
    join record_revisions r on r.origin_id = c.origin_id and r.record_id = c.id
    where c.origin_id = ${originId ?? tx`(select id from installation)`}
      and c.id = ${recordId}
      and r.id = ${revisionId ?? tx`c.current_revision_id`}`;
  if (!row) return null;
  const revision = recordRevisionSchema.parse(row.document);
  const { ref, projectId, visibility } = revision;
  if (!(await readable(projectId)).includes(visibility)) return null;
  const files = await loadAttachments(tx, ref.originId, [ref.revisionId]);
  return {
    revision,
    isCurrent: row.isCurrent,
    attachments: files.get(ref.revisionId) ?? [],
    outgoingLinks: await outgoingLinks(tx, readable, ref.originId, [
      ref.revisionId,
    ]),
    incomingLinks: await incomingLinks(tx, readable, ref.originId, [recordId]),
  };
}

/** The current revision, or null when it is missing or not readable. */
export async function getRecord(
  sql: postgres.Sql,
  input: z.input<typeof recordSchema>,
): Promise<RecordDetail | null> {
  const { viewerActorId, ...target } = parse(recordSchema, input);
  return transact(sql, async (tx) => {
    const readable = readableBy(tx, viewerActorId);
    const found = await findRevision(tx, readable, target);
    if (!found) return null;
    const { isCurrent: _, ...view } = found;
    const { ref, projectId } = view.revision;
    const [history] = await tx<{ count: number }[]>`
      select count(*)::int as count from record_revisions
      where origin_id = ${ref.originId} and record_id = ${ref.recordId}
        and visibility = any(${await readable(projectId)}::text[])`;
    return { ...view, revisionCount: history?.count ?? 0 };
  });
}

/** One exact version, judged by its own visibility, or null. */
export async function getRevision(
  sql: postgres.Sql,
  input: z.input<typeof revisionSchema>,
): Promise<RevisionDetail | null> {
  const { viewerActorId, ...target } = parse(revisionSchema, input);
  return transact(sql, async (tx) => {
    const readable = readableBy(tx, viewerActorId);
    const found = await findRevision(tx, readable, target);
    if (!found) return null;
    const incoming = found.incomingLinks.filter(
      ({ to }) => to.revisionId === target.revisionId,
    );
    return { ...found, incomingLinks: incoming };
  });
}

/** A cursor names the last revision the viewer was shown. */
const encodeCursor = (revisionId: Id) =>
  Buffer.from(JSON.stringify({ after: revisionId })).toString("base64url");

function decodeCursor(cursor: string): Id {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    return z.strictObject({ after: idSchema }).parse(value).after;
  } catch {
    throw new AccessError("invalid_input");
  }
}

/** Only revisions the viewer may read; null when there are none. */
export async function listRecordRevisions(
  sql: postgres.Sql,
  input: z.input<typeof historySchema>,
): Promise<RevisionPage | null> {
  const { viewerActorId, recordId, originId, limit, cursor } = parse(
    historySchema,
    input,
  );
  const after = cursor === undefined ? null : decodeCursor(cursor);
  return transact(sql, async (tx) => {
    const [record] = await tx<{ originId: Id; projectId: Id }[]>`
      select origin_id as "originId", project_id as "projectId" from records
      where origin_id = ${originId ?? tx`(select id from installation)`}
        and id = ${recordId}`;
    if (!record) return null;
    const visibilities = await readableBy(tx, viewerActorId)(record.projectId);
    const visible = tx`
      origin_id = ${record.originId} and record_id = ${recordId}
      and visibility = any(${visibilities}::text[])`;
    const anchor = after === null ? tx`` : tx`and id = ${after}`;
    const known = await tx`
      select from record_revisions where ${visible} ${anchor} limit 1`;
    if (known.length === 0) {
      if (after === null) return null;
      throw new AccessError("invalid_input");
    }
    // Revisions stored together, as an import does, fall back to their own time.
    const position = tx`
      recorded_at, (document ->> 'createdAt')::timestamptz, id`;
    const rows = await tx<{ document: unknown }[]>`
      select document from record_revisions
      where ${visible} ${
        after === null
          ? tx``
          : tx`and (${position}) > (
              select ${position} from record_revisions
              where ${visible} and id = ${after})`
      }
      order by ${position}
      limit ${limit + 1}`;
    const revisions = rows
      .slice(0, limit)
      .map(({ document }) => recordRevisionSchema.parse(document));
    const files = await loadAttachments(
      tx,
      record.originId,
      revisions.map(({ ref }) => ref.revisionId),
    );
    const last = rows.length > limit ? revisions.at(-1) : undefined;
    return {
      recordId,
      revisions,
      attachmentsByRevision: Object.fromEntries(files),
      pageInfo: {
        nextCursor: last ? encodeCursor(last.ref.revisionId) : null,
        limit,
      },
    };
  });
}

/** A person by actor ID, or any identity the server authenticated. */
type ResearchWriter = (
  | { actorId: Id; identity?: never }
  | { identity: WriteIdentity; actorId?: never }
) & {
  /** Required when the draft has attachments. */
  store?: AttachmentStore;
};
export type CreateResearchRecordInput = ResearchWriter & CreateRecordInput;
export type ReviseResearchRecordInput = ResearchWriter & AppendRevisionInput;

/** A version_conflict that carries the revision the edit must be compared to. */
export class RevisionConflictError extends CommandError {
  constructor(readonly current: RecordRevision) {
    super("version_conflict", { currentRevision: current.ref });
  }
}

async function requireStoredFiles(
  store: AttachmentStore | undefined,
  files: RevisionAttachment[],
): Promise<void> {
  for (const { sha256, sizeBytes } of files) {
    const stored = await store?.stat(sha256);
    if (stored?.byteLength !== sizeBytes) {
      throw new CommandError("invalid_input", {
        issues: [{ path: "attachments", message: "File was not uploaded" }],
      });
    }
  }
}

/** Looks at files only after access is granted, so it never reveals a digest. */
function writeContext(
  { actorId, identity, store }: ResearchWriter,
  files: RevisionAttachment[] = [],
): WriteContext {
  const allows = createDbRevisionAuthorizer();
  const authorize: Authorize = async (tx, contributor, request) => {
    if (!(await allows(tx, contributor, request))) return false;
    if (request.action !== "revision.link") {
      await requireStoredFiles(store, files);
    }
    return true;
  };
  return { identity: identity ?? { type: "person", actorId }, authorize };
}

export async function createResearchRecord(
  sql: postgres.Sql,
  input: CreateResearchRecordInput,
): Promise<RevisionWrite> {
  const { actorId: _, identity: __, store: ___, ...draft } = input;
  return createRecord(sql, writeContext(input, draft.attachments), draft);
}

/** Rejects a stale edit with RevisionConflictError when the writer may read. */
export async function reviseResearchRecord(
  sql: postgres.Sql,
  input: ReviseResearchRecordInput,
): Promise<RevisionWrite> {
  const { actorId: _, identity: __, store: ___, ...draft } = input;
  const context = writeContext(input, draft.attachments);
  try {
    return await appendRevision(sql, context, draft);
  } catch (error) {
    if (!(error instanceof CommandError) || !error.details.currentRevision) {
      throw error;
    }
    const current = await getRevision(sql, {
      viewerActorId: context.identity.actorId,
      ...error.details.currentRevision,
    }).catch(() => null);
    throw current ? new RevisionConflictError(current.revision) : error;
  }
}

/** Stores a file that a later create or revise can attach. */
export async function uploadAttachment(
  store: AttachmentStore,
  sql: postgres.Sql,
  input: z.input<typeof uploadSchema> & {
    stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  },
): Promise<UploadedAttachment> {
  const { stream, ...rest } = input;
  const { actorId, projectId, filename, mediaType, maxBytes } = parse(
    uploadSchema,
    rest,
  );
  await transact(sql, async (tx) => {
    const may = async (action: "record.create" | "project.read") =>
      (await authorizeDbAction(tx, { actorId, projectId, action })).allowed;
    if (await may("record.create")) return;
    throw new AccessError(
      (await may("project.read")) ? "forbidden" : "not_found",
    );
  });
  const ref = await store.put(stream, { maxBytes });
  return {
    name: filename,
    sha256: ref.digest,
    sizeBytes: ref.byteLength,
    mediaType,
  };
}

/** Null when the file is missing or its revision is not readable. */
export async function openAttachmentDownload(
  store: AttachmentStore,
  sql: postgres.Sql,
  input: z.input<typeof downloadSchema>,
): Promise<AuthorizedDownload | null> {
  const { viewerActorId, originId, revisionId, name } = parse(
    downloadSchema,
    input,
  );
  const file = await transact(sql, async (tx) => {
    const [row] = await tx<{ projectId: Id; visibility: Visibility }[]>`
      select project_id as "projectId", visibility from record_revisions
      where origin_id = ${originId} and id = ${revisionId}`;
    if (!row) return undefined;
    const { allowed } = await authorizeDbAction(tx, {
      actorId: viewerActorId,
      action: "record.read",
      projectId: row.projectId,
      recordVisibility: row.visibility,
    });
    if (!allowed) return undefined;
    const files = await loadAttachments(tx, originId, [revisionId]);
    return files.get(revisionId)?.find((each) => each.name === name);
  });
  if (!file) return null;
  return { ...file, stream: await store.read(file.sha256) };
}
