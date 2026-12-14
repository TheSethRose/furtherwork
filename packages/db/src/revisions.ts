import { randomUUID } from "node:crypto";
import {
  type Id,
  idSchema,
  provenanceSchema,
  type RecordKind,
  type RecordRevision,
  type Relation,
  type RevisionLink,
  type RevisionRef,
  recordContentSchema,
  recordRevisionSchema,
  relationSchema,
  reuseTermsSchema,
  revisionRefSchema,
  type Visibility,
  visibilitySchema,
} from "@furtherwork/contracts";
import type postgres from "postgres";
import { z } from "zod";
import {
  CommandError,
  type Contributor,
  parseInput,
  runOperation,
  type Tx,
  type WriteIdentity,
  type Writer,
} from "./operations";

const linkSchema = z.strictObject({
  relation: relationSchema,
  to: revisionRefSchema,
});
type OutgoingLink = z.infer<typeof linkSchema>;

const linkKey = ({ relation, to }: OutgoingLink) =>
  `${relation}/${to.originId}/${to.revisionId}`;

/** A file name, never a path, that is also safe to show and to send in a header. */
export const attachmentNameSchema = z
  .string()
  .max(255)
  .regex(/\S/)
  .refine((name) => name !== "." && !/[/\\\p{Cc}]|\.\./u.test(name), {
    message: "Name must not contain a path or control characters",
  });

export const revisionAttachmentSchema = z.strictObject({
  name: attachmentNameSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  mediaType: z
    .string()
    .max(200)
    .regex(/\S/)
    .regex(/^\P{Cc}*$/u),
});
export type RevisionAttachment = z.infer<typeof revisionAttachmentSchema>;

const draftShape = {
  operationId: idSchema,
  projectId: idSchema,
  content: recordContentSchema,
  visibility: visibilitySchema,
  reuseTerms: reuseTermsSchema,
  provenance: provenanceSchema,
  /** Links from the new revision. Links of an earlier revision stay with it. */
  links: z
    .array(linkSchema)
    .max(100)
    .refine((links) => new Set(links.map(linkKey)).size === links.length, {
      message: "Link is repeated",
    })
    .default([]),
  /** Files of the new revision. An edit must list the ones it keeps. */
  attachments: z
    .array(revisionAttachmentSchema)
    .max(20)
    .refine(
      (files) => new Set(files.map(({ name }) => name)).size === files.length,
      { message: "Attachment name is repeated" },
    )
    .default([]),
};

export const createRecordInputSchema = z.strictObject(draftShape);
export const appendRevisionInputSchema = z.strictObject({
  ...draftShape,
  recordId: idSchema,
  /** The revision the edit started from. It must still be current. */
  baseRevisionId: idSchema,
});

export type CreateRecordInput = z.input<typeof createRecordInputSchema>;
export type AppendRevisionInput = z.input<typeof appendRevisionInputSchema>;
type Draft = z.output<typeof createRecordInputSchema>;

export type AccessRequest =
  | {
      action: "record.create";
      projectId: Id;
      kind: RecordKind;
      visibility: Visibility;
    }
  | {
      action: "record.revise";
      projectId: Id;
      recordId: Id;
      currentVisibility: Visibility;
      visibility: Visibility;
    }
  | {
      action: "revision.link";
      /** The project that holds the link target. */
      projectId: Id;
      target: RevisionRef;
      targetVisibility: Visibility;
      relation: Relation;
      fromProjectId: Id;
      fromVisibility: Visibility;
    };

/**
 * Decides one access inside the write's transaction. Anything but `true` denies
 * it. Read rights through `tx` and lock them (`for share`), so a revocation
 * either waits for this write or stops it.
 */
export type Authorize = (
  tx: Tx,
  actor: Contributor,
  request: AccessRequest,
) => Promise<boolean>;

export interface WriteContext {
  identity: WriteIdentity;
  authorize: Authorize;
}

