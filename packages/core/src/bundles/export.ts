import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type BundleEntry,
  type BundleEntryContentKind,
  type BundleManifest,
  idSchema,
  MAX_BUNDLE_ENTRIES,
  MAX_BUNDLE_TOTAL_BYTES,
  type RevisionLink,
  type RevisionRef,
  recordRevisionSchema,
} from "@furtherwork/contracts";
import type postgres from "postgres";
import { z } from "zod";
import { authorizeDbAction } from "../access/authorize";
import type { AttachmentStore } from "../storage";
import {
  BUNDLE_ATTACHMENTS_FILE,
  BUNDLE_INTEGRITY_FILE,
  BUNDLE_LINKS_FILE,
  BUNDLE_PROJECT_FILE,
  BUNDLE_REVIEWS_FILE,
  type BundleActorClaim,
  type BundleAttachmentClaim,
  type BundleConclusionClaim,
  BundleError,
  type BundlePolicy,
  type BundleProjectFile,
  type BundleReviewClaim,
  type BundleReviewDecisionClaim,
  type BundleReviewReportClaim,
  type BundleReviewsFile,
  type BundleValidationSummary,
  bundleAttachmentPath,
  bundleRevisionPath,
  canonicalJson,
  sha256Hex,
} from "./validate";

const exportInputSchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  projectId: idSchema,
  outputDir: z.string().min(1).max(4_096),
  maxBytes: z.int().min(1).max(MAX_BUNDLE_TOTAL_BYTES).optional(),
});

export interface ExportProjectBundleInput {
  viewerActorId: string | null;
  projectId: string;
  outputDir: string;
  /** Caps the whole bundle; never above the portability limit. */
  maxBytes?: number;
}

export interface ExportProjectBundleResult {
  bundleDir: string;
  manifest: BundleManifest;
  summary: BundleValidationSummary;
  /** File integrity, stated so nobody reads the hashes as a trust claim. */
  integrityNote: string;
}

/**
 * The note every bundle carries: hashes prove the files are the bytes the
 * sender shipped, not that the sender, the claims, or the reviews are trusted.
 */
export function bundleIntegrityNote(originId: string): string {
  return [
    "This bundle is a portable export of research work.",
    `Files are self-verifying: manifest.json lists each file's size and SHA-256.`,
    "Matching hashes prove only that the bytes arrived unchanged.",
    "They say nothing about who wrote the work, whether a review happened,",
    "or whether any claim is true. Importing a bundle never grants local",
    "rights: it creates no accounts, sessions, memberships, or agent grants.",
    `Authorship claims name installation ${originId} and the actor IDs it used.`,
    "A visible item that lost an unreadable dependency is marked once, without",
    "naming the excluded item or counting private ones.",
  ].join("\n");
}

interface ProjectRow {
  id: string;
  originId: string;
  title: string;
  visibility: "public" | "private";
  createdAt: Date;
  participationRules: string | null;
  permittedTools: string[] | null;
  evidenceCriteria: string | null;
  minIndependentReviewers: number | null;
  requireHumanDecision: boolean | null;
}

interface RevisionRow {
  document: unknown;
}

interface LinkRow {
  relation: RevisionLink["relation"];
  fromOriginId: string;
  fromRecordId: string;
  fromRevisionId: string;
  toOriginId: string;
  toRecordId: string;
  toRevisionId: string;
}

interface AttachmentRow {
  originId: string;
  revisionId: string;
  name: string;
  sha256: string;
  mediaType: string;
  sizeBytes: number;
}

interface ReviewRow {
  id: string;
  subjectOriginId: string;
  subjectRevisionId: string;
  state: BundleReviewClaim["state"];
  authorId: string;
  authorKind: "human" | "agent";
  assignedReviewerId: string | null;
  reviewerId: string | null;
  createdAt: Date;
}

interface ReviewReportRow {
  id: string;
  reviewId: string;
  subjectOriginId: string;
  subjectRevisionId: string;
  claimText: string;
  testMethod: string;
  inputsText: string;
  resultText: string;
  scopeText: string;
  uncertaintyText: string;
  checkOutcome: BundleReviewReportClaim["checkOutcome"];
  addressesQuestion: BundleReviewReportClaim["addressesQuestion"];
  reviewerActorId: string;
  createdAt: Date;
}

