import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type BundleEntry,
  type BundleManifest,
  bundleManifestSchema,
  bundleSha256Schema,
  findRecordCollectionIssues,
  type Id,
  idSchema,
  isPortableBundlePath,
  MAX_BUNDLE_ENTRIES,
  MAX_BUNDLE_ENTRY_BYTES,
  MAX_BUNDLE_TOTAL_BYTES,
  type RecordRevision,
  type RevisionLink,
  recordRevisionSchema,
  relationSchema,
  revisionRefSchema,
  timestampSchema,
  visibilitySchema,
} from "@furtherwork/contracts";
import { z } from "zod";

/** The one file a bundle can never carry an entry for. */
export const BUNDLE_MANIFEST_FILE = "manifest.json";
export const BUNDLE_PROJECT_FILE = "project.json";
export const BUNDLE_LINKS_FILE = "links.json";
export const BUNDLE_REVIEWS_FILE = "reviews.json";
export const BUNDLE_ATTACHMENTS_FILE = "attachments.json";
/** Plain-language note: hashes prove file integrity, not trust in the sender. */
export const BUNDLE_INTEGRITY_FILE = "integrity-note.txt";

const REVISIONS_PREFIX = "revisions/";
const ATTACHMENTS_PREFIX = "attachments/";

/** `revisions/<originId>/<revisionId>.json`, a portable relative path. */
export function bundleRevisionPath(originId: Id, revisionId: Id): string {
  return `${REVISIONS_PREFIX}${originId}/${revisionId}.json`;
}

/** `attachments/<sha256>`: the name of a file is its own digest. */
export function bundleAttachmentPath(sha256: string): string {
  return `${ATTACHMENTS_PREFIX}${sha256}`;
}

const messages = {
  invalid_input: "Input is invalid",
  access_denied: "Target does not exist or access is denied",
  invalid_bundle: "Bundle failed validation",
  output_not_empty: "Output directory already holds files",
  size_limit_exceeded: "Bundle would exceed the size limit",
  integrity_mismatch: "Stored file does not match its digest",
  project_mismatch: "Bundle project cannot be imported into that project",
  project_not_owned: "Only an owner may import into that project",
  busy: "Concurrent writes collided; retry with the same operation ID",
  storage_failure: "Database or file store rejected the write",
};

export type BundleErrorCode = keyof typeof messages;

/** Raised by export, validation, and import. Never carries row data or secrets. */
export class BundleError extends Error {
  override readonly name = "BundleError";
  constructor(readonly code: BundleErrorCode) {
    super(messages[code]);
  }
}

/** JSON with every object's keys sorted, so equal content has one spelling. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(
    entries.map(([key, child]) => [key, sortKeys(child)]),
  );
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** SHA-256 of the canonical JSON of a value, so key order never matters. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalJson(value), "utf8"));
}

const actorKindSchema = z.enum(["human", "agent"]);
const roleSchema = z.enum(["guest", "member", "reviewer", "owner", "admin"]);
const reviewStateSchema = z.enum([
  "requested",
  "in-progress",
  "approved",
  "changes-requested",
  "rejected",
  "withdrawn",
]);
const reviewActionSchema = z.enum([
  "begin",
  "accept",
  "request-changes",
  "reject",
  "dissent",
  "resolve-dissent",
  "appeal",
  "withdraw",
  "reopen",
]);
const conclusionStateSchema = z.enum([
  "draft",
  "under-review",
  "accepted",
  "rejected",
  "withdrawn",
  "superseded",
  "pending-recheck",
]);
const nonBlank = (max: number) => z.string().regex(/\S/).max(max);

/** A remote actor as a claim: who the origin says wrote, never a local identity. */
export const bundleActorClaimSchema = z.strictObject({
  originId: idSchema,
  actorId: idSchema,
  kind: actorKindSchema,
});
export type BundleActorClaim = z.infer<typeof bundleActorClaimSchema>;