export interface RevisionWrite {
  revision: RecordRevision;
  links: RevisionLink[];
  /** Ordered by name. */
  attachments: RevisionAttachment[];
  /** True when this operation had already committed. */
  replayed: boolean;
}

async function requireAccess(
  { authorize }: WriteContext,
  tx: Tx,
  writer: Writer,
  request: AccessRequest,
): Promise<void> {
  if ((await authorize(tx, writer.contributor, request)) !== true) {
    throw new CommandError("access_denied");
  }
}

/**
 * Every write bumps the project's change counter. Taking that lock first keeps
 * one lock order and lets an access check share-lock the project safely.
 */
async function lockProject(tx: Tx, writer: Writer, projectId: Id) {
  const rows = await tx`
    select id from projects
    where id = ${projectId} and origin_id = ${writer.originId}
    for no key update`;
  if (rows.length === 0) throw new CommandError("access_denied");
}

async function authorizeLinks(
  context: WriteContext,
  tx: Tx,
  writer: Writer,
  draft: Draft,
): Promise<void> {
  for (const { relation, to } of draft.links) {
    const [target] = await tx<{ projectId: Id; visibility: Visibility }[]>`
      select project_id as "projectId", visibility from record_revisions
      where origin_id = ${to.originId} and record_id = ${to.recordId}
        and id = ${to.revisionId}`;
    if (!target) throw new CommandError("access_denied");
    await requireAccess(context, tx, writer, {
      action: "revision.link",
      projectId: target.projectId,
      target: to,
      targetVisibility: target.visibility,
      relation,
      fromProjectId: draft.projectId,
      fromVisibility: draft.visibility,
    });
  }
}

async function buildRevision(
  tx: Tx,
  writer: Writer,
  draft: Draft,
  ref: RevisionRef,
  parents: RevisionRef[],
): Promise<RecordRevision> {
  // now() is when the transaction began, which can be before a lock wait.
  const [clock] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
  return recordRevisionSchema.parse({
    schemaVersion: 1,
    ref,
    projectId: draft.projectId,
    operationId: draft.operationId,
    parents,
    createdAt: clock?.now.toISOString(),
    contributors: [writer.contributor],
    visibility: draft.visibility,
    reuseTerms: draft.reuseTerms,
    provenance: draft.provenance,
    content: draft.content,
  });
}

async function insertRevision(
  tx: Tx,
  writer: Writer,
  revision: RecordRevision,
): Promise<void> {
  await tx`
    insert into record_revisions (document, write_actor_id, write_operation_id)
    values (${tx.json(revision as postgres.JSONValue)},
      ${writer.contributor.actor.actorId}, ${revision.operationId})`;
}

async function insertAttachments(
  tx: Tx,
  { ref }: RecordRevision,
  attachments: RevisionAttachment[],
): Promise<void> {
  // Digest order, so writes that share files take their locks in one order.
  const byDigest = attachments.toSorted((a, b) =>
    a.sha256 < b.sha256 ? -1 : 1,
  );
  for (const { name, sha256, sizeBytes, mediaType } of byDigest) {
    await tx`
      insert into assets (sha256, size_bytes) values (${sha256}, ${sizeBytes})
      on conflict (sha256) do nothing`;
    const [asset] = await tx<{ sizeBytes: number }[]>`
      select size_bytes::float8 as "sizeBytes" from assets
      where sha256 = ${sha256} for key share`;
    // Cleanup may remove an unreferenced row between the two statements.
    if (!asset) throw new CommandError("busy");
    if (asset.sizeBytes !== sizeBytes) {
      throw new CommandError("invalid_input", {
        issues: [{ path: "attachments", message: "Size does not match file" }],
      });
    }
    await tx`
      insert into revision_assets (
        origin_id, revision_id, name, sha256, media_type
      ) values (
        ${ref.originId}, ${ref.revisionId}, ${name}, ${sha256}, ${mediaType}
      )`;
  }
}

