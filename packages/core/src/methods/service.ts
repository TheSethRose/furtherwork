import { randomUUID } from "node:crypto";
import {
  type Id,
  idSchema,
  type Provenance,
  provenanceSchema,
  type RecordContent,
  type RecordKind,
  type RecordRevision,
  type Relation,
  type ReuseTerms,
  type RevisionRef,
  recordRevisionSchema,
  relationSchema,
  reuseTermsSchema,
  revisionRefSchema,
  type Visibility,
  visibilitySchema,
} from "@furtherwork/contracts";
import {
  CommandError,
  runOperation,
  type Tx,
  type WriteIdentity,
  type Writer,
} from "@furtherwork/db/operations";
import postgres from "postgres";
import { z } from "zod";
import {
  authorizeDbAction,
  createDbRevisionAuthorizer,
} from "../access/authorize";
import { AccessError } from "../access/errors";
import {
  getRecord,
  getRevision,
  listProjectRecords,
  listRecordRevisions,
  type RecordLink,
} from "../records/service";
import {
  compareToolVersions,
  formatStableCitation,
  type ToolComparison,
  type ToolVersionSnapshot,
} from "./diff";

export type {
  ToolComparison,
  ToolDiffField,
  ToolVersionSnapshot,
} from "./diff";
export {
  compareToolVersions,
  formatStableCitation,
  INERT_EXECUTION_NOTICE,
} from "./diff";

const text = z.string().regex(/\S/).max(20_000);
const label = z.string().regex(/\S/).max(300);
const textList = z.array(text).min(1).max(100);
const looseList = z.array(text).max(100);
const linkSchema = z.strictObject({
  relation: relationSchema,
  to: revisionRefSchema,
});
const linksSchema = z
  .array(linkSchema)
  .max(100)
  .refine(
    (links) =>
      new Set(
        links.map(
          ({ relation, to }) => `${relation}/${to.originId}/${to.revisionId}`,
        ),
      ).size === links.length,
    { message: "Link is repeated" },
  )
  .default([]);
const refSchema = revisionRefSchema;

const publishMethodSchema = z
  .strictObject({
    actorId: idSchema,
    operationId: idSchema,
    projectId: idSchema,
    title: label,
    body: z.string().regex(/\S/).max(200_000),
    purpose: text,
    inputShape: text,
    preservedProperties: textList,
    assumptions: textList,
    failureConditions: textList,
    fieldNames: textList,
    visibility: visibilitySchema,
    reuseTerms: reuseTermsSchema,
    provenance: provenanceSchema,
    links: linksSchema,
    baseRecordId: idSchema.optional(),
    baseRevisionId: idSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.baseRecordId === undefined) !== (v.baseRevisionId === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["baseRevisionId"],
        message: "baseRecordId and baseRevisionId must be given together",
      });
    }
  });

const publishToolSchema = z.strictObject({
  actorId: idSchema,
  operationId: idSchema,
  projectId: idSchema,
  title: label,
  body: z.string().regex(/\S/).max(200_000),
  version: label,
  sourceRef: text,
  dependencyVersions: z.record(z.string(), label),
  expectedOutputs: text,
  requestedPermissions: looseList,
  knownLimitations: looseList,
  workedExample: text,
  runnableCheck: text,
  specification: text.optional(),
  inputs: textList.optional(),
  outputs: textList.optional(),
  visibility: visibilitySchema,
  reuseTerms: reuseTermsSchema,
  provenance: provenanceSchema,
  links: linksSchema,
  forkedFromRef: refSchema.optional(),
});

const transferSchema = z
  .strictObject({
    actorId: idSchema,
    operationId: idSchema,
    projectId: idSchema,
    sourceMethodRef: refSchema,
    adaptedTitle: label,
    adaptedBody: z.string().regex(/\S/).max(200_000),
    sourceField: text,
    targetField: text,
    outcome: z.enum(["adapted", "rejected_analogy"]),
    whatChanged: text,
    analogyFailure: text.optional(),
    achieved: text,
    visibility: visibilitySchema,
    reuseTerms: reuseTermsSchema,
    provenance: provenanceSchema,
  })
  .superRefine((v, ctx) => {
    if (v.outcome === "rejected_analogy" && v.analogyFailure === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["analogyFailure"],
        message: "A rejected analogy must say why it fails",
      });
    }
  });

const withdrawSchema = z.strictObject({
  actorId: idSchema,
  operationId: idSchema,
  projectId: idSchema,
  originId: idSchema,
  revisionId: idSchema,
  reason: text,
});
const recordRefSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  recordId: idSchema,
  originId: idSchema.optional(),
});
const listSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  projectId: idSchema,
});
const compareSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  leftRef: refSchema,
  rightRef: refSchema,
});

export type PublishMethodInput = z.input<typeof publishMethodSchema> & {
  identity?: WriteIdentity;
};
export type PublishToolInput = z.input<typeof publishToolSchema>;
export type RecordMethodTransferInput = z.input<typeof transferSchema> & {
  identity?: WriteIdentity;
};
export type WithdrawMethodOrToolInput = z.input<typeof withdrawSchema>;

function parse<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new AccessError("invalid_input");
  return result.data;
}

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