export const bundlePolicySchema = z.strictObject({
  participationRules: nonBlank(20_000),
  permittedTools: z.array(nonBlank(300)).max(100),
  evidenceCriteria: nonBlank(20_000),
  minIndependentReviewers: z.int().min(1).max(100),
  requireHumanDecision: z.boolean(),
});
export type BundlePolicy = z.infer<typeof bundlePolicySchema>;

export const bundleProjectFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The installation that owns the project, wherever it is hosted. */
  originId: idSchema,
  projectId: idSchema,
  title: nonBlank(300),
  visibility: visibilitySchema,
  createdAt: timestampSchema,
  exportedAt: timestampSchema,
  /** Null when the origin never stored a policy row. */
  policy: bundlePolicySchema.nullable(),
  integrityNote: nonBlank(2_000),
});
export type BundleProjectFile = z.infer<typeof bundleProjectFileSchema>;

export const bundleLinksFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  links: z
    .array(
      z.strictObject({
        from: revisionRefSchema,
        to: revisionRefSchema,
        relation: relationSchema,
      }),
    )
    .max(MAX_BUNDLE_ENTRIES),
});
export type BundleLinksFile = z.infer<typeof bundleLinksFileSchema>;

export const bundleAttachmentClaimSchema = z.strictObject({
  originId: idSchema,
  revisionId: idSchema,
  name: nonBlank(255),
  sha256: bundleSha256Schema,
  sizeBytes: z.int().nonnegative().max(MAX_BUNDLE_ENTRY_BYTES),
  mediaType: nonBlank(200),
});
export type BundleAttachmentClaim = z.infer<typeof bundleAttachmentClaimSchema>;

export const bundleAttachmentsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  attachments: z.array(bundleAttachmentClaimSchema).max(MAX_BUNDLE_ENTRIES),
});
export type BundleAttachmentsFile = z.infer<typeof bundleAttachmentsFileSchema>;

export const bundleReviewClaimSchema = z.strictObject({
  reviewId: idSchema,
  subject: revisionRefSchema,
  state: reviewStateSchema,
  author: bundleActorClaimSchema,
  assignedReviewerActorId: idSchema.nullable(),
  reviewerActorId: idSchema.nullable(),
  createdAt: timestampSchema,
});
export type BundleReviewClaim = z.infer<typeof bundleReviewClaimSchema>;

export const bundleReviewReportClaimSchema = z.strictObject({
  reportId: idSchema,
  reviewId: idSchema,
  subject: revisionRefSchema,
  claimText: nonBlank(20_000),
  testMethod: nonBlank(20_000),
  inputsText: nonBlank(20_000),
  resultText: nonBlank(20_000),
  scopeText: nonBlank(20_000),
  uncertaintyText: nonBlank(20_000),
  checkOutcome: z.enum(["passed", "failed", "not_run"]),
  addressesQuestion: z.enum(["yes", "no", "unclear"]),
  reviewer: bundleActorClaimSchema,
  createdAt: timestampSchema,
});
export type BundleReviewReportClaim = z.infer<
  typeof bundleReviewReportClaimSchema
>;

export const bundleReviewDissentClaimSchema = z.strictObject({
  dissentId: idSchema,
  reviewId: idSchema,
  subject: revisionRefSchema,
  actor: bundleActorClaimSchema,
  status: z.enum(["open", "resolved"]),
  resolvedByActorId: idSchema.nullable(),
  resolvedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
});
export type BundleReviewDissentClaim = z.infer<
  typeof bundleReviewDissentClaimSchema
>;

export const bundleReviewDecisionClaimSchema = z.strictObject({
  decisionId: idSchema,
  reviewId: idSchema,
  subject: revisionRefSchema,
  action: reviewActionSchema,
  actor: bundleActorClaimSchema,
  actorRole: roleSchema,
  dissentId: idSchema.nullable(),
  note: z.string().max(20_000).nullable(),
  createdAt: timestampSchema,
});
export type BundleReviewDecisionClaim = z.infer<
  typeof bundleReviewDecisionClaimSchema
>;

export const bundleConclusionClaimSchema = z.strictObject({
  conclusionId: idSchema,
  subject: revisionRefSchema,
  question: revisionRefSchema.nullable(),
  state: conclusionStateSchema,
  author: bundleActorClaimSchema,
  acceptedReviewId: idSchema.nullable(),
  createdAt: timestampSchema,
});
export type BundleConclusionClaim = z.infer<typeof bundleConclusionClaimSchema>;

