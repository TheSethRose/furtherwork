import { describe, expect, it } from "vitest";
import {
  bundleEntryContentKindSchema,
  bundleImportOutcomeSchema,
  bundleManifestSchema,
  bundlePathSchema,
  isPortableBundlePath,
  MAX_BUNDLE_ENTRY_BYTES,
  MAX_BUNDLE_PATH_COMPONENT_BYTES,
} from "./bundle";
import { recordKindSchema } from "./records";

const UA = "550e8400-e29b-41d4-a716-446655440000";
const UB = "550e8400-e29b-41d4-a716-446655440001";
const UC = "550e8400-e29b-41d4-a716-446655440002";
const A = "a".repeat(64);
const B = "b".repeat(64);
type Rec = Record<string, unknown>;

const entry = (over: Rec = {}): Rec => ({
  path: "records/question-1.json",
  sizeBytes: 123,
  sha256: A,
  contentKind: "question",
  ...over,
});
const manifest = (over: Rec = {}): Rec => ({
  formatVersion: 1,
  originId: UA,
  projectId: UB,
  bundleId: UC,
  createdAt: "2026-01-01T06:00:00Z",
  entries: [
    entry(),
    entry({ path: "attachments/notes.png", contentKind: "attachment" }),
  ],
  omissions: [],
  ...over,
});
const oc = (status: string, over: Rec = {}): Rec => ({
  path: "records/q1.json",
  status,
  ...over,
});
const bad = (v: unknown) => !bundleManifestSchema.safeParse(v).success;
const badOc = (v: unknown) => !bundleImportOutcomeSchema.safeParse(v).success;
const marker = { visibleMissingDependency: true };

describe("bundleManifestSchema", () => {
  it("accepts v1 with the sole omission marker, UTC time, and defaulted omissions", () => {
    const parsed = bundleManifestSchema.parse(
      manifest({ omissions: [marker] }),
    );
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.omissions).toEqual([marker]);
    const { omissions: _drop, ...rest } = manifest();
    expect(bundleManifestSchema.parse(rest).omissions).toEqual([]);
    // No marker is also valid: unreferenced private items are silently excluded.
    expect(
      bundleManifestSchema.parse(manifest({ omissions: [] })).omissions,
    ).toEqual([]);
  });

  it.each(recordKindSchema.options)(
    "accepts research kind %s from recordKindSchema",
    (kind) => {
      expect(bundleEntryContentKindSchema.safeParse(kind).success).toBe(true);
      expect(bad(manifest({ entries: [entry({ contentKind: kind })] }))).toBe(
        false,
      );
    },
  );

  it.each(["attachment", "metadata", "other"])(
    "still accepts bundle-only kind %s",
    (kind) => {
      expect(bundleEntryContentKindSchema.safeParse(kind).success).toBe(true);
    },
  );

  const { originId: _gone, ...noOrigin } = manifest();
  it.each([
    manifest({ formatVersion: 2 }),
    noOrigin,
    manifest({ projectId: "not-a-uuid" }),
    manifest({ secret: "x" }),
    manifest({ entries: [] }),
    // Sibling idSchema: lowercase UUID v1-8 only.
    manifest({ originId: UA.toUpperCase() }),
    manifest({ bundleId: "550e8400-e29b-0111-a716-446655440000" }),
    manifest({ projectId: UB.slice(0, -1) }),
    // Sibling timestampSchema: UTC "Z" only, no offsets.
    manifest({ createdAt: "2026-01-01T06:00:00+01:00" }),
    manifest({ createdAt: "2026-01-01T06:00:00-05:00" }),
    manifest({ createdAt: "2026-01-01" }),
  ])("rejects bad manifest %j", (value) => {
    expect(bad(value)).toBe(true);
  });
});

describe("portable paths", () => {
  it.each(["records/q1.json", "attachments/a-b_1.png"])(
    "accepts %s",
    (path) => {
      expect(isPortableBundlePath(path)).toBe(true);
      expect(bundlePathSchema.safeParse(path).success).toBe(true);
    },
  );

  const unsafe =
    "/abs/x.json|../escape.json|a/../../escape.json|a/./b.json|a//b.json|dir/|" +
    "C:/win.json|a\\b.json|manifest.json|CON.txt|a:b.json|q.json |x\ty.json|";
  it.each(unsafe.split("|"))("rejects unsafe path %j", (path) => {
    expect(isPortableBundlePath(path)).toBe(false);
    expect(bundlePathSchema.safeParse(path).success).toBe(false);
  });

  it.each([
    "manifest.json/foo.json",
    "MANIFEST.JSON/foo.json",
    "Manifest.Json/bar/baz.json",
  ])("rejects paths under the reserved manifest %j", (path) => {
    expect(isPortableBundlePath(path)).toBe(false);
    expect(bundlePathSchema.safeParse(path).success).toBe(false);
    expect(bad(manifest({ entries: [entry({ path })] }))).toBe(true);
  });

  it("rejects overly long path components but accepts the limit", () => {
    const atLimit = "a".repeat(MAX_BUNDLE_PATH_COMPONENT_BYTES);
    const overLimit = "a".repeat(MAX_BUNDLE_PATH_COMPONENT_BYTES + 1);
    expect(isPortableBundlePath(`records/${atLimit}`)).toBe(true);
    expect(isPortableBundlePath(`records/${overLimit}.json`)).toBe(false);
    expect(isPortableBundlePath(`${overLimit}/q.json`)).toBe(false);
    // Multibyte characters count by byte, not code unit.
    expect(isPortableBundlePath(`records/${"é".repeat(128)}.json`)).toBe(false);
    expect(
      bad(manifest({ entries: [entry({ path: `records/${overLimit}` })] })),
    ).toBe(true);
  });
});

