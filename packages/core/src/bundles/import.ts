import { createReadStream } from "node:fs";
import { join } from "node:path";
import {
  type BundleImportOutcome,
  bundleImportOutcomeSchema,
  type Id,
  idSchema,
  type RecordKind,
  type RecordRevision,
  type RevisionRef,
} from "@furtherwork/contracts";
import { runOperation } from "@furtherwork/db/operations";
import type postgres from "postgres";
import { z } from "zod";
import { rebuildDerivedConclusionStatuses } from "../corrections/service";
import { rebuildSearchIndex } from "../search/service";
import type { AttachmentStore } from "../storage";
import {
  type BundleAttachmentClaim,
  BundleError,
  type BundlePolicy,
  bundleAttachmentPath,
  bundleRevisionPath,
  canonicalDigest,
  type LoadedBundle,
  loadBundleDirectory,
} from "./validate";

/**
 * What import decided to do with one revision.
 * - `new`: not present here; it will be inserted.
 * - `identical`: the same revision with the same content is already stored.
 * - `divergent`: this ID is stored with other content; it is never overwritten.
 * - `missing_dependency`: a parent is neither in the bundle nor stored here.
 * - `unsupported`: this server cannot store it (kind or project mismatch).
 */
export type BundleImportClassification =
  | "new"
  | "identical"
  | "divergent"
  | "missing_dependency"
  | "unsupported";

const CLASSIFICATIONS: readonly BundleImportClassification[] = [
  "new",
  "identical",
  "divergent",
  "missing_dependency",
  "unsupported",
];

export interface BundleRevisionPlan {
  ref: RevisionRef;
  path: string;
  kind: RecordKind;
  classification: BundleImportClassification;
  incomingSha256: string;
  localSha256: string | null;
  /** The first parent that cannot be resolved, when there is one. */
  missingParent: RevisionRef | null;
  localHeadRevisionId: Id | null;
  isBundleHead: boolean;
}

export interface BundleReviewClaimCounts {
  reviews: number;
  reports: number;
  dissents: number;
  decisions: number;
  conclusions: number;
  /** Review claims are source material only; none become local decisions. */
  adopted: 0;
}

export interface BundleImportPlan {
  bundleDir: string;
  bundleId: Id;
  projectId: Id;
  projectOriginId: Id;
  projectTitle: string;
  projectVisibility: "public" | "private";
  /** `create` when this server has no project with the bundle's ID yet. */
  projectAction: "create" | "use";
  revisions: BundleRevisionPlan[];
  counts: Record<BundleImportClassification, number>;
  links: { inBundle: number; importable: number };
  attachments: { count: number; totalBytes: number };
  reviewClaims: BundleReviewClaimCounts;
  /** True when a visible item depends on something the bundle left out. */
  unresolvedOmissions: boolean;
  /** Proof that a dry run would create no local identity or rights. */
  roleTransfer: {
    memberships: 0;
    agentGrants: 0;
    localAccounts: 0;
    sessions: 0;
    invitations: 0;
    approvals: 0;
  };
}

export interface DryRunImportInput {
  actorId: Id;
  bundleDir: string;
  /** Optional confirmation of the bundle's own project ID. */
  targetProjectId?: Id;
}

export interface ImportProjectBundleInput extends DryRunImportInput {
  operationId: Id;
  /** Runs after the import commits, for derived indexes and notifications. */
  onAfterCommit?: (context: PostImportedBundle) => Promise<void>;
}

export interface PostImportedBundle {
  projectId: Id;
  importedRevisions: RevisionRef[];
  replayed: boolean;
}

export interface ImportedDivergence {
  originId: Id;
  recordId: Id;
  localHeadId: Id;
  importedHeadId: Id;
}

export interface ImportProjectBundleResult {
  bundleId: Id;
  projectId: Id;
  projectCreated: boolean;
  imported: RevisionRef[];
  skipped: RevisionRef[];
  missingDependency: RevisionRef[];
  divergent: ImportedDivergence[];
  linksImported: number;
  attachments: { sha256: string; sizeBytes: number }[];
  unresolvedOmissions: boolean;
  reviewClaims: BundleReviewClaimCounts;
  replayed: boolean;
}

/**
 * A policy for a project created by an import whose origin sent none. It says
 * plainly that nothing was reviewed, so silence never reads as approval.
 */