/** Files by revision ID, ordered by name. Callers check read access first. */
export async function loadAttachments(
  q: postgres.ISql,
  originId: Id,
  revisionIds: Id[],
): Promise<Map<Id, RevisionAttachment[]>> {
  const rows = await q<(RevisionAttachment & { revisionId: Id })[]>`
    select f.revision_id as "revisionId", f.name, f.sha256,
      a.size_bytes::float8 as "sizeBytes", f.media_type as "mediaType"
    from revision_assets f join assets a on a.sha256 = f.sha256
    where f.origin_id = ${originId}
      and f.revision_id = any(${revisionIds}::uuid[])
    order by f.name collate "C"`;
  const files = new Map<Id, RevisionAttachment[]>(
    revisionIds.map((id) => [id, []]),
  );
  for (const { revisionId, ...file } of rows) files.get(revisionId)?.push(file);
  return files;
}

async function insertLinksAndChange(
  tx: Tx,
  writer: Writer,
  { ref, projectId, operationId }: RecordRevision,
  links: OutgoingLink[],
  type: "record.created" | "record.revised",
): Promise<void> {
  const { actorId } = writer.contributor.actor;
  for (const { relation, to } of links) {
    await tx`
      insert into revision_links (
        from_origin_id, from_record_id, from_revision_id, relation,
        to_origin_id, to_record_id, to_revision_id,
        write_actor_id, write_operation_id
      ) values (
        ${ref.originId}, ${ref.recordId}, ${ref.revisionId}, ${relation},
        ${to.originId}, ${to.recordId}, ${to.revisionId},
        ${actorId}, ${operationId}
      )`;
  }
  await tx`
    insert into project_changes (
      project_id, type, revision_origin_id, revision_id,
      write_actor_id, write_operation_id
    ) values (
      ${projectId}, ${type}, ${ref.originId}, ${ref.revisionId},
      ${actorId}, ${operationId}
    )`;
}

/** Only links from the same operation, so later links never alter a replay. */
async function loadWrite(tx: Tx, ref: RevisionRef) {
  const [row] = await tx<{ document: unknown; actorId: Id; operationId: Id }[]>`
    select document, write_actor_id as "actorId",
      write_operation_id as "operationId"
    from record_revisions
    where origin_id = ${ref.originId} and id = ${ref.revisionId}`;
  if (!row) throw new Error("Stored operation has no revision");
  const links = await tx<(RevisionRef & { relation: Relation })[]>`
    select relation, to_origin_id as "originId", to_record_id as "recordId",
      to_revision_id as "revisionId"
    from revision_links
    where from_origin_id = ${ref.originId}
      and from_revision_id = ${ref.revisionId}
      and write_actor_id = ${row.actorId}
      and write_operation_id = ${row.operationId}
    order by relation, to_origin_id, to_revision_id`;
  const files = await loadAttachments(tx, ref.originId, [ref.revisionId]);
  return {
    revision: recordRevisionSchema.parse(row.document),
    links: links.map(({ relation, ...to }) => ({ from: ref, to, relation })),
    attachments: files.get(ref.revisionId) ?? [],
  };
}

/** Link order carries no meaning, so it must not change the request digest. */
const sortLinks = (links: OutgoingLink[]) =>
  links.toSorted((a, b) => (linkKey(a) < linkKey(b) ? -1 : 1));

const sortAttachments = (files: RevisionAttachment[]) =>
  files.toSorted((a, b) => (a.name < b.name ? -1 : 1));

/**
 * Without files the request keeps the shape it had before attachments existed,
 * so a retry of an older operation still matches its stored digest.
 */
const toRequest = (command: string, { attachments, ...rest }: Draft) => ({
  command,
  ...rest,
  ...(attachments.length > 0 && { attachments }),
});

