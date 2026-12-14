import type { RevisionRef } from "@furtherwork/contracts";

/** A pinned snapshot of one tool revision, used only for inert comparison. */
export interface ToolVersionSnapshot {
  ref: RevisionRef;
  version: string;
  title: string;
  sourceRef: string;
  dependencyVersions: Record<string, string>;
  expectedOutputs: string;
  requestedPermissions: readonly string[];
  knownLimitations: readonly string[];
  workedExample: string;
  runnableCheck: string;
  body: string;
}

export interface ToolDiffField {
  field: string;
  left: string;
  right: string;
  changed: boolean;
}

export interface ToolComparison {
  fields: ToolDiffField[];
  dependencyChanges: Array<{
    name: string;
    left: string | null;
    right: string | null;
  }>;
  /** Changed text fields plus changed dependency entries. */
  changedCount: number;
}

/**
 * Uploaded tools are strictly inert data. The server never executes a tool,
 * its runnable check, or any command it names; running one is always a
 * separate local decision by a person who reviewed the manifest.
 */
export const INERT_EXECUTION_NOTICE =
  "Inert tool: this manifest is stored data only and is never executed by the server. Review the source, requested permissions, and runnable check locally, and approve any execution yourself before running it.";

const listText = (values: readonly string[]) => values.join("\n");

/** Pure side-by-side comparison. Nothing here runs or fetches anything. */
export function compareToolVersions(
  left: ToolVersionSnapshot,
  right: ToolVersionSnapshot,
): ToolComparison {
  const pairs: Array<[string, string, string]> = [
    ["version", left.version, right.version],
    ["title", left.title, right.title],
    ["sourceRef", left.sourceRef, right.sourceRef],
    ["expectedOutputs", left.expectedOutputs, right.expectedOutputs],
    [
      "requestedPermissions",
      listText(left.requestedPermissions),
      listText(right.requestedPermissions),
    ],
    [
      "knownLimitations",
      listText(left.knownLimitations),
      listText(right.knownLimitations),
    ],
    ["workedExample", left.workedExample, right.workedExample],
    ["runnableCheck", left.runnableCheck, right.runnableCheck],
    ["body", left.body, right.body],
  ];
  const fields = pairs.map(([field, l, r]) => ({
    field,
    left: l,
    right: r,
    changed: l !== r,
  }));
  const names = [
    ...new Set([
      ...Object.keys(left.dependencyVersions),
      ...Object.keys(right.dependencyVersions),
    ]),
  ].toSorted();
  const dependencyChanges = names.map((name) => ({
    name,
    left: left.dependencyVersions[name] ?? null,
    right: right.dependencyVersions[name] ?? null,
  }));
  const changedCount =
    fields.filter(({ changed }) => changed).length +
    dependencyChanges.filter(({ left: l, right: r }) => l !== r).length;
  return { fields, dependencyChanges, changedCount };
}

/** Deterministic citation naming the exact origin, record, and revision. */
export function formatStableCitation(
  ref: RevisionRef,
  title: string,
  version?: string,
): string {
  const base = `${title} [origin:${ref.originId} record:${ref.recordId} revision:${ref.revisionId}]`;
  return version === undefined ? base : `${base} v${version}`;
}