export const IMPORT_DEFAULT_POLICY: BundlePolicy = {
  participationRules:
    "Imported bundle carried no participation rules. Review them before inviting contributors.",
  permittedTools: [],
  evidenceCriteria:
    "Imported bundle carried no evidence criteria. Review them before reviewing work.",
  minIndependentReviewers: 1,
  requireHumanDecision: true,
};

const dryRunInputSchema = z.strictObject({
  actorId: idSchema,
  bundleDir: z.string().min(1).max(4_096),
  targetProjectId: idSchema.optional(),
});
const importInputSchema = dryRunInputSchema.extend({
  operationId: idSchema,
  onAfterCommit: z
    .custom<(context: PostImportedBundle) => Promise<void>>(
      (value) => typeof value === "function",
    )
    .optional(),
});

const revisionKey = ({ originId, recordId, revisionId }: RevisionRef) =>
  `${originId}/${recordId}/${revisionId}`;
const recordKey = (ref: RevisionRef) => `${ref.originId}/${ref.recordId}`;

interface LocalFacts {
  installationId: Id;
  project: { exists: boolean; originId: Id | null; owned: boolean };
  /** Digests of stored revisions of interest, by origin/record/revision. */
  revisions: Map<string, string>;
  /** Stored records of interest, by origin/record. */
  records: Map<string, { projectId: Id; kind: string; headId: Id }>;
}

interface BundlePlan {
  projectId: Id;
  projectCreated: boolean;
  /** Bundle revisions to insert, parents before children. */
  ordered: RecordRevision[];
  plans: BundleRevisionPlan[];
  /** Keys of revisions that will be readable here once the import commits. */
  present: Set<string>;
  /** Revisions of the bundle that will be readable here after this import. */
  readable: (ref: RevisionRef) => boolean;
  attachments: BundleAttachmentClaim[];
  /** Leaves to promote, one per record, when they descend from the local head. */
  heads: RevisionRef[];
  links: number;
}

async function loadLocalFacts(
  q: postgres.ISql,
  bundle: LoadedBundle,
  actorId: Id,
): Promise<LocalFacts> {
  const [installation] = await q<{ id: Id }[]>`select id from installation`;
  if (!installation) throw new Error("Installation is not initialized");
  const [project] = await q<{ originId: Id }[]>`
    select origin_id as "originId" from projects
    where id = ${bundle.project.projectId}`;
  const [membership] = await q<{ role: string }[]>`
    select role from memberships
    where project_id = ${bundle.project.projectId} and actor_id = ${actorId}`;
  const revisionIds = bundle.revisions.map(({ ref }) => ref.revisionId);
  const stored =
    revisionIds.length === 0
      ? []
      : await q<{ document: unknown }[]>`
          select document from record_revisions
          where id = any(${revisionIds}::uuid[])`;
  const revisions = new Map<string, string>();
  for (const { document } of stored) {
    const parsed = document as RecordRevision;
    if (parsed?.ref === undefined) continue;
    revisions.set(revisionKey(parsed.ref), canonicalDigest(parsed));
  }
  const recordIds = [
    ...new Set(bundle.revisions.map(({ ref }) => ref.recordId)),
  ];
  const recordRows =
    recordIds.length === 0
      ? []
      : await q<
          { originId: Id; id: Id; projectId: Id; kind: string; headId: Id }[]
        >`select origin_id as "originId", id, project_id as "projectId", kind,
            current_revision_id as "headId"
          from records where id = any(${recordIds}::uuid[])`;
  const records = new Map<
    string,
    { projectId: Id; kind: string; headId: Id }
  >();
  for (const row of recordRows)
    records.set(`${row.originId}/${row.id}`, {
      projectId: row.projectId,
      kind: row.kind,
      headId: row.headId,
    });
  return {
    installationId: installation.id,
    project: {
      exists: project !== undefined,
      originId: project?.originId ?? null,
      owned: membership?.role === "owner",
    },
    revisions,
    records,
  };
}