const iso = (value: Date | string | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : value;

interface MethodCard {
  originId: Id;
  revisionId: Id;
  projectId: Id;
  purpose: string;
  inputShape: string;
  preservedProperties: string[];
  assumptions: string[];
  failureConditions: string[];
  fieldNames: string[];
  withdrawnAt: string | null;
  withdrawalReason: string | null;
  writeActorId: Id;
  writeOperationId: Id;
  createdAt: string;
}

interface ToolManifest {
  originId: Id;
  revisionId: Id;
  projectId: Id;
  version: string;
  sourceRef: string;
  dependencyVersions: Record<string, string>;
  expectedOutputs: string;
  requestedPermissions: string[];
  knownLimitations: string[];
  workedExample: string;
  runnableCheck: string;
  inert: true;
  forkedFromOriginId: Id | null;
  forkedFromRevisionId: Id | null;
  forkedFromRef: RevisionRef | null;
  withdrawnAt: string | null;
  withdrawalReason: string | null;
  writeActorId: Id;
  writeOperationId: Id;
  createdAt: string;
}

interface MethodTransfer {
  id: Id;
  projectId: Id;
  sourceRef: RevisionRef;
  adaptedRef: RevisionRef;
  sourceField: string;
  targetField: string;
  outcome: "adapted" | "rejected_analogy";
  whatChanged: string;
  analogyFailure: string | null;
  achieved: string;
  writeActorId: Id;
  writeOperationId: Id;
  createdAt: string;
}

type CardRow = Omit<MethodCard, "withdrawnAt" | "createdAt"> & {
  withdrawnAt: Date | string | null;
  createdAt: Date | string;
};
type ManifestRow = Omit<
  ToolManifest,
  "forkedFromRef" | "withdrawnAt" | "createdAt"
> & {
  forkedFromRef: RevisionRef | null;
  withdrawnAt: Date | string | null;
  createdAt: Date | string;
};
type TransferRow = Omit<MethodTransfer, "createdAt"> & {
  createdAt: Date | string;
};

const mapCard = (row: CardRow): MethodCard => ({
  ...row,
  withdrawnAt: iso(row.withdrawnAt),
  createdAt: iso(row.createdAt) as string,
});
const mapManifest = (row: ManifestRow): ToolManifest => ({
  ...row,
  withdrawnAt: iso(row.withdrawnAt),
  createdAt: iso(row.createdAt) as string,
});

type Db = postgres.Sql | Tx;

async function loadMethodCard(
  q: Db,
  originId: Id,
  revisionId: Id,
): Promise<MethodCard | null> {
  const [row] = await q<CardRow[]>`
    select origin_id as "originId", revision_id as "revisionId",
      project_id as "projectId", purpose, input_shape as "inputShape",
      preserved_properties as "preservedProperties", assumptions,
      failure_conditions as "failureConditions", field_names as "fieldNames",
      withdrawn_at as "withdrawnAt", withdrawal_reason as "withdrawalReason",
      write_actor_id as "writeActorId", write_operation_id as "writeOperationId",
      created_at as "createdAt"
    from method_cards where origin_id = ${originId} and revision_id = ${revisionId}`;
  return row ? mapCard(row) : null;
}

async function loadToolManifest(
  q: Db,
  originId: Id,
  revisionId: Id,
): Promise<ToolManifest | null> {
  const [row] = await q<ManifestRow[]>`
    select m.origin_id as "originId", m.revision_id as "revisionId",
      m.project_id as "projectId", m.version, m.source_ref as "sourceRef",
      m.dependency_versions as "dependencyVersions",
      m.expected_outputs as "expectedOutputs",
      m.requested_permissions as "requestedPermissions",
      m.known_limitations as "knownLimitations", m.worked_example as "workedExample",
      m.runnable_check as "runnableCheck", m.inert,
      m.forked_from_origin_id as "forkedFromOriginId",
      m.forked_from_revision_id as "forkedFromRevisionId",
      case when m.forked_from_origin_id is null then null else jsonb_build_object(
        'originId', m.forked_from_origin_id,
        'recordId', f.record_id, 'revisionId', m.forked_from_revision_id) end
        as "forkedFromRef",
      m.withdrawn_at as "withdrawnAt", m.withdrawal_reason as "withdrawalReason",
      m.write_actor_id as "writeActorId", m.write_operation_id as "writeOperationId",
      m.created_at as "createdAt"
    from tool_manifests m
    left join record_revisions f on f.origin_id = m.forked_from_origin_id
      and f.id = m.forked_from_revision_id
    where m.origin_id = ${originId} and m.revision_id = ${revisionId}`;
  return row ? mapManifest(row) : null;
}

async function loadRevisionRow(q: Db, ref: RevisionRef) {
  const [row] = await q<
    { document: unknown; projectId: Id; visibility: Visibility }[]
  >`
    select document, project_id as "projectId", visibility from record_revisions
    where origin_id = ${ref.originId} and record_id = ${ref.recordId} and id = ${ref.revisionId}`;
  return row ?? null;
}

async function canReadRevision(
  tx: Tx,
  viewerActorId: Id | null,
  ref: RevisionRef,
): Promise<boolean> {
  const row = await loadRevisionRow(tx, ref);
  if (!row) return false;
  return (
    await authorizeDbAction(tx, {
      actorId: viewerActorId,
      action: "record.read",
      projectId: row.projectId,
      recordVisibility: row.visibility,
    })
  ).allowed;
}

async function loadToolSnapshot(
  q: Db,
  ref: RevisionRef,
): Promise<ToolVersionSnapshot | null> {
  const row = await loadRevisionRow(q, ref);
  const manifest = await loadToolManifest(q, ref.originId, ref.revisionId);
  if (!row || !manifest) return null;
  const revision = recordRevisionSchema.parse(row.document);
  return {
    ref,
    version: manifest.version,
    title: revision.content.title,
    sourceRef: manifest.sourceRef,
    dependencyVersions: manifest.dependencyVersions,
    expectedOutputs: manifest.expectedOutputs,
    requestedPermissions: manifest.requestedPermissions,
    knownLimitations: manifest.knownLimitations,
    workedExample: manifest.workedExample,
    runnableCheck: manifest.runnableCheck,
    body: revision.content.body,
  };
}

const downstreamOnly = (links: RecordLink[]) =>
  links.filter(({ relation }) =>
    ["depends_on", "inspired_by", "replaces"].includes(relation),
  );

// --- Ledgered revision writes: revision + structured row share one operation. ---

interface LedgerDraft {
  actorId: Id;
  identity?: WriteIdentity;
  operationId: Id;
  command: string;
  requestExtra: object;
  projectId: Id;
  content: RecordContent;
  visibility: Visibility;
  reuseTerms: ReuseTerms;
  provenance: Provenance;
  links: Array<{ relation: Relation; to: RevisionRef }>;
  base?: { recordId: Id; baseRevisionId: Id };
}

interface WriteScope {
  headId: Id | null;
  kind: RecordKind | null;
}

async function writeLedgeredRevision(
  sql: postgres.Sql,
  draft: LedgerDraft,
  after: (tx: Tx, writer: Writer, ref: RevisionRef) => Promise<void>,
  authorizeExtra?: (tx: Tx, writer: Writer) => Promise<void>,
): Promise<{ revision: RecordRevision; replayed: boolean }> {
  const allows = createDbRevisionAuthorizer();
  const sortedLinks = draft.links.toSorted((a, b) => {
    const ka = `${a.relation}/${a.to.originId}/${a.to.revisionId}`;
    const kb = `${b.relation}/${b.to.originId}/${b.to.revisionId}`;
    return ka < kb ? -1 : 1;
  });
  const { result, replayed } = await runOperation<
    WriteScope,
    RevisionRef,
    { revision: RecordRevision }
  >(sql, {
    identity: draft.identity ?? { type: "person", actorId: draft.actorId },
    operationId: draft.operationId,
    request: {
      command: draft.command,
      projectId: draft.projectId,
      content: draft.content,
      visibility: draft.visibility,
      reuseTerms: draft.reuseTerms,
      provenance: draft.provenance,
      links: sortedLinks,
      ...(draft.base && {
        recordId: draft.base.recordId,
        baseRevisionId: draft.base.baseRevisionId,
      }),
      ...draft.requestExtra,
    },
    async authorize(tx, writer) {
      const locked = await tx`
          select id from projects
          where id = ${draft.projectId} and origin_id = ${writer.originId}
          for no key update`;
      if (locked.length === 0) throw new CommandError("access_denied");
      let scope: WriteScope = { headId: null, kind: null };
      if (draft.base) {
        const [record] = await tx<{ kind: RecordKind; headId: Id }[]>`
            select kind, current_revision_id as "headId" from records
            where origin_id = ${writer.originId} and id = ${draft.base.recordId}
              and project_id = ${draft.projectId}
            for no key update`;
        if (!record) throw new CommandError("access_denied");
        const [head] = await tx<{ visibility: Visibility }[]>`
            select visibility from record_revisions
            where origin_id = ${writer.originId} and id = ${record.headId}`;
        if (!head) throw new Error("Record has no current revision");
        const ok = await allows(tx, writer.contributor, {
          action: "record.revise",
          projectId: draft.projectId,
          recordId: draft.base.recordId,
          currentVisibility: head.visibility,
          visibility: draft.visibility,
        });
        if (!ok) throw new CommandError("access_denied");
        scope = { headId: record.headId, kind: record.kind };
      } else {
        const ok = await allows(tx, writer.contributor, {
          action: "record.create",
          projectId: draft.projectId,
          kind: draft.content.kind,
          visibility: draft.visibility,
        });
        if (!ok) throw new CommandError("access_denied");
      }
      for (const { relation, to } of sortedLinks) {
        const [target] = await tx<{ projectId: Id; visibility: Visibility }[]>`
            select project_id as "projectId", visibility from record_revisions
            where origin_id = ${to.originId} and record_id = ${to.recordId}
              and id = ${to.revisionId}`;
        if (!target) throw new CommandError("access_denied");
        const ok = await allows(tx, writer.contributor, {
          action: "revision.link",
          projectId: target.projectId,
          target: to,
          targetVisibility: target.visibility,
          relation,
          fromProjectId: draft.projectId,
          fromVisibility: draft.visibility,
        });
        if (!ok) throw new CommandError("access_denied");
      }
      if (authorizeExtra) await authorizeExtra(tx, writer);
      return scope;
    },
    async write(tx, writer, scope) {
      let ref: RevisionRef;
      let parents: RevisionRef[] = [];
      if (draft.base) {
        if (scope.headId === null) throw new Error("Missing current revision");
        const head: RevisionRef = {
          originId: writer.originId,
          recordId: draft.base.recordId,
          revisionId: scope.headId,
        };
        if (draft.base.baseRevisionId !== scope.headId) {
          throw new CommandError("version_conflict", { currentRevision: head });
        }
        if (draft.content.kind !== scope.kind)
          throw new CommandError("kind_changed");
        ref = {
          originId: writer.originId,
          recordId: draft.base.recordId,
          revisionId: randomUUID(),
        };
        parents = [head];
      } else {
        ref = {
          originId: writer.originId,
          recordId: randomUUID(),
          revisionId: randomUUID(),
        };
      }
      const [clock] = await tx<
        { now: Date }[]
      >`select clock_timestamp() as now`;
      const revision = recordRevisionSchema.parse({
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
      if (!draft.base) {
        await tx`
            insert into records (origin_id, id, project_id, kind, current_revision_id)
            values (${ref.originId}, ${ref.recordId}, ${draft.projectId},
              ${draft.content.kind}, ${ref.revisionId})`;
      }
      await tx`
          insert into record_revisions (document, write_actor_id, write_operation_id)
          values (${tx.json(revision as postgres.JSONValue)},
            ${writer.contributor.actor.actorId}, ${draft.operationId})`;
      if (draft.base) {
        await tx`
            update records set current_revision_id = ${ref.revisionId}
            where origin_id = ${ref.originId} and id = ${ref.recordId}`;
      }
      for (const { relation, to } of sortedLinks) {
        await tx`
            insert into revision_links (
              from_origin_id, from_record_id, from_revision_id, relation,
              to_origin_id, to_record_id, to_revision_id,
              write_actor_id, write_operation_id
            ) values (
              ${ref.originId}, ${ref.recordId}, ${ref.revisionId}, ${relation},
              ${to.originId}, ${to.recordId}, ${to.revisionId},
              ${writer.contributor.actor.actorId}, ${draft.operationId}
            )`;
      }
      await tx`
          insert into project_changes (
            project_id, type, revision_origin_id, revision_id,
            write_actor_id, write_operation_id
          ) values (
            ${draft.projectId}, ${draft.base ? "record.revised" : "record.created"},
            ${ref.originId}, ${ref.revisionId},
            ${writer.contributor.actor.actorId}, ${draft.operationId}
          )`;
      await after(tx, writer, ref);
      return ref;
    },
    async load(tx, ref) {
      const [row] = await tx<{ document: unknown }[]>`
          select document from record_revisions
          where origin_id = ${ref.originId} and id = ${ref.revisionId}`;
      if (!row) throw new Error("Stored operation has no revision");
      return { revision: recordRevisionSchema.parse(row.document) };
    },
  });
  return { revision: result.revision, replayed };
}

// --- 10.01/10.03: reusable methods ---

export interface PublishMethodResult {
  revision: RecordRevision;
  card: MethodCard;
  citation: string;
}

export async function publishMethod(
  sql: postgres.Sql,
  input: PublishMethodInput,
): Promise<PublishMethodResult> {
  const { identity, ...rest } = input;
  const v = parse(publishMethodSchema, rest);
  const content: RecordContent = {
    kind: "method",
    title: v.title,
    body: v.body,
    details: {
      inputs: [v.inputShape],
      preserves: v.preservedProperties,
      assumptions: v.assumptions,
      failsWhen: v.failureConditions,
    },
  };
  const { revision } = await writeLedgeredRevision(
    sql,
    {
      actorId: v.actorId,
      ...(identity !== undefined && { identity }),
      operationId: v.operationId,
      command: "method.publish",
      requestExtra: {
        purpose: v.purpose,
        inputShape: v.inputShape,
        preservedProperties: v.preservedProperties,
        assumptions: v.assumptions,
        failureConditions: v.failureConditions,
        fieldNames: v.fieldNames,
      },
      projectId: v.projectId,
      content,
      visibility: v.visibility,
      reuseTerms: v.reuseTerms,
      provenance: v.provenance,
      links: v.links,
      ...(v.baseRecordId !== undefined &&
        v.baseRevisionId !== undefined && {
          base: { recordId: v.baseRecordId, baseRevisionId: v.baseRevisionId },
        }),
    },
    async (tx, writer, ref) => {
      await tx`
        insert into method_cards (
          origin_id, revision_id, project_id, purpose, input_shape,
          preserved_properties, assumptions, failure_conditions, field_names,
          write_actor_id, write_operation_id
        ) values (
          ${ref.originId}, ${ref.revisionId}, ${v.projectId}, ${v.purpose},
          ${v.inputShape}, ${v.preservedProperties}, ${v.assumptions},
          ${v.failureConditions}, ${v.fieldNames},
          ${writer.contributor.actor.actorId}, ${v.operationId}
        )`;
    },
  );
  const card = await loadMethodCard(
    sql,
    revision.ref.originId,
    revision.ref.revisionId,
  );
  if (!card) throw new Error("Method card was not stored");
  return {
    revision,
    card,
    citation: formatStableCitation(revision.ref, revision.content.title),
  };
}

export interface MethodDetail {
  revision: RecordRevision;
  card: MethodCard | null;
  citation: string;
  revisionCount: number;
  history: Array<{ ref: RevisionRef; createdAt: string }>;
  downstreamUses: RecordLink[];
  outgoingLinks: RecordLink[];
  transfers: MethodTransfer[];
}

export async function getMethodDetail(
  sql: postgres.Sql,
  input: z.input<typeof recordRefSchema>,
): Promise<MethodDetail | null> {
  const v = parse(recordRefSchema, input);
  const detail = await getRecord(sql, {
    viewerActorId: v.viewerActorId,
    recordId: v.recordId,
    ...(v.originId !== undefined && { originId: v.originId }),
  });
  if (detail?.revision.content.kind !== "method") return null;
  const { ref } = detail.revision;
  const card = await loadMethodCard(sql, ref.originId, ref.revisionId);
  const page = await listRecordRevisions(sql, {
    viewerActorId: v.viewerActorId,
    recordId: v.recordId,
    ...(v.originId !== undefined && { originId: v.originId }),
    limit: 100,
  });
  const transfers = await transact(sql, async (tx) => {
    const rows = await tx<TransferRow[]>`
      select t.id, t.project_id as "projectId",
        jsonb_build_object('originId', t.source_origin_id, 'recordId', s.record_id,
          'revisionId', t.source_revision_id) as "sourceRef",
        jsonb_build_object('originId', t.adapted_origin_id, 'recordId', a.record_id,
          'revisionId', t.adapted_revision_id) as "adaptedRef",
        t.source_field as "sourceField", t.target_field as "targetField",
        t.outcome, t.what_changed as "whatChanged",
        t.analogy_failure as "analogyFailure", t.achieved,
        t.write_actor_id as "writeActorId", t.write_operation_id as "writeOperationId",
        t.created_at as "createdAt"
      from method_transfers t
      join record_revisions s on s.origin_id = t.source_origin_id and s.id = t.source_revision_id
      join record_revisions a on a.origin_id = t.adapted_origin_id and a.id = t.adapted_revision_id
      where (s.origin_id = ${ref.originId} and s.record_id = ${ref.recordId})
         or (a.origin_id = ${ref.originId} and a.record_id = ${ref.recordId})
      order by t.created_at, t.id`;
    const kept: MethodTransfer[] = [];
    for (const row of rows) {
      const transfer: MethodTransfer = {
        ...row,
        createdAt: iso(row.createdAt) as string,
      };
      if (!(await canReadRevision(tx, v.viewerActorId, transfer.sourceRef)))
        continue;
      if (!(await canReadRevision(tx, v.viewerActorId, transfer.adaptedRef)))
        continue;
      kept.push(transfer);
    }
    return kept;
  });
  return {
    revision: detail.revision,
    card,
    citation: formatStableCitation(ref, detail.revision.content.title),
    revisionCount: detail.revisionCount,
    history: (page?.revisions ?? []).map(({ ref: r, createdAt }) => ({
      ref: r,
      createdAt,
    })),
    downstreamUses: downstreamOnly(detail.incomingLinks),
    outgoingLinks: detail.outgoingLinks,
    transfers,
  };
}

export interface MethodListItem {
  ref: RevisionRef;
  projectId: Id;
  title: string;
  visibility: Visibility;
  updatedAt: string;
  card: MethodCard | null;
  withdrawn: boolean;
  downstreamUseCount: number;
}

export async function listProjectMethods(
  sql: postgres.Sql,
  input: z.input<typeof listSchema>,
): Promise<MethodListItem[]> {
  const v = parse(listSchema, input);
  const summaries = await listProjectRecords(sql, {
    viewerActorId: v.viewerActorId,
    projectId: v.projectId,
    kind: "method",
    limit: 100,
  });
  const items: MethodListItem[] = [];
  for (const summary of summaries) {
    const card = await loadMethodCard(
      sql,
      summary.ref.originId,
      summary.ref.revisionId,
    );
    const detail = await getRecord(sql, {
      viewerActorId: v.viewerActorId,
      recordId: summary.ref.recordId,
      originId: summary.ref.originId,
    });
    items.push({
      ref: summary.ref,
      projectId: summary.projectId,
      title: summary.title,
      visibility: summary.visibility,
      updatedAt: summary.updatedAt,
      card,
      withdrawn: card !== null && card.withdrawnAt !== null,
      downstreamUseCount: detail
        ? downstreamOnly(detail.incomingLinks).length
        : 0,
    });
  }
  return items;
}

// --- 10.02/10.04/10.05/10.06: inert tools and forking ---

export interface PublishToolResult {
  revision: RecordRevision;
  manifest: ToolManifest;
  citation: string;
  executionPolicy: "inert_local_approval_required";
}

export async function publishTool(
  sql: postgres.Sql,
  input: PublishToolInput,
): Promise<PublishToolResult> {
  const v = parse(publishToolSchema, input);
  const details: Record<string, unknown> = { version: v.version };
  if (v.specification !== undefined) details.specification = v.specification;
  if (v.inputs !== undefined) details.inputs = v.inputs;
  if (v.outputs !== undefined) details.outputs = v.outputs;
  if (v.knownLimitations.length > 0) details.limitations = v.knownLimitations;
  details.check = v.runnableCheck;
  const content = recordRevisionSchema.shape.content.parse({
    kind: "tool",
    title: v.title,
    body: v.body,
    details,
  }) as RecordContent;
  const links = [...v.links];
  if (v.forkedFromRef) {
    const key = `inspired_by/${v.forkedFromRef.originId}/${v.forkedFromRef.revisionId}`;
    const exists = links.some(
      ({ relation, to }) =>
        `${relation}/${to.originId}/${to.revisionId}` === key,
    );
    if (!exists) links.push({ relation: "inspired_by", to: v.forkedFromRef });
  }
  const { revision } = await writeLedgeredRevision(
    sql,
    {
      actorId: v.actorId,
      operationId: v.operationId,
      command: "tool.publish",
      requestExtra: {
        version: v.version,
        sourceRef: v.sourceRef,
        dependencyVersions: v.dependencyVersions,
        expectedOutputs: v.expectedOutputs,
        requestedPermissions: v.requestedPermissions,
        knownLimitations: v.knownLimitations,
        workedExample: v.workedExample,
        runnableCheck: v.runnableCheck,
        ...(v.forkedFromRef && { forkedFromRef: v.forkedFromRef }),
      },
      projectId: v.projectId,
      content,
      visibility: v.visibility,
      reuseTerms: v.reuseTerms,
      provenance: v.provenance,
      links,
    },
    async (tx, writer, ref) => {
      await tx`
        insert into tool_manifests (
          origin_id, revision_id, project_id, version, source_ref,
          dependency_versions, expected_outputs, requested_permissions,
          known_limitations, worked_example, runnable_check, inert,
          forked_from_origin_id, forked_from_revision_id,
          write_actor_id, write_operation_id
        ) values (
          ${ref.originId}, ${ref.revisionId}, ${v.projectId}, ${v.version},
          ${v.sourceRef}, ${tx.json(v.dependencyVersions)}, ${v.expectedOutputs},
          ${v.requestedPermissions}, ${v.knownLimitations}, ${v.workedExample},
          ${v.runnableCheck}, true,
          ${v.forkedFromRef?.originId ?? null}, ${v.forkedFromRef?.revisionId ?? null},
          ${writer.contributor.actor.actorId}, ${v.operationId}
        )`;
    },
    v.forkedFromRef
      ? async (tx: Tx) => {
          const forkRef = v.forkedFromRef as RevisionRef;
          const [parent] = await tx<{ revisionId: Id }[]>`
            select revision_id as "revisionId" from tool_manifests
            where origin_id = ${forkRef.originId} and revision_id = ${forkRef.revisionId}`;
          if (!parent) {
            throw new CommandError("invalid_input", {
              issues: [
                { path: "forkedFromRef", message: "Fork target is not a tool" },
              ],
            });
          }
        }
      : undefined,
  );
  const manifest = await loadToolManifest(
    sql,
    revision.ref.originId,
    revision.ref.revisionId,
  );
  if (!manifest) throw new Error("Tool manifest was not stored");
  return {
    revision,
    manifest,
    citation: formatStableCitation(
      revision.ref,
      revision.content.title,
      manifest.version,
    ),
    executionPolicy: "inert_local_approval_required",
  };
}

export interface ToolDetail {
  revision: RecordRevision;
  manifest: ToolManifest | null;
  citation: string;
  forkParent: {
    ref: RevisionRef;
    projectId: Id;
    title: string;
    visibility: Visibility;
  } | null;
  forkComparison: (ToolComparison & { parentRef: RevisionRef }) | null;
  forks: Array<{ ref: RevisionRef; version: string; title: string }>;
  downstreamUses: RecordLink[];
  outgoingLinks: RecordLink[];
}

export async function getToolDetail(
  sql: postgres.Sql,
  input: z.input<typeof recordRefSchema>,
): Promise<ToolDetail | null> {
  const v = parse(recordRefSchema, input);
  const detail = await getRecord(sql, {
    viewerActorId: v.viewerActorId,
    recordId: v.recordId,
    ...(v.originId !== undefined && { originId: v.originId }),
  });
  if (detail?.revision.content.kind !== "tool") return null;
  const { ref } = detail.revision;
  const manifest = await loadToolManifest(sql, ref.originId, ref.revisionId);
  let forkParent: ToolDetail["forkParent"] = null;
  let forkComparison: ToolDetail["forkComparison"] = null;
  if (manifest?.forkedFromRef) {
    const parentRef = manifest.forkedFromRef;
    const parent = await getRevision(sql, {
      viewerActorId: v.viewerActorId,
      originId: parentRef.originId,
      recordId: parentRef.recordId,
      revisionId: parentRef.revisionId,
    });
    if (parent) {
      forkParent = {
        ref: parentRef,
        projectId: parent.revision.projectId,
        title: parent.revision.content.title,
        visibility: parent.revision.visibility,
      };
      const [left, right] = await Promise.all([
        loadToolSnapshot(sql, parentRef),
        loadToolSnapshot(sql, ref),
      ]);
      if (left && right) {
        forkComparison = { parentRef, ...compareToolVersions(left, right) };
      }
    }
  }
  const forks = await transact(sql, async (tx) => {
    const revisionIds = await tx<{ id: Id }[]>`
      select id from record_revisions
      where origin_id = ${ref.originId} and record_id = ${ref.recordId}`;
    const ids = revisionIds.map(({ id }) => id);
    if (ids.length === 0) return [];
    const rows = await tx<
      { document: unknown; version: string; ref: RevisionRef }[]
    >`
      select r.document, m.version,
        jsonb_build_object('originId', r.origin_id, 'recordId', r.record_id,
          'revisionId', r.id) as ref
      from tool_manifests m
      join record_revisions r on r.origin_id = m.origin_id and r.id = m.revision_id
      where m.forked_from_origin_id = ${ref.originId}
        and m.forked_from_revision_id = any(${ids}::uuid[])
      order by m.created_at, m.revision_id`;
    const kept: ToolDetail["forks"] = [];
    for (const row of rows) {
      if (!(await canReadRevision(tx, v.viewerActorId, row.ref))) continue;
      const revision = recordRevisionSchema.parse(row.document);
      kept.push({
        ref: row.ref,
        version: row.version,
        title: revision.content.title,
      });
    }
    return kept;
  });
  return {
    revision: detail.revision,
    manifest,
    citation: formatStableCitation(
      ref,
      detail.revision.content.title,
      manifest?.version,
    ),
    forkParent,
    forkComparison,
    forks,
    downstreamUses: downstreamOnly(detail.incomingLinks),
    outgoingLinks: detail.outgoingLinks,
  };
}

export async function compareTools(
  sql: postgres.Sql,
  input: z.input<typeof compareSchema>,
): Promise<ToolComparison> {
  const v = parse(compareSchema, input);
  return transact(sql, async (tx) => {
    for (const ref of [v.leftRef, v.rightRef]) {
      if (!(await canReadRevision(tx, v.viewerActorId, ref))) {
        throw new AccessError("not_found");
      }
    }
    const [left, right] = await Promise.all([
      loadToolSnapshot(tx, v.leftRef),
      loadToolSnapshot(tx, v.rightRef),
    ]);
    if (!left || !right) throw new AccessError("invalid_input");
    return compareToolVersions(left, right);
  });
}

// --- 10.07: cross-field transfers ---

export interface RecordTransferResult {
  revision: RecordRevision;
  transfer: MethodTransfer;
}

export async function recordMethodTransfer(
  sql: postgres.Sql,
  input: RecordMethodTransferInput,
): Promise<RecordTransferResult> {
  const { identity, ...rest } = input;
  const v = parse(transferSchema, rest);
  const adapted = v.outcome === "adapted";
  const content: RecordContent = adapted
    ? { kind: "method", title: v.adaptedTitle, body: v.adaptedBody }
    : {
        kind: "attempt",
        title: v.adaptedTitle,
        body: v.adaptedBody,
        details: {
          outcome: "failed",
          procedure: v.whatChanged,
          observations: [v.achieved],
        },
      };
  const transferId = randomUUID();
  const { revision } = await writeLedgeredRevision(
    sql,
    {
      actorId: v.actorId,
      ...(identity !== undefined && { identity }),
      operationId: v.operationId,
      command: "method.transfer",
      requestExtra: {
        sourceMethodRef: v.sourceMethodRef,
        sourceField: v.sourceField,
        targetField: v.targetField,
        outcome: v.outcome,
        whatChanged: v.whatChanged,
        analogyFailure: v.analogyFailure ?? null,
        achieved: v.achieved,
      },
      projectId: v.projectId,
      content,
      visibility: v.visibility,
      reuseTerms: v.reuseTerms,
      provenance: v.provenance,
      links: [
        {
          relation: adapted ? "inspired_by" : "contradicts",
          to: v.sourceMethodRef,
        },
      ],
    },
    async (tx, writer, ref) => {
      await tx`
        insert into method_transfers (
          id, project_id, source_origin_id, source_revision_id,
          adapted_origin_id, adapted_revision_id, source_field, target_field,
          outcome, what_changed, analogy_failure, achieved,
          write_actor_id, write_operation_id
        ) values (
          ${transferId}, ${v.projectId}, ${v.sourceMethodRef.originId},
          ${v.sourceMethodRef.revisionId}, ${ref.originId}, ${ref.revisionId},
          ${v.sourceField}, ${v.targetField}, ${v.outcome}, ${v.whatChanged},
          ${v.analogyFailure ?? null}, ${v.achieved},
          ${writer.contributor.actor.actorId}, ${v.operationId}
        )`;
    },
  );
  const [row] = await sql<TransferRow[]>`
    select t.id, t.project_id as "projectId",
      jsonb_build_object('originId', t.source_origin_id, 'recordId', s.record_id,
        'revisionId', t.source_revision_id) as "sourceRef",
      jsonb_build_object('originId', t.adapted_origin_id, 'recordId', a.record_id,
        'revisionId', t.adapted_revision_id) as "adaptedRef",
      t.source_field as "sourceField", t.target_field as "targetField",
      t.outcome, t.what_changed as "whatChanged",
      t.analogy_failure as "analogyFailure", t.achieved,
      t.write_actor_id as "writeActorId", t.write_operation_id as "writeOperationId",
      t.created_at as "createdAt"
    from method_transfers t
    join record_revisions s on s.origin_id = t.source_origin_id and s.id = t.source_revision_id
    join record_revisions a on a.origin_id = t.adapted_origin_id and a.id = t.adapted_revision_id
    where t.id = ${transferId}`;
  if (!row) throw new Error("Method transfer was not stored");
  return {
    revision,
    transfer: { ...row, createdAt: iso(row.createdAt) as string },
  };
}

// --- 10.08: defect withdrawal and downstream exposure ---

export interface WithdrawResult {
  ref: RevisionRef;
  kind: "method" | "tool";
  withdrawnAt: string | null;
  affectedRevisionRefs: RevisionRef[];
}

const revisionKeyOf = (ref: RevisionRef) =>
  `${ref.originId}/${ref.recordId}/${ref.revisionId}`;

export async function withdrawMethodOrTool(
  sql: postgres.Sql,
  input: WithdrawMethodOrToolInput,
): Promise<WithdrawResult> {
  const v = parse(withdrawSchema, input);
  const { result } = await runOperation<
    { kind: "method" | "tool"; recordId: Id; visibility: Visibility },
    { ref: RevisionRef; kind: "method" | "tool" },
    WithdrawResult
  >(sql, {
    identity: { type: "person", actorId: v.actorId },
    operationId: v.operationId,
    request: {
      command: "method_or_tool.withdraw",
      projectId: v.projectId,
      originId: v.originId,
      revisionId: v.revisionId,
      reason: v.reason,
    },
    async authorize(tx, writer) {
      const locked = await tx`
        select id from projects
        where id = ${v.projectId} and origin_id = ${writer.originId}
        for no key update`;
      if (locked.length === 0) throw new CommandError("access_denied");
      const [card] = await tx<{ projectId: Id }[]>`
        select project_id as "projectId" from method_cards
        where origin_id = ${v.originId} and revision_id = ${v.revisionId}`;
      const [manifest] = await tx<{ projectId: Id }[]>`
        select project_id as "projectId" from tool_manifests
        where origin_id = ${v.originId} and revision_id = ${v.revisionId}`;
      const kind = card ? "method" : manifest ? "tool" : null;
      const found = card ?? manifest;
      if (!kind || !found || found.projectId !== v.projectId) {
        throw new CommandError("access_denied");
      }
      const [revisionRow] = await tx<
        { recordId: Id; visibility: Visibility }[]
      >`
        select record_id as "recordId", visibility from record_revisions
        where origin_id = ${v.originId} and id = ${v.revisionId}`;
      if (!revisionRow) throw new CommandError("access_denied");
      const decision = await authorizeDbAction(tx, {
        actorId: v.actorId,
        action: "record.revise",
        projectId: v.projectId,
        recordVisibility: revisionRow.visibility,
      });
      if (!decision.allowed) throw new CommandError("access_denied");
      return {
        kind,
        recordId: revisionRow.recordId,
        visibility: revisionRow.visibility,
      };
    },
    async write(tx, _writer, scope) {
      const updated =
        scope.kind === "method"
          ? await tx<{ revisionId: Id }[]>`
              update method_cards
              set withdrawn_at = now(), withdrawal_reason = ${v.reason},
                write_actor_id = ${v.actorId}, write_operation_id = ${v.operationId}
              where origin_id = ${v.originId} and revision_id = ${v.revisionId}
                and withdrawn_at is null
              returning revision_id as "revisionId"`
          : await tx<{ revisionId: Id }[]>`
              update tool_manifests
              set withdrawn_at = now(), withdrawal_reason = ${v.reason},
                write_actor_id = ${v.actorId}, write_operation_id = ${v.operationId}
              where origin_id = ${v.originId} and revision_id = ${v.revisionId}
                and withdrawn_at is null
              returning revision_id as "revisionId"`;
      if (updated.length === 0) {
        throw new CommandError("invalid_input", {
          issues: [
            { path: "revisionId", message: "Revision is already withdrawn" },
          ],
        });
      }
      const ref: RevisionRef = {
        originId: v.originId,
        recordId: scope.recordId,
        revisionId: v.revisionId,
      };
      await tx`
        insert into project_changes (
          project_id, type, revision_origin_id, revision_id,
          write_actor_id, write_operation_id
        ) values (
          ${v.projectId}, 'record.withdrawn', ${ref.originId}, ${ref.revisionId},
          ${v.actorId}, ${v.operationId}
        )`;
      await tx`
        insert into audit_events (id, actor_id, operation_id, project_id, action)
        values (${randomUUID()}, ${v.actorId}, ${v.operationId}, ${v.projectId},
          ${scope.kind === "method" ? "method.withdrawn" : "tool.withdrawn"})`;
      return { ref, kind: scope.kind };
    },
    async load(tx, receipt) {
      const links = await tx<
        Array<
          RevisionRef & { toOriginId: Id; toRecordId: Id; toRevisionId: Id }
        >
      >`
        select from_origin_id as "originId", from_record_id as "recordId",
          from_revision_id as "revisionId",
          to_origin_id as "toOriginId", to_record_id as "toRecordId",
          to_revision_id as "toRevisionId"
        from revision_links where relation = 'depends_on'`;
      const dependents = new Map<string, RevisionRef[]>();
      for (const link of links) {
        const key = revisionKeyOf({
          originId: link.toOriginId,
          recordId: link.toRecordId,
          revisionId: link.toRevisionId,
        });
        const from: RevisionRef = {
          originId: link.originId,
          recordId: link.recordId,
          revisionId: link.revisionId,
        };
        dependents.set(key, [...(dependents.get(key) ?? []), from]);
      }
      const seen = new Set([revisionKeyOf(receipt.ref)]);
      const affected: RevisionRef[] = [];
      const queue = [receipt.ref];
      for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
        for (const next of dependents.get(revisionKeyOf(ref)) ?? []) {
          const key = revisionKeyOf(next);
          if (seen.has(key)) continue;
          seen.add(key);
          affected.push(next);
          queue.push(next);
        }
      }
      affected.sort((a, b) => {
        const ka = revisionKeyOf(a);
        const kb = revisionKeyOf(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const stored =
        receipt.kind === "method"
          ? await loadMethodCard(
              tx,
              receipt.ref.originId,
              receipt.ref.revisionId,
            )
          : await loadToolManifest(
              tx,
              receipt.ref.originId,
              receipt.ref.revisionId,
            );
      return {
        ref: receipt.ref,
        kind: receipt.kind,
        withdrawnAt: stored?.withdrawnAt ?? null,
        affectedRevisionRefs: affected,
      };
    },
  });
  return result;
}

export type { MethodCard, MethodTransfer, ToolManifest };