export const bundleReviewsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  reviews: z.array(bundleReviewClaimSchema).max(MAX_BUNDLE_ENTRIES),
  reports: z.array(bundleReviewReportClaimSchema).max(MAX_BUNDLE_ENTRIES),
  dissents: z.array(bundleReviewDissentClaimSchema).max(MAX_BUNDLE_ENTRIES),
  decisions: z.array(bundleReviewDecisionClaimSchema).max(MAX_BUNDLE_ENTRIES),
  conclusions: z.array(bundleConclusionClaimSchema).max(MAX_BUNDLE_ENTRIES),
});
export type BundleReviewsFile = z.infer<typeof bundleReviewsFileSchema>;

export type BundleValidationCode =
  | "unreadable_entry"
  | "symlink"
  | "invalid_manifest"
  | "missing_file"
  | "extra_file"
  | "invalid_path"
  | "size_mismatch"
  | "hash_mismatch"
  | "size_limit_exceeded"
  | "file_count_exceeded"
  | "invalid_project"
  | "invalid_links"
  | "invalid_reviews"
  | "invalid_attachments"
  | "invalid_revision"
  | "unknown_content_kind"
  | "broken_link"
  | "dangling_parent"
  | "invalid_collection";

export interface BundleValidationIssue {
  /** Bundle-relative path, or `.` for the directory itself. */
  path: string;
  code: BundleValidationCode;
  message: string;
}

export interface BundleValidationOptions {
  /** Narrows the portability limit; it can never widen it. */
  maxTotalBytes?: number;
  maxFileCount?: number;
}

export interface BundleValidationSummary {
  formatVersion: number;
  originId: Id;
  projectId: Id;
  bundleId: Id;
  createdAt: string;
  entryCount: number;
  totalBytes: number;
  revisionCount: number;
  linkCount: number;
  attachmentCount: number;
  reviewCount: number;
  conclusionCount: number;
  /** True when the bundle shows that a visible item lost a dependency. */
  omittedDependency: boolean;
}

/** Everything a validated bundle holds, already parsed. */
export interface LoadedBundle {
  bundleDir: string;
  manifest: BundleManifest;
  project: BundleProjectFile;
  revisions: RecordRevision[];
  links: RevisionLink[];
  attachments: BundleAttachmentClaim[];
  reviews: BundleReviewsFile;
  summary: BundleValidationSummary;
}

export type BundleValidationResult =
  | { valid: true; summary: BundleValidationSummary }
  | { valid: false; issues: BundleValidationIssue[] };

export type LoadBundleResult =
  | { ok: true; bundle: LoadedBundle }
  | { ok: false; issues: BundleValidationIssue[] };

type IssueSink = (
  path: string,
  code: BundleValidationCode,
  message: string,
) => void;

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path))
    hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}

/** Walks the directory without following links; returns portable file paths. */
async function listBundleFiles(root: string): Promise<{
  files: string[];
  issues: BundleValidationIssue[];
}> {
  const files: string[] = [];
  const issues: BundleValidationIssue[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(
      (error: unknown) => {
        issues.push({
          path: prefix || ".",
          code: "unreadable_entry",
          message: `Directory cannot be read: ${nameOf(error)}`,
        });
        return [];
      },
    );
    for (const entry of [...entries].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        issues.push({
          path,
          code: "symlink",
          message: "Symbolic links are not allowed in a bundle",
        });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), path);
        continue;
      }
      if (!entry.isFile()) {
        issues.push({
          path,
          code: "unreadable_entry",
          message: "Entry is not a regular file",
        });
        continue;
      }
      files.push(path);
    }
  };
  await walk(root, "");
  return { files, issues };
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

type JsonReader = <Schema extends z.ZodType>(
  path: string,
  schema: Schema,
  code: BundleValidationCode,
) => Promise<z.output<Schema> | null>;