/** Decides, without writing, what each revision of the bundle would do. */
function classifyRevisions(
  bundle: LoadedBundle,
  facts: LocalFacts,
): BundleRevisionPlan[] {
  const entrySha = new Map(
    bundle.manifest.entries.map((entry) => [entry.path, entry.sha256]),
  );
  const documents = new Map<string, RecordRevision>(
    bundle.revisions.map((revision) => [revisionKey(revision.ref), revision]),
  );
  const referencedAsParent = new Set<string>();
  for (const revision of bundle.revisions)
    for (const parent of revision.parents)
      referencedAsParent.add(revisionKey(parent));

  const decided = new Map<string, BundleRevisionPlan>();
  const visiting = new Set<string>();

  const decide = (revision: RecordRevision): BundleRevisionPlan => {
    const key = revisionKey(revision.ref);
    const memo = decided.get(key);
    if (memo) return memo;
    if (visiting.has(key)) throw new BundleError("invalid_bundle");
    visiting.add(key);
    const stored = facts.revisions.get(key) ?? null;
    const record = facts.records.get(recordKey(revision.ref));
    const path = bundleRevisionPath(
      revision.ref.originId,
      revision.ref.revisionId,
    );
    const plan: BundleRevisionPlan = {
      ref: revision.ref,
      path,
      kind: revision.content.kind,
      classification: "new",
      incomingSha256: entrySha.get(path) ?? canonicalDigest(revision),
      localSha256: stored,
      missingParent: null,
      localHeadRevisionId: record?.headId ?? null,
      isBundleHead: !referencedAsParent.has(key),
    };
    if (stored !== null) {
      plan.classification =
        stored === plan.incomingSha256 ? "identical" : "divergent";
    } else if (record && record.projectId !== bundle.project.projectId) {
      plan.classification = "unsupported";
    } else if (record && record.kind !== revision.content.kind) {
      plan.classification = "unsupported";
    } else if (revision.ref.originId === facts.installationId) {
      // Only this server's own writes may carry its origin and operation ID.
      plan.classification = "unsupported";
    } else {
      for (const parent of revision.parents) {
        const parentKey = revisionKey(parent);
        const child = documents.get(parentKey);
        const parentPlan = child ? decide(child) : null;
        if (!parentPlan) {
          plan.classification = "missing_dependency";
          plan.missingParent = parent;
          break;
        }
        if (parentPlan.classification === "missing_dependency") {
          plan.classification = "missing_dependency";
          plan.missingParent = parentPlan.missingParent ?? parent;
          break;
        }
        if (parentPlan.classification === "unsupported") {
          plan.classification = "unsupported";
          break;
        }
      }
    }
    visiting.delete(key);
    decided.set(key, plan);
    return plan;
  };

  return bundle.revisions.map(decide);
}

/** Parents before children, so each insert can see the rows it references. */
function insertionOrder(
  revisions: RecordRevision[],
  insertable: Set<string>,
): RecordRevision[] {
  const byKey = new Map(
    revisions.map((revision) => [revisionKey(revision.ref), revision]),
  );
  const ordered: RecordRevision[] = [];
  const done = new Set<string>();
  const place = (revision: RecordRevision): void => {
    const key = revisionKey(revision.ref);
    if (done.has(key)) return;
    done.add(key);
    for (const parent of revision.parents) {
      const found = byKey.get(revisionKey(parent));
      if (found && insertable.has(revisionKey(found.ref))) place(found);
    }
    if (insertable.has(key)) ordered.push(revision);
  };
  for (const revision of revisions) place(revision);
  return ordered;
}

async function planImport(
  q: postgres.ISql,
  bundle: LoadedBundle,
  actorId: Id,
): Promise<BundlePlan> {
  const facts = await loadLocalFacts(q, bundle, actorId);
  if (
    facts.project.exists &&
    facts.project.originId !== bundle.project.originId
  )
    throw new BundleError("project_mismatch");
  if (facts.project.exists && !facts.project.owned)
    throw new BundleError("project_not_owned");

  const plans = classifyRevisions(bundle, facts);
  const insertable = new Set(
    plans
      .filter(({ classification }) => classification === "new")
      .map(({ ref }) => revisionKey(ref)),
  );
  const insertableEnds = new Set(
    plans
      .filter(({ classification }) => classification === "new")
      .map(({ ref }) => `${ref.originId}/${ref.revisionId}`),
  );
  const present = new Set(
    plans
      .filter(({ classification }) => classification !== "missing_dependency")
      .map(({ ref }) => revisionKey(ref)),
  );
  const links = bundle.links.filter(
    (link) =>
      present.has(revisionKey(link.from)) && present.has(revisionKey(link.to)),
  );
  const heads = plans
    .filter(
      ({ classification, isBundleHead }) =>
        isBundleHead && classification === "new",
    )
    .map(({ ref }) => ref)
    .toSorted((a, b) => (revisionKey(a) < revisionKey(b) ? -1 : 1));
  return {
    projectId: bundle.project.projectId,
    projectCreated: !facts.project.exists,
    ordered: insertionOrder(bundle.revisions, insertable),
    plans,
    present,
    readable: (ref) => present.has(revisionKey(ref)),
    attachments: bundle.attachments.filter((claim) =>
      insertableEnds.has(`${claim.originId}/${claim.revisionId}`),
    ),
    heads,
    links: links.length,
  };
}