interface DissentRow {
  id: string;
  reviewId: string;
  subjectOriginId: string;
  subjectRevisionId: string;
  actorId: string;
  actorKind: "human" | "agent";
  status: "open" | "resolved";
  resolvedByActorId: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

interface DecisionRow {
  id: string;
  reviewId: string;
  subjectOriginId: string;
  subjectRevisionId: string;
  action: BundleReviewDecisionClaim["action"];
  actorId: string;
  actorKind: "human" | "agent";
  actorRole: BundleReviewDecisionClaim["actorRole"];
  dissentId: string | null;
  note: string | null;
  createdAt: Date;
}

interface ConclusionRow {
  id: string;
  subjectOriginId: string;
  subjectRevisionId: string;
  questionOriginId: string | null;
  questionRevisionId: string | null;
  state: BundleConclusionClaim["state"];
  authorId: string;
  authorKind: "human" | "agent";
  acceptedReviewId: string | null;
  createdAt: Date;
}

const revisionKey = ({ originId, recordId, revisionId }: RevisionRef) =>
  `${originId}/${recordId}/${revisionId}`;
const endKey = (originId: string, revisionId: string) =>
  `${originId}/${revisionId}`;

/** Counts entries and bytes, and writes each file only once. */
function bundleWriter(root: string, maxBytes: number) {
  const entries: BundleEntry[] = [];
  let totalBytes = 0;
  const admit = (_path: string, sizeBytes: number): void => {
    if (entries.length + 1 > MAX_BUNDLE_ENTRIES)
      throw new BundleError("size_limit_exceeded");
    if (totalBytes + sizeBytes > maxBytes)
      throw new BundleError("size_limit_exceeded");
  };
  const record = (
    path: string,
    sizeBytes: number,
    sha256: string,
    contentKind: BundleEntryContentKind,
  ): void => {
    entries.push({ path, sizeBytes, sha256, contentKind });
    totalBytes += sizeBytes;
  };
  const target = (path: string) => join(root, ...path.split("/"));
  return {
    entries,
    get totalBytes() {
      return totalBytes;
    },
    async text(
      path: string,
      body: string,
      contentKind: BundleEntryContentKind,
    ): Promise<void> {
      const bytes = Buffer.from(body, "utf8");
      admit(path, bytes.byteLength);
      await mkdir(dirname(target(path)), { recursive: true });
      await writeFile(target(path), bytes);
      record(path, bytes.byteLength, sha256Hex(bytes), contentKind);
    },
    async json(
      path: string,
      value: unknown,
      contentKind: BundleEntryContentKind,
    ): Promise<void> {
      await this.text(path, canonicalJson(value), contentKind);
    },
    /** Streams a stored file, proving its digest and size as it goes. */
    async stream(
      path: string,
      chunks: AsyncIterable<Uint8Array>,
      expected: { sha256: string; sizeBytes: number },
    ): Promise<void> {
      admit(path, expected.sizeBytes);
      await mkdir(dirname(target(path)), { recursive: true });
      const file = await open(target(path), "w", 0o600);
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          size += chunk.byteLength;
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await file.write(
              chunk,
              offset,
              chunk.byteLength - offset,
            );
            if (bytesWritten <= 0) throw new BundleError("storage_failure");
            offset += bytesWritten;
          }
        }
      } finally {
        await file.close().catch(() => undefined);
      }
      if (size !== expected.sizeBytes || hash.digest("hex") !== expected.sha256)
        throw new BundleError("integrity_mismatch");
      record(path, size, expected.sha256, "attachment");
    },
  };
}

function toPolicy({
  participationRules,
  permittedTools,
  evidenceCriteria,
  minIndependentReviewers,
  requireHumanDecision,
}: ProjectRow): BundlePolicy | null {
  if (
    participationRules === null ||
    permittedTools === null ||
    evidenceCriteria === null ||
    minIndependentReviewers === null ||
    requireHumanDecision === null
  )
    return null;
  return {
    participationRules,
    permittedTools,
    evidenceCriteria,
    minIndependentReviewers,
    requireHumanDecision,
  };
}

/**
 * Writes a project bundle a stranger can inspect offline.
 *
 * Everything is read inside one repeatable-read transaction, so the export is a
 * single point in time. Each included revision passed the live `record.read`
 * check; links, reviews, reports, dissents, decisions, and conclusions are
 * exported only when their subject revision is included, as the origin's
 * claims. Local accounts, sessions, invitations, agent grants, credentials, and
 * memberships are never exported.
 */