function jsonReader(root: string, report: IssueSink): JsonReader {
  return async <Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    code: BundleValidationCode,
  ): Promise<z.output<Schema> | null> => {
    const text = await readFile(join(root, ...path.split("/")), "utf8").catch(
      () => null,
    );
    if (text === null) {
      report(path, "missing_file", "File cannot be read");
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      report(path, code, "File is not valid JSON");
      return null;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues.slice(0, 5)) {
        report(
          path,
          code,
          `${issue.path.join(".") || "document"}: ${issue.message}`,
        );
      }
      return null;
    }
    return parsed.data;
  };
}

async function checkEntrySizeAndHash(
  root: string,
  entry: BundleEntry,
  report: IssueSink,
): Promise<void> {
  const path = join(root, ...entry.path.split("/"));
  const size = await stat(path).then(
    (found) => found.size,
    () => null,
  );
  if (size === null) {
    report(entry.path, "missing_file", "File cannot be read");
    return;
  }
  if (size !== entry.sizeBytes) {
    report(
      entry.path,
      "size_mismatch",
      `File is ${size} bytes but the manifest declares ${entry.sizeBytes}`,
    );
    return;
  }
  if (size > MAX_BUNDLE_ENTRY_BYTES) {
    report(
      entry.path,
      "size_limit_exceeded",
      "File is above the per-file limit",
    );
    return;
  }
  const digest = await sha256OfFile(path);
  if (digest !== entry.sha256) {
    report(
      entry.path,
      "hash_mismatch",
      "File content does not match its SHA-256",
    );
  }
}

const METADATA_FILES = new Set<string>([
  BUNDLE_PROJECT_FILE,
  BUNDLE_LINKS_FILE,
  BUNDLE_REVIEWS_FILE,
  BUNDLE_ATTACHMENTS_FILE,
  BUNDLE_INTEGRITY_FILE,
]);

async function readRevisions(
  readJson: JsonReader,
  manifest: BundleManifest,
  report: IssueSink,
): Promise<RecordRevision[]> {
  const revisions: RecordRevision[] = [];
  const seen = new Set<string>();
  for (const entry of manifest.entries) {
    if (
      entry.path.startsWith(ATTACHMENTS_PREFIX) ||
      METADATA_FILES.has(entry.path)
    )
      continue;
    if (!entry.path.startsWith(REVISIONS_PREFIX)) {
      report(
        entry.path,
        "unknown_content_kind",
        "Bundle file is not recognised",
      );
      continue;
    }
    const segments = entry.path.split("/");
    const originId = segments[1];
    const file = segments[2];
    if (segments.length !== 3 || !originId || !file?.endsWith(".json")) {
      report(
        entry.path,
        "invalid_path",
        "Revision file must be revisions/<originId>/<revisionId>.json",
      );
      continue;
    }
    const document = await readJson(
      entry.path,
      recordRevisionSchema,
      "invalid_revision",
    );
    if (!document) continue;
    const { ref } = document;
    const key = `${ref.originId}/${ref.recordId}/${ref.revisionId}`;
    if (seen.has(key)) {
      report(
        entry.path,
        "invalid_revision",
        "The same revision appears twice with different content",
      );
      continue;
    }
    seen.add(key);
    if (
      ref.originId !== originId ||
      ref.revisionId !== file.slice(0, -".json".length)
    ) {
      report(
        entry.path,
        "invalid_path",
        "Revision path does not match the revision it holds",
      );
      continue;
    }
    if (document.projectId !== manifest.projectId) {
      report(
        entry.path,
        "invalid_revision",
        "Revision belongs to another project than the manifest",
      );
      continue;
    }
    if (entry.contentKind !== document.content.kind) {
      report(
        entry.path,
        "unknown_content_kind",
        "Entry kind does not match the revision's kind",
      );
      continue;
    }
    revisions.push(document);
  }
  return revisions;
}