function toPlan(bundle: LoadedBundle, plan: BundlePlan): BundleImportPlan {
  const counts = Object.fromEntries(
    CLASSIFICATIONS.map((classification) => [classification, 0]),
  ) as Record<BundleImportClassification, number>;
  for (const { classification } of plan.plans)
    counts[classification] = (counts[classification] ?? 0) + 1;
  return {
    bundleDir: bundle.bundleDir,
    bundleId: bundle.manifest.bundleId,
    projectId: plan.projectId,
    projectOriginId: bundle.project.originId,
    projectTitle: bundle.project.title,
    projectVisibility: bundle.project.visibility,
    projectAction: plan.projectCreated ? "create" : "use",
    revisions: plan.plans,
    counts,
    links: { inBundle: bundle.links.length, importable: plan.links },
    attachments: {
      count: plan.attachments.length,
      totalBytes: plan.attachments.reduce(
        (sum, { sizeBytes }) => sum + sizeBytes,
        0,
      ),
    },
    reviewClaims: reviewClaimCounts(bundle),
    unresolvedOmissions: bundle.manifest.omissions.length > 0,
    roleTransfer: {
      memberships: 0,
      agentGrants: 0,
      localAccounts: 0,
      sessions: 0,
      invitations: 0,
      approvals: 0,
    },
  };
}

function reviewClaimCounts(bundle: LoadedBundle): BundleReviewClaimCounts {
  return {
    reviews: bundle.reviews.reviews.length,
    reports: bundle.reviews.reports.length,
    dissents: bundle.reviews.dissents.length,
    decisions: bundle.reviews.decisions.length,
    conclusions: bundle.reviews.conclusions.length,
    adopted: 0,
  };
}

async function readBundle(bundleDir: string): Promise<LoadedBundle> {
  const loaded = await loadBundleDirectory(bundleDir);
  if (!loaded.ok) throw new BundleError("invalid_bundle");
  return loaded.bundle;
}

/** A bundle's project is the project it names; nothing else can host it. */
function confirmTarget(
  bundle: LoadedBundle,
  targetProjectId: Id | undefined,
): void {
  if (
    targetProjectId !== undefined &&
    targetProjectId !== bundle.project.projectId
  )
    throw new BundleError("project_mismatch");
}

/**
 * Reads the bundle and the target database, and reports what an import would
 * do. It writes nothing: no rows, no files, no indexes.
 */
export async function dryRunImportBundle(
  sql: postgres.Sql,
  input: DryRunImportInput,
): Promise<BundleImportPlan> {
  const parsed = dryRunInputSchema.safeParse(input);
  if (!parsed.success) throw new BundleError("invalid_input");
  const { actorId, bundleDir, targetProjectId } = parsed.data;
  const [actor] = await sql<
    { kind: string; suspended: boolean }[]
  >`select kind, suspended_at is not null as suspended from actors
    where id = ${actorId}`;
  if (actor?.kind !== "human" || actor.suspended)
    throw new BundleError("access_denied");
  const bundle = await readBundle(bundleDir);
  confirmTarget(bundle, targetProjectId);
  return toPlan(bundle, await planImport(sql, bundle, actorId));
}

/** Puts the bundle's visible files into the store before the transaction runs. */
async function stageAttachments(
  store: AttachmentStore,
  bundle: LoadedBundle,
  claims: BundleAttachmentClaim[],
): Promise<void> {
  for (const { sha256, sizeBytes } of claims) {
    const known = await store.stat(sha256);
    if (known?.byteLength === sizeBytes) continue;
    const path = join(
      bundle.bundleDir,
      ...bundleAttachmentPath(sha256).split("/"),
    );
    try {
      await store.put(createReadStream(path), {
        expectedDigest: sha256,
        maxBytes: sizeBytes,
      });
    } catch {
      // put() discards its own stage; a published object is content-addressed.
      throw new BundleError("integrity_mismatch");
    }
  }
}