describe("entries", () => {
  it("rejects duplicate paths, including case-only differences", () => {
    expect(bad(manifest({ entries: [entry(), entry()] }))).toBe(true);
    const cased = [entry(), entry({ path: "Records/Question-1.JSON" })];
    expect(bad(manifest({ entries: cased }))).toBe(true);
  });

  it("rejects duplicate paths differing only by Unicode normalization", () => {
    const nfc = "records/café.json".normalize("NFC");
    const nfd = "records/café.json".normalize("NFD");
    expect(nfc).not.toBe(nfd);
    expect(
      bad(
        manifest({
          entries: [entry({ path: nfc }), entry({ path: nfd })],
        }),
      ),
    ).toBe(true);
    expect(
      bad(
        manifest({
          entries: [entry({ path: nfd }), entry({ path: nfc })],
        }),
      ),
    ).toBe(true);
  });

  it("rejects file-vs-folder collisions in either order", () => {
    const fileFirst = [
      entry({ path: "records/item" }),
      entry({ path: "records/item/child.json" }),
    ];
    const folderFirst = [...fileFirst].reverse();
    expect(bad(manifest({ entries: fileFirst }))).toBe(true);
    expect(bad(manifest({ entries: folderFirst }))).toBe(true);
  });

  it("rejects file-vs-folder collisions across case and normalization", () => {
    const cased = [
      entry({ path: "Records/Item" }),
      entry({ path: "records/item/child.json" }),
    ];
    expect(bad(manifest({ entries: cased }))).toBe(true);
    expect(bad(manifest({ entries: [...cased].reverse() }))).toBe(true);
    const accented = [
      entry({ path: "records/café" }),
      entry({ path: `records/${"cafe\u0301"}/child.json` }),
    ];
    expect(bad(manifest({ entries: accented }))).toBe(true);
    expect(bad(manifest({ entries: [...accented].reverse() }))).toBe(true);
  });

  it("rejects manifest.json file-vs-folder pairs in either order", () => {
    const pair = [
      entry({ path: "manifest.json" }),
      entry({ path: "manifest.json/foo.json" }),
    ];
    expect(bad(manifest({ entries: pair }))).toBe(true);
    expect(bad(manifest({ entries: [...pair].reverse() }))).toBe(true);
  });

  it.each([A.slice(1), A.toUpperCase(), "g".repeat(64), `${A}0`])(
    "rejects invalid sha256 %j",
    (sha256) => {
      expect(bad(manifest({ entries: [entry({ sha256 })] }))).toBe(true);
    },
  );

  it("rejects oversized entry, oversized total, and negative size", () => {
    expect(
      bad(
        manifest({
          entries: [entry({ sizeBytes: MAX_BUNDLE_ENTRY_BYTES + 1 })],
        }),
      ),
    ).toBe(true);
    const many = Array.from({ length: 6 }, (_, i) =>
      entry({ path: `records/r${i}.json`, sizeBytes: MAX_BUNDLE_ENTRY_BYTES }),
    );
    expect(bad(manifest({ entries: many }))).toBe(true);
    expect(bad(manifest({ entries: [entry({ sizeBytes: -1 })] }))).toBe(true);
  });
});

describe("omissions never leak private details", () => {
  it.each([
    { reason: "private", recordId: UA, count: 1 },
    { reason: "private", path: "records/private-roster.json", count: 1 },
    { reason: "private", title: "Private roster intervals", count: 1 },
    { reason: "private", contentKind: "evidence", count: 2 },
    { reason: "missing_dependency", count: 1 },
    { reason: "credential", count: 1 },
    { reason: "session", contentKind: "evidence", count: 1 },
    { reason: "unauthorized", count: 3 },
    { count: 1 },
    { contentKind: "evidence" },
    { path: "records/x.json" },
    { recordId: UA },
    { visibleMissingDependency: true, count: 2 },
    { visibleMissingDependency: true, reason: "private" },
    { visibleMissingDependency: true, contentKind: "evidence" },
    { visibleMissingDependency: true, recordId: UA },
    { visibleMissingDependency: true, path: "records/private.json" },
    { visibleMissingDependency: false },
    { visibleMissingDependency: "yes" },
    {},
  ])("rejects omission carrying %j", (omission) => {
    expect(bad(manifest({ omissions: [omission] }))).toBe(true);
  });

  it("rejects repeated markers, which would leak a count", () => {
    expect(bad(manifest({ omissions: [marker, marker] }))).toBe(true);
    expect(bad(manifest({ omissions: [marker, marker, marker] }))).toBe(true);
  });
});

describe("bundleImportOutcomeSchema", () => {
  it.each([
    oc("new", { incomingSha256: A }),
    oc("identical", { incomingSha256: A, localSha256: A }),
    oc("divergent", { incomingSha256: A, localSha256: B }),
    oc("missing", { reasonCode: "missing_from_bundle" }),
    oc("unsupported", {
      incomingSha256: A,
      reasonCode: "unknown_content_kind",
    }),
  ])("accepts coherent outcome %j", (value) => {
    expect(badOc(value)).toBe(false);
  });

  it.each([
    oc("new", { incomingSha256: A, localSha256: A }),
    oc("identical", { incomingSha256: A, localSha256: B }),
    oc("divergent", { incomingSha256: A, localSha256: A }),
    oc("missing"),
    oc("missing", { incomingSha256: A, reasonCode: "missing_from_bundle" }),
    oc("unsupported", { incomingSha256: A }),
    oc("merged", { incomingSha256: A }),
  ])("rejects incoherent outcome %j", (value) => {
    expect(badOc(value)).toBe(true);
  });
});
