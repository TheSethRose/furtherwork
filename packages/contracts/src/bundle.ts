import { z } from "zod";
import { idSchema, recordKindSchema, timestampSchema } from "./records";

/** Portable bundle format handled by this contract. Unknown versions are rejected. */
export const BUNDLE_FORMAT_VERSION = 1;
export const MAX_BUNDLE_ENTRIES = 10_000;
/** At most one omission marker, so repetition cannot leak a count. */
export const MAX_BUNDLE_OMISSIONS = 1;
export const MAX_BUNDLE_PATH_LENGTH = 1_024;
/** Per-component byte limit (NAME_MAX), so no component overflows a filesystem. */
export const MAX_BUNDLE_PATH_COMPONENT_BYTES = 255;
export const MAX_BUNDLE_ENTRY_BYTES = 100 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 500 * 1024 * 1024;

export const bundleFormatVersionSchema = z.literal(BUNDLE_FORMAT_VERSION);

/** Lowercase hex SHA-256 digest (64 chars). */
export const bundleSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** Research kinds come from records; bundle-only kinds cover non-record files. */
export const bundleEntryContentKindSchema = z.enum([
  ...recordKindSchema.options,
  "attachment",
  "metadata",
  "other",
]);
export type BundleEntryContentKind = z.infer<
  typeof bundleEntryContentKindSchema
>;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const utf8 = new TextEncoder();

/** Case- and Unicode-normalized key: two spellings of one path collide. */
export function canonicalBundlePath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** Portable relative path: no absolute/drive prefix, ".", "..", or unsafe chars. */
export function isPortableBundlePath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_BUNDLE_PATH_LENGTH) return false;
  if (path !== path.trim() || path.startsWith("/") || /^[a-zA-Z]:/.test(path))
    return false;
  if (/[\\<>:"|?*]/.test(path)) return false;
  const segments = path.split("/");
  // The manifest itself is reserved: "manifest.json" and anything under it.
  if (canonicalBundlePath(segments[0] ?? "") === "manifest.json") return false;
  for (const ch of path) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (utf8.encode(segment).length > MAX_BUNDLE_PATH_COMPONENT_BYTES)
      return false;
    if (
      segment !== segment.trim() ||
      segment.endsWith(".") ||
      WINDOWS_RESERVED.test(segment)
    ) {
      return false;
    }
  }
  return true;
}

export const bundlePathSchema = z
  .string()
  .min(1)
  .max(MAX_BUNDLE_PATH_LENGTH)
  .refine(isPortableBundlePath, "path must be a portable relative path");

export const bundleEntrySchema = z.strictObject({
  path: bundlePathSchema,
  sizeBytes: z.int().nonnegative().max(MAX_BUNDLE_ENTRY_BYTES),
  sha256: bundleSha256Schema,
  contentKind: bundleEntryContentKindSchema,
});
export type BundleEntry = z.infer<typeof bundleEntrySchema>;

/**
 * The only omission signal a public bundle may carry: an included item
 * visibly depends on something missing. It carries no count, ID, path, kind,
 * or private reason. Unreferenced private items are silently excluded
 * and produce no marker; the manifest allows at most one marker.
 */
export const bundleOmissionSchema = z.strictObject({
  visibleMissingDependency: z.literal(true),
});
export type BundleOmission = z.infer<typeof bundleOmissionSchema>;

export const bundleManifestSchema = z
  .strictObject({
    formatVersion: bundleFormatVersionSchema,
    originId: idSchema,
    projectId: idSchema,
    bundleId: idSchema,
    createdAt: timestampSchema,
    entries: z.array(bundleEntrySchema).min(1).max(MAX_BUNDLE_ENTRIES),
    omissions: z
      .array(bundleOmissionSchema)
      .max(MAX_BUNDLE_OMISSIONS)
      .default([]),
  })
  .superRefine((manifest, ctx) => {
    const fail = (path: string[], message: string, input: unknown) =>
      ctx.addIssue({ code: "custom", path, message, input });
    const files = new Set<string>();
    const folders = new Set<string>();
    let totalBytes = 0;
    for (const entry of manifest.entries) {
      totalBytes += entry.sizeBytes;
      const canonical = canonicalBundlePath(entry.path);
      const segments = canonical.split("/");
      const ancestors = segments
        .slice(0, -1)
        .map((_, i) => segments.slice(0, i + 1).join("/"));
      if (files.has(canonical)) {
        fail(["entries"], `duplicate entry path: ${entry.path}`, entry.path);
      } else if (ancestors.some((a) => files.has(a))) {
        fail(
          ["entries"],
          `entry path is under an existing file: ${entry.path}`,
          entry.path,
        );
      } else if (folders.has(canonical)) {
        fail(
          ["entries"],
          `entry path is an existing folder: ${entry.path}`,
          entry.path,
        );
      }
      files.add(canonical);
      for (const ancestor of ancestors) folders.add(ancestor);
    }
    if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      fail(["entries"], "bundle total size exceeds the limit", totalBytes);
    }
  });
export type BundleManifest = z.infer<typeof bundleManifestSchema>;

export const bundleImportStatusSchema = z.enum([
  "new",
  "identical",
  "divergent",
  "missing",
  "unsupported",
]);
export type BundleImportStatus = z.infer<typeof bundleImportStatusSchema>;

export const bundleImportReasonCodeSchema = z.enum([
  "missing_from_bundle",
  "unknown_format_version",
  "unknown_content_kind",
  "size_limit_exceeded",
  "duplicate_path",
  "invalid_path",
  "invalid_hash",
]);
/** Dry-run outcome per path: hashes decide new/identical/divergent. */
export const bundleImportOutcomeSchema = z
  .strictObject({
    path: bundlePathSchema,
    status: bundleImportStatusSchema,
    incomingSha256: bundleSha256Schema.optional(),
    localSha256: bundleSha256Schema.optional(),
    reasonCode: bundleImportReasonCodeSchema.optional(),
  })
  .superRefine((outcome, ctx) => {
    const { incomingSha256: inc, localSha256: loc, reasonCode: why } = outcome;
    const bad =
      outcome.status === "new"
        ? !(inc && !loc && !why)
        : outcome.status === "identical"
          ? !(inc && loc && inc === loc && !why)
          : outcome.status === "divergent"
            ? !(inc && loc && inc !== loc && !why)
            : outcome.status === "missing"
              ? !(!inc && why === "missing_from_bundle")
              : !(why && why !== "missing_from_bundle");
    if (bad) {
      ctx.addIssue({
        code: "custom",
        message: `incoherent ${outcome.status} outcome`,
        input: outcome.status,
      });
    }
  });
export type BundleImportOutcome = z.infer<typeof bundleImportOutcomeSchema>;