type ImportReceipt = {
  projectId: Id;
  projectCreated: boolean;
  imported: RevisionRef[];
  skipped: RevisionRef[];
  missingDependency: RevisionRef[];
  divergent: ImportedDivergence[];
  linksImported: number;
  attachments: { sha256: string; sizeBytes: number }[];
};

/**
 * Imports a project bundle into this server as a foreign project.
 *
 * Record, revision, and origin IDs stay as the origin issued them, so two
 * servers can hold the same history without colliding. Import never creates
 * accounts, sessions, invitations, agent grants, or other servers' memberships,
 * and it never stores a review or conclusion as locally approved: review
 * material travels as claims and is left to this server's own people.
 *
 * A repeat import of the same bundle is a no-op: identical revisions are
 * skipped. When a record already exists here with a different head, the
 * imported revisions join it as their own branch and the local head is kept, so
 * neither history is lost.
 */
export async function importProjectBundle(
  sql: postgres.Sql,
  store: AttachmentStore,
  input: ImportProjectBundleInput,
): Promise<ImportProjectBundleResult> {
  const parsed = importInputSchema.safeParse(input);
  if (!parsed.success) throw new BundleError("invalid_input");
  const { actorId, operationId, bundleDir, targetProjectId, onAfterCommit } =
    parsed.data;
  const bundle = await readBundle(bundleDir);
  confirmTarget(bundle, targetProjectId);
  const preview = await planImport(sql, bundle, actorId);
  await stageAttachments(store, bundle, preview.attachments);

  const { result, replayed } = await runOperation<
    BundlePlan,
    ImportReceipt,
    Omit<ImportProjectBundleResult, "replayed">
  >(sql, {
    identity: { type: "person", actorId },
    operationId,
    request: {
      command: "bundle.import",
      bundleId: bundle.manifest.bundleId,
      projectId: bundle.project.projectId,
    },
    // Reads the plan and enforces ownership; a new project is the importer's own.
    authorize: (tx) => planImport(tx, bundle, actorId),
    async write(tx, writer, plan) {
      const facts = await loadLocalFacts(tx, bundle, actorId);
      const { projectId } = plan;
      const policy = bundle.project.policy ?? IMPORT_DEFAULT_POLICY;
      if (plan.projectCreated) {
        await tx`insert into projects
          (id, origin_id, title, visibility, write_actor_id, write_operation_id)
          values (${projectId}, ${bundle.project.originId},
            ${bundle.project.title}, ${bundle.project.visibility},
            ${writer.contributor.actor.actorId}, ${operationId})`;
        await tx`insert into project_policies
          (project_id, participation_rules, permitted_tools, evidence_criteria,
            min_independent_reviewers, require_human_decision,
            write_actor_id, write_operation_id)
          values (${projectId}, ${policy.participationRules},
            ${policy.permittedTools}, ${policy.evidenceCriteria},
            ${policy.minIndependentReviewers}, ${policy.requireHumanDecision},
            ${writer.contributor.actor.actorId}, ${operationId})`;
        await tx`insert into memberships (project_id, actor_id, role)
          values (${projectId}, ${actorId}, 'owner')`;
      }

      const imported: RevisionRef[] = [];
      for (const revision of plan.ordered) {
        const { ref } = revision;
        const record = facts.records.get(recordKey(ref));
        if (!record) {
          await tx`insert into records
            (origin_id, id, project_id, kind, current_revision_id)
            values (${ref.originId}, ${ref.recordId}, ${projectId},
              ${revision.content.kind}, ${ref.revisionId})
            on conflict (origin_id, id) do nothing`;
        }
        await tx`insert into record_revisions
          (document, write_actor_id, write_operation_id)
          values (${tx.json(revision as unknown as postgres.JSONValue)},
            ${actorId}, ${operationId})`;
        await tx`insert into project_changes
          (project_id, type, revision_origin_id, revision_id,
            write_actor_id, write_operation_id)
          values (${projectId}, 'record.imported', ${ref.originId},
            ${ref.revisionId}, ${actorId}, ${operationId})`;
        imported.push(ref);
      }

      let linksImported = 0;
      for (const link of bundle.links) {
        if (!plan.readable(link.from) || !plan.readable(link.to)) continue;
        const added = await tx`
          insert into revision_links (
            from_origin_id, from_record_id, from_revision_id, relation,
            to_origin_id, to_record_id, to_revision_id,
            write_actor_id, write_operation_id)
          values (${link.from.originId}, ${link.from.recordId},
            ${link.from.revisionId}, ${link.relation}, ${link.to.originId},
            ${link.to.recordId}, ${link.to.revisionId},
            ${actorId}, ${operationId})
          on conflict do nothing
          returning relation`;
        linksImported += added.length;
      }

      const attachments: { sha256: string; sizeBytes: number }[] = [];
      for (const claim of plan.attachments) {
        await tx`insert into assets (sha256, size_bytes)
          values (${claim.sha256}, ${claim.sizeBytes})
          on conflict (sha256) do nothing`;
        const [asset] = await tx<{ sizeBytes: number }[]>`
          select size_bytes::float8 as "sizeBytes" from assets
          where sha256 = ${claim.sha256} for key share`;
        if (!asset || asset.sizeBytes !== claim.sizeBytes)
          throw new BundleError("integrity_mismatch");
        await tx`insert into revision_assets
          (origin_id, revision_id, name, sha256, media_type)
          values (${claim.originId}, ${claim.revisionId}, ${claim.name},
            ${claim.sha256}, ${claim.mediaType})
          on conflict do nothing`;
        attachments.push({ sha256: claim.sha256, sizeBytes: claim.sizeBytes });
      }

      const divergent: ImportedDivergence[] = [];
      for (const head of plan.heads) {
        const record = facts.records.get(recordKey(head));
        if (!record) {
          await tx`update records set current_revision_id = ${head.revisionId}
            where origin_id = ${head.originId} and id = ${head.recordId}
              and current_revision_id <> ${head.revisionId}`;
          continue;
        }
        const [local] = await tx<{ descends: boolean }[]>`
          select revision_descends_from(${head.originId}, ${head.revisionId},
            ${head.originId}, ${record.headId}) as descends`;
        if (local?.descends !== true) {
          divergent.push({
            originId: head.originId,
            recordId: head.recordId,
            localHeadId: record.headId,
            importedHeadId: head.revisionId,
          });
          continue;
        }
        await tx`update records set current_revision_id = ${head.revisionId}
          where origin_id = ${head.originId} and id = ${head.recordId}
            and current_revision_id <> ${head.revisionId}`;
      }

      return {
        projectId,
        projectCreated: plan.projectCreated,
        imported,
        skipped: plan.plans
          .filter(({ classification }) => classification === "identical")
          .map(({ ref }) => ref),
        missingDependency: plan.plans
          .filter(
            ({ classification }) => classification === "missing_dependency",
          )
          .map(({ ref }) => ref),
        divergent,
        linksImported,
        attachments,
      };
    },
    async load(_tx, receipt) {
      return {
        bundleId: bundle.manifest.bundleId,
        projectId: receipt.projectId,
        projectCreated: receipt.projectCreated,
        imported: receipt.imported,
        skipped: receipt.skipped,
        missingDependency: receipt.missingDependency,
        divergent: receipt.divergent,
        linksImported: receipt.linksImported,
        attachments: receipt.attachments,
        unresolvedOmissions: bundle.manifest.omissions.length > 0,
        reviewClaims: reviewClaimCounts(bundle),
      };
    },
  });

  await rebuildDerivedConclusionStatuses(sql, result.projectId);
  await rebuildSearchIndex(sql, result.projectId);
  if (onAfterCommit)
    await onAfterCommit({
      projectId: result.projectId,
      importedRevisions: result.imported,
      replayed,
    });
  return { ...result, replayed };
}

/** The contract's per-path shape, for callers that need the wire format. */
export function toImportOutcome(plan: BundleRevisionPlan): BundleImportOutcome {
  const { classification, incomingSha256, localSha256 } = plan;
  if (classification === "new")
    return bundleImportOutcomeSchema.parse({
      path: plan.path,
      status: "new",
      incomingSha256,
    });
  if (classification === "identical" && localSha256 !== null)
    return bundleImportOutcomeSchema.parse({
      path: plan.path,
      status: "identical",
      incomingSha256,
      localSha256,
    });
  if (classification === "divergent" && localSha256 !== null)
    return bundleImportOutcomeSchema.parse({
      path: plan.path,
      status: "divergent",
      incomingSha256,
      localSha256,
    });
  if (classification === "missing_dependency")
    return bundleImportOutcomeSchema.parse({
      path: plan.path,
      status: "missing",
      reasonCode: "missing_from_bundle",
    });
  return bundleImportOutcomeSchema.parse({
    path: plan.path,
    status: "unsupported",
    incomingSha256,
    reasonCode: "unknown_content_kind",
  });
}