function checkAttachments(
  attachments: BundleAttachmentClaim[],
  manifest: BundleManifest,
  revisions: RecordRevision[],
  report: IssueSink,
): void {
  const files = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const known = new Set(
    revisions.map(({ ref }) => `${ref.originId}/${ref.revisionId}`),
  );
  const claimed = new Set<string>();
  const names = new Set<string>();
  for (const claim of attachments) {
    if (!known.has(`${claim.originId}/${claim.revisionId}`)) {
      report(
        BUNDLE_ATTACHMENTS_FILE,
        "invalid_attachments",
        "An attachment names a revision the bundle does not hold",
      );
      continue;
    }
    const nameKey = `${claim.originId}/${claim.revisionId}/${claim.name}`;
    if (names.has(nameKey)) {
      report(
        BUNDLE_ATTACHMENTS_FILE,
        "invalid_attachments",
        "Attachment name repeats",
      );
      continue;
    }
    names.add(nameKey);
    const file = files.get(bundleAttachmentPath(claim.sha256));
    if (!file) {
      report(
        BUNDLE_ATTACHMENTS_FILE,
        "invalid_attachments",
        "An attachment's file is not in the manifest",
      );
      continue;
    }
    if (file.sizeBytes !== claim.sizeBytes) {
      report(
        BUNDLE_ATTACHMENTS_FILE,
        "invalid_attachments",
        "Attachment size does not match its file",
      );
    }
    claimed.add(claim.sha256);
  }
  for (const entry of manifest.entries) {
    if (!entry.path.startsWith(ATTACHMENTS_PREFIX)) continue;
    if (
      entry.contentKind !== "attachment" ||
      entry.sha256 !== entry.path.slice(ATTACHMENTS_PREFIX.length)
    ) {
      report(
        entry.path,
        "invalid_attachments",
        "Attachment file name must be its own SHA-256",
      );
      continue;
    }
    if (!claimed.has(entry.sha256)) {
      report(
        entry.path,
        "extra_file",
        "Attachment file is not claimed by any revision",
      );
    }
  }
}

/**
 * Reads a bundle directory and checks every rule the format promises: paths,
 * sizes, hashes, document shapes, and internal references. It never touches a
 * database or the network, so a bundle can be inspected before it is trusted.
 */