export async function exportProjectBundle(
  sql: postgres.Sql,
  store: AttachmentStore,
  input: ExportProjectBundleInput,
): Promise<ExportProjectBundleResult> {
  const parsed = exportInputSchema.safeParse(input);
  if (!parsed.success) throw new BundleError("invalid_input");
  const { viewerActorId, projectId, outputDir } = parsed.data;
  const maxBytes = parsed.data.maxBytes ?? MAX_BUNDLE_TOTAL_BYTES;

  const existing = await readdir(outputDir).catch(() => null);
  if (existing !== null && existing.length > 0)
    throw new BundleError("output_not_empty");

  const snapshot = await sql.begin(
    "isolation level repeatable read",
    async (tx) => {
      const readableProject = await authorizeDbAction(tx, {
        actorId: viewerActorId,
        action: "project.read",
        projectId,
      });
      if (!readableProject.allowed) throw new BundleError("access_denied");

      const [installation] = await tx<{ id: string }[]>`
        select id from installation`;
      if (!installation) throw new Error("Installation is not initialized");

      const [project] = await tx<ProjectRow[]>`
        select p.id, p.origin_id as "originId", p.title, p.visibility,
          p.created_at as "createdAt",
          s.participation_rules as "participationRules",
          s.permitted_tools as "permittedTools",
          s.evidence_criteria as "evidenceCriteria",
          s.min_independent_reviewers as "minIndependentReviewers",
          s.require_human_decision as "requireHumanDecision"
        from projects p
        left join project_policies s on s.project_id = p.id
        where p.id = ${projectId}`;
      if (!project) throw new BundleError("access_denied");

      const readable: ("public" | "private")[] = [];
      for (const visibility of ["public", "private"] as const) {
        const { allowed } = await authorizeDbAction(tx, {
          actorId: viewerActorId,
          action: "record.read",
          projectId,
          recordVisibility: visibility,
        });
        if (allowed) readable.push(visibility);
      }

      const revisionRows =
        readable.length === 0
          ? []
          : await tx<RevisionRow[]>`
              select document from record_revisions
              where project_id = ${projectId}
                and visibility = any(${readable}::text[])`;
      const revisions = revisionRows.map(({ document }) =>
        recordRevisionSchema.parse(document),
      );
      const included = new Set(revisions.map(({ ref }) => revisionKey(ref)));
      const includedEnds = new Set(
        revisions.map(({ ref }) => endKey(ref.originId, ref.revisionId)),
      );
      const revisionIds = revisions.map(({ ref }) => ref.revisionId);

      const linkRows =
        revisionIds.length === 0
          ? []
          : await tx<LinkRow[]>`
              select relation, from_origin_id as "fromOriginId",
                from_record_id as "fromRecordId",
                from_revision_id as "fromRevisionId",
                to_origin_id as "toOriginId",
                to_record_id as "toRecordId",
                to_revision_id as "toRevisionId"
              from revision_links
              where from_revision_id = any(${revisionIds}::uuid[])`;
      const links: RevisionLink[] = [];
      let omissionNeeded = false;
      for (const row of linkRows) {
        if (!includedEnds.has(endKey(row.fromOriginId, row.fromRevisionId)))
          continue;
        if (!includedEnds.has(endKey(row.toOriginId, row.toRevisionId))) {
          omissionNeeded = true;
          continue;
        }
        const from = {
          originId: row.fromOriginId,
          recordId: row.fromRecordId,
          revisionId: row.fromRevisionId,
        };
        const to = {
          originId: row.toOriginId,
          recordId: row.toRecordId,
          revisionId: row.toRevisionId,
        };
        links.push({ from, to, relation: row.relation });
      }
      for (const revision of revisions) {
        if (
          revision.parents.some((parent) => !included.has(revisionKey(parent)))
        )
          omissionNeeded = true;
      }

      const attachmentRows =
        revisionIds.length === 0
          ? []
          : await tx<AttachmentRow[]>`
              select f.origin_id as "originId", f.revision_id as "revisionId",
                f.name, f.sha256, f.media_type as "mediaType",
                a.size_bytes::float8 as "sizeBytes"
              from revision_assets f join assets a on a.sha256 = f.sha256
              where f.revision_id = any(${revisionIds}::uuid[])
              order by f.origin_id, f.revision_id, f.name collate "C"`;
      const attachments = attachmentRows.filter((row) =>
        includedEnds.has(endKey(row.originId, row.revisionId)),
      );

      const reviewRows =
        revisionIds.length === 0
          ? []
          : await tx<ReviewRow[]>`
              select id, subject_revision_origin_id as "subjectOriginId",
                subject_revision_id as "subjectRevisionId", state,
                author_id as "authorId", author_kind as "authorKind",
                assigned_reviewer_id as "assignedReviewerId",
                reviewer_id as "reviewerId", created_at as "createdAt"
              from reviews where project_id = ${projectId}
              order by created_at, id`;
      const reviews = reviewRows.filter((row) =>
        includedEnds.has(endKey(row.subjectOriginId, row.subjectRevisionId)),
      );
      const reviewIds = reviews.map(({ id }) => id);
      const reports =
        reviewIds.length === 0
          ? []
          : await tx<ReviewReportRow[]>`
              select id, review_id as "reviewId",
                subject_revision_origin_id as "subjectOriginId",
                subject_revision_id as "subjectRevisionId",
                claim_text as "claimText", test_method as "testMethod",
                inputs_text as "inputsText", result_text as "resultText",
                scope_text as "scopeText", uncertainty_text as "uncertaintyText",
                check_outcome as "checkOutcome",
                addresses_question as "addressesQuestion",
                reviewer_actor_id as "reviewerActorId",
                created_at as "createdAt"
              from review_reports where review_id = any(${reviewIds}::uuid[])
              order by created_at, id`;
      const dissents =
        reviewIds.length === 0
          ? []
          : await tx<DissentRow[]>`
              select id, review_id as "reviewId",
                subject_revision_origin_id as "subjectOriginId",
                subject_revision_id as "subjectRevisionId",
                actor_id as "actorId", actor_kind as "actorKind", status,
                resolved_by_actor_id as "resolvedByActorId",
                resolved_at as "resolvedAt", created_at as "createdAt"
              from review_dissents where review_id = any(${reviewIds}::uuid[])
              order by created_at, id`;
      const decisions =
        reviewIds.length === 0
          ? []
          : await tx<DecisionRow[]>`
              select d.id, d.review_id as "reviewId",
                d.subject_revision_origin_id as "subjectOriginId",
                d.subject_revision_id as "subjectRevisionId", d.action,
                d.actor_id as "actorId", d.actor_kind as "actorKind",
                d.actor_role as "actorRole", d.dissent_id as "dissentId",
                o.response_body ->> 'note' as note, d.created_at as "createdAt"
              from review_decisions d
              join operations o on o.actor_id = d.write_actor_id
                and o.id = d.write_operation_id
              where d.review_id = any(${reviewIds}::uuid[])
              order by d.created_at, d.id`;
      const conclusionRows = await tx<ConclusionRow[]>`
        select c.id, c.subject_revision_origin_id as "subjectOriginId",
          c.subject_revision_id as "subjectRevisionId",
          c.question_revision_origin_id as "questionOriginId",
          c.question_revision_id as "questionRevisionId", c.state,
          c.author_id as "authorId", a.kind as "authorKind",
          c.accepted_review_id as "acceptedReviewId",
          c.created_at as "createdAt"
        from conclusions c join actors a on a.id = c.author_id
        where c.project_id = ${projectId}
        order by c.created_at, c.id`;
      const conclusions = conclusionRows.filter((row) =>
        includedEnds.has(endKey(row.subjectOriginId, row.subjectRevisionId)),
      );

      return {
        installationId: installation.id,
        project,
        revisions,
        links,
        attachments,
        reviews,
        reports,
        dissents,
        decisions,
        conclusions,
        omissionNeeded,
      };
    },
  );

  const {
    installationId,
    project,
    revisions,
    links,
    attachments,
    reviews,
    reports,
    dissents,
    decisions,
    conclusions,
    omissionNeeded,
  } = snapshot;

  const origin = (actorId: string, kind: "human" | "agent") =>
    ({ originId: installationId, actorId, kind }) satisfies BundleActorClaim;

  // Subjects need the record ID, which only the revision documents hold.
  const recordOf = new Map<string, string>(
    revisions.map(({ ref }) => [
      endKey(ref.originId, ref.revisionId),
      ref.recordId,
    ]),
  );
  const subject = (originId: string, revisionId: string) => {
    const recordId = recordOf.get(endKey(originId, revisionId));
    if (!recordId) throw new BundleError("storage_failure");
    return { originId, recordId, revisionId };
  };

  const exportedAt = new Date().toISOString();
  const integrityNote = bundleIntegrityNote(installationId);
  const projectFile: BundleProjectFile = {
    schemaVersion: 1,
    originId: project.originId,
    projectId: project.id,
    title: project.title,
    visibility: project.visibility,
    createdAt: project.createdAt.toISOString(),
    exportedAt,
    policy: toPolicy(project),
    integrityNote,
  };
  const reviewClaims: BundleReviewClaim[] = reviews.map((row) => ({
    reviewId: row.id,
    subject: subject(row.subjectOriginId, row.subjectRevisionId),
    state: row.state,
    author: origin(row.authorId, row.authorKind),
    assignedReviewerActorId: row.assignedReviewerId,
    reviewerActorId: row.reviewerId,
    createdAt: row.createdAt.toISOString(),
  }));
  const reviewsFile: BundleReviewsFile = {
    schemaVersion: 1,
    reviews: reviewClaims,
    reports: reports.map((row) => ({
      reportId: row.id,
      reviewId: row.reviewId,
      subject: subject(row.subjectOriginId, row.subjectRevisionId),
      claimText: row.claimText,
      testMethod: row.testMethod,
      inputsText: row.inputsText,
      resultText: row.resultText,
      scopeText: row.scopeText,
      uncertaintyText: row.uncertaintyText,
      checkOutcome: row.checkOutcome,
      addressesQuestion: row.addressesQuestion,
      reviewer: origin(row.reviewerActorId, "human"),
      createdAt: row.createdAt.toISOString(),
    })),
    dissents: dissents.map((row) => ({
      dissentId: row.id,
      reviewId: row.reviewId,
      subject: subject(row.subjectOriginId, row.subjectRevisionId),
      actor: origin(row.actorId, row.actorKind),
      status: row.status,
      resolvedByActorId: row.resolvedByActorId,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
    decisions: decisions.map((row) => ({
      decisionId: row.id,
      reviewId: row.reviewId,
      subject: subject(row.subjectOriginId, row.subjectRevisionId),
      action: row.action,
      actor: origin(row.actorId, row.actorKind),
      actorRole: row.actorRole,
      dissentId: row.dissentId,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    })),
    conclusions: conclusions.map((row) => ({
      conclusionId: row.id,
      subject: subject(row.subjectOriginId, row.subjectRevisionId),
      question:
        row.questionOriginId && row.questionRevisionId
          ? subject(row.questionOriginId, row.questionRevisionId)
          : null,
      state: row.state,
      author: origin(row.authorId, row.authorKind),
      acceptedReviewId: row.acceptedReviewId,
      createdAt: row.createdAt.toISOString(),
    })),
  };
  const attachmentClaims: BundleAttachmentClaim[] = attachments.map((row) => ({
    originId: row.originId,
    revisionId: row.revisionId,
    name: row.name,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    mediaType: row.mediaType,
  }));

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const writer = bundleWriter(outputDir, maxBytes);
  await writer.json(BUNDLE_PROJECT_FILE, projectFile, "metadata");
  await writer.json(BUNDLE_LINKS_FILE, { schemaVersion: 1, links }, "other");
  await writer.json(BUNDLE_REVIEWS_FILE, reviewsFile, "other");
  await writer.json(
    BUNDLE_ATTACHMENTS_FILE,
    { schemaVersion: 1, attachments: attachmentClaims },
    "other",
  );
  await writer.text(BUNDLE_INTEGRITY_FILE, `${integrityNote}\n`, "metadata");

  const orderedRevisions = revisions.toSorted((a, b) =>
    revisionKey(a.ref) < revisionKey(b.ref) ? -1 : 1,
  );
  for (const revision of orderedRevisions)
    await writer.json(
      bundleRevisionPath(revision.ref.originId, revision.ref.revisionId),
      revision,
      revision.content.kind,
    );
  for (const claim of attachmentClaims) {
    const stream = await store.read(claim.sha256).catch(() => null);
    if (!stream) throw new BundleError("integrity_mismatch");
    await writer.stream(bundleAttachmentPath(claim.sha256), stream, {
      sha256: claim.sha256,
      sizeBytes: claim.sizeBytes,
    });
  }

  const manifest: BundleManifest = {
    formatVersion: 1,
    originId: installationId,
    projectId: project.id,
    bundleId: randomUUID(),
    createdAt: exportedAt,
    entries: writer.entries,
    omissions: omissionNeeded ? [{ visibleMissingDependency: true }] : [],
  };
  // The manifest is written last, so a crashed export is never valid.
  await writeFile(
    join(outputDir, "manifest.json"),
    `${canonicalJson(manifest)}\n`,
    "utf8",
  );

  const summary: BundleValidationSummary = {
    formatVersion: manifest.formatVersion,
    originId: manifest.originId,
    projectId: manifest.projectId,
    bundleId: manifest.bundleId,
    createdAt: manifest.createdAt,
    entryCount: manifest.entries.length,
    totalBytes: writer.totalBytes,
    revisionCount: revisions.length,
    linkCount: links.length,
    attachmentCount: attachmentClaims.length,
    reviewCount: reviewsFile.reviews.length,
    conclusionCount: reviewsFile.conclusions.length,
    omittedDependency: manifest.omissions.length > 0,
  };
  return { bundleDir: outputDir, manifest, summary, integrityNote };
}