/** Creates a record in a local project with its first revision. */
export async function createRecord(
  sql: postgres.Sql,
  context: WriteContext,
  input: CreateRecordInput,
): Promise<RevisionWrite> {
  const parsed = parseInput(createRecordInputSchema, input);
  const draft = {
    ...parsed,
    links: sortLinks(parsed.links),
    attachments: sortAttachments(parsed.attachments),
  };
  const { operationId, projectId, content, visibility } = draft;
  const { result, replayed } = await runOperation(sql, {
    identity: context.identity,
    operationId,
    request: toRequest("record.create", draft),
    async authorize(tx, writer) {
      await lockProject(tx, writer, projectId);
      await requireAccess(context, tx, writer, {
        action: "record.create",
        projectId,
        kind: content.kind,
        visibility,
      });
      await authorizeLinks(context, tx, writer, draft);
    },
    async write(tx, writer) {
      const ref = {
        originId: writer.originId,
        recordId: randomUUID(),
        revisionId: randomUUID(),
      };
      const revision = await buildRevision(tx, writer, draft, ref, []);
      await tx`
        insert into records (origin_id, id, project_id, kind, current_revision_id)
        values (${ref.originId}, ${ref.recordId}, ${projectId},
          ${content.kind}, ${ref.revisionId})`;
      await insertRevision(tx, writer, revision);
      await insertAttachments(tx, revision, draft.attachments);
      await insertLinksAndChange(
        tx,
        writer,
        revision,
        draft.links,
        "record.created",
      );
      return ref;
    },
    load: loadWrite,
  });
  return { ...result, replayed };
}

/** Appends a revision to a local record if its base is still current. */
export async function appendRevision(
  sql: postgres.Sql,
  context: WriteContext,
  input: AppendRevisionInput,
): Promise<RevisionWrite> {
  const parsed = parseInput(appendRevisionInputSchema, input);
  const draft = {
    ...parsed,
    links: sortLinks(parsed.links),
    attachments: sortAttachments(parsed.attachments),
  };
  const { operationId, projectId, recordId, content, visibility } = draft;
  const { result, replayed } = await runOperation(sql, {
    identity: context.identity,
    operationId,
    request: toRequest("record.revise", draft),
    async authorize(tx, writer) {
      const { originId } = writer;
      await lockProject(tx, writer, projectId);
      const [record] = await tx<{ kind: RecordKind; headId: Id }[]>`
        select kind, current_revision_id as "headId" from records
        where origin_id = ${originId} and id = ${recordId}
          and project_id = ${projectId}
        for no key update`;
      if (!record) throw new CommandError("access_denied");
      const [head] = await tx<{ visibility: Visibility }[]>`
        select visibility from record_revisions
        where origin_id = ${originId} and id = ${record.headId}`;
      if (!head) throw new Error("Record has no current revision");
      await requireAccess(context, tx, writer, {
        action: "record.revise",
        projectId,
        recordId,
        currentVisibility: head.visibility,
        visibility,
      });
      await authorizeLinks(context, tx, writer, draft);
      return record;
    },
    async write(tx, writer, { kind, headId }) {
      const { originId } = writer;
      const head = { originId, recordId, revisionId: headId };
      if (draft.baseRevisionId !== headId) {
        throw new CommandError("version_conflict", { currentRevision: head });
      }
      if (content.kind !== kind) throw new CommandError("kind_changed");
      const ref = { originId, recordId, revisionId: randomUUID() };
      const revision = await buildRevision(tx, writer, draft, ref, [head]);
      await insertRevision(tx, writer, revision);
      await insertAttachments(tx, revision, draft.attachments);
      await tx`
        update records set current_revision_id = ${ref.revisionId}
        where origin_id = ${originId} and id = ${recordId}`;
      await insertLinksAndChange(
        tx,
        writer,
        revision,
        draft.links,
        "record.revised",
      );
      return ref;
    },
    load: loadWrite,
  });
  return { ...result, replayed };
}