export async function loadBundleDirectory(
  bundleDir: string,
  options: BundleValidationOptions = {},
): Promise<LoadBundleResult> {
  const issues: BundleValidationIssue[] = [];
  const report: IssueSink = (path, code, message) =>
    issues.push({ path, code, message });
  const fail = (): LoadBundleResult => ({ ok: false, issues });

  const info = await stat(bundleDir).catch(() => null);
  if (!info?.isDirectory()) {
    report(".", "unreadable_entry", "Bundle path is not a readable directory");
    return fail();
  }
  const readJson = jsonReader(bundleDir, report);
  const listed = await listBundleFiles(bundleDir);
  issues.push(...listed.issues);
  const present = new Set(listed.files);

  if (!present.has(BUNDLE_MANIFEST_FILE)) {
    report(BUNDLE_MANIFEST_FILE, "missing_file", "Bundle has no manifest.json");
    return fail();
  }
  const manifest = await readJson(
    BUNDLE_MANIFEST_FILE,
    bundleManifestSchema,
    "invalid_manifest",
  );
  if (!manifest) return fail();

  const totalBytes = manifest.entries.reduce(
    (sum, entry) => sum + entry.sizeBytes,
    0,
  );
  const maxTotalBytes = options.maxTotalBytes ?? MAX_BUNDLE_TOTAL_BYTES;
  if (totalBytes > maxTotalBytes) {
    report(
      BUNDLE_MANIFEST_FILE,
      "size_limit_exceeded",
      `Bundle declares ${totalBytes} bytes, above the ${maxTotalBytes} byte limit`,
    );
  }
  const maxFileCount = options.maxFileCount ?? MAX_BUNDLE_ENTRIES;
  if (manifest.entries.length > maxFileCount) {
    report(
      BUNDLE_MANIFEST_FILE,
      "file_count_exceeded",
      `Bundle declares ${manifest.entries.length} files, above the ${maxFileCount} file limit`,
    );
  }

  const listedPaths = new Set(manifest.entries.map(({ path }) => path));
  for (const entry of manifest.entries) {
    if (!present.has(entry.path)) {
      report(
        entry.path,
        "missing_file",
        "File is listed in the manifest but absent",
      );
      continue;
    }
    await checkEntrySizeAndHash(bundleDir, entry, report);
  }
  for (const path of listed.files) {
    if (path === BUNDLE_MANIFEST_FILE) continue;
    if (!isPortableBundlePath(path)) {
      report(path, "invalid_path", "Path is not a portable bundle path");
      continue;
    }
    if (!listedPaths.has(path)) {
      report(path, "extra_file", "File is not listed in the manifest");
    }
  }

  const project = await readJson(
    BUNDLE_PROJECT_FILE,
    bundleProjectFileSchema,
    "invalid_project",
  );
  const linksFile = await readJson(
    BUNDLE_LINKS_FILE,
    bundleLinksFileSchema,
    "invalid_links",
  );
  const attachmentsFile = await readJson(
    BUNDLE_ATTACHMENTS_FILE,
    bundleAttachmentsFileSchema,
    "invalid_attachments",
  );
  const reviewsFile = await readJson(
    BUNDLE_REVIEWS_FILE,
    bundleReviewsFileSchema,
    "invalid_reviews",
  );
  if (project && project.projectId !== manifest.projectId) {
    report(
      BUNDLE_PROJECT_FILE,
      "invalid_project",
      "project.json names a different project than the manifest",
    );
  }
  if (!project || !linksFile || !attachmentsFile || !reviewsFile) return fail();

  const revisions = await readRevisions(readJson, manifest, report);
  const links = linksFile.links;
  const attachments = attachmentsFile.attachments;

  const known = new Set(
    revisions.map(
      ({ ref }) => `${ref.originId}/${ref.recordId}/${ref.revisionId}`,
    ),
  );
  for (const link of links) {
    for (const end of [link.from, link.to]) {
      if (!known.has(`${end.originId}/${end.recordId}/${end.revisionId}`)) {
        report(
          BUNDLE_LINKS_FILE,
          "broken_link",
          `A ${link.relation} link names a revision the bundle does not hold`,
        );
        break;
      }
    }
  }
  // A missing parent is only acceptable when the single omission marker says so.
  const permitsMissingParent = manifest.omissions.length > 0;
  for (const revision of revisions) {
    for (const parent of revision.parents) {
      const key = `${parent.originId}/${parent.recordId}/${parent.revisionId}`;
      if (known.has(key) || permitsMissingParent) continue;
      report(
        bundleRevisionPath(revision.ref.originId, revision.ref.revisionId),
        "dangling_parent",
        "Revision names a parent the bundle does not hold",
      );
    }
  }
  for (const issue of findRecordCollectionIssues({ revisions, links })) {
    if (issue.code === "dangling_ref") continue; // Reported above, precisely.
    report("revisions", "invalid_collection", issue.message);
  }
  checkAttachments(attachments, manifest, revisions, report);

  const summary: BundleValidationSummary = {
    formatVersion: manifest.formatVersion,
    originId: manifest.originId,
    projectId: manifest.projectId,
    bundleId: manifest.bundleId,
    createdAt: manifest.createdAt,
    entryCount: manifest.entries.length,
    totalBytes,
    revisionCount: revisions.length,
    linkCount: links.length,
    attachmentCount: attachments.length,
    reviewCount: reviewsFile.reviews.length,
    conclusionCount: reviewsFile.conclusions.length,
    omittedDependency: manifest.omissions.length > 0,
  };
  if (issues.length > 0) return fail();
  return {
    ok: true,
    bundle: {
      bundleDir,
      manifest,
      project,
      revisions,
      links,
      attachments,
      reviews: reviewsFile,
      summary,
    },
  };
}

/** Offline validation: returns a summary, or every issue found. */
export async function validateBundleDirectory(
  bundleDir: string,
  options: BundleValidationOptions = {},
): Promise<BundleValidationResult> {
  const loaded = await loadBundleDirectory(bundleDir, options);
  return loaded.ok
    ? { valid: true, summary: loaded.bundle.summary }
    : { valid: false, issues: loaded.issues };
}
