export type EditableRevisionSnapshot = {
  title: string;
  body: string;
  visibility: "public" | "private";
  sources: readonly { citation: string; url?: string }[];
};

export type DiffLine = {
  kind: "same" | "added" | "removed";
  text: string;
};

export type FieldDiff = {
  field: "title" | "visibility" | "sources";
  server: string;
  draft: string;
};

export type RevisionComparison = {
  fields: FieldDiff[];
  bodyLines: DiffLine[];
  hasChanges: boolean;
};

const MAX_LCS_LINES = 1500;

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function diffLinesLarge(
  serverLines: readonly string[],
  draftLines: readonly string[],
): DiffLine[] {
  let start = 0;
  while (
    start < serverLines.length &&
    start < draftLines.length &&
    serverLines[start] === draftLines[start]
  ) {
    start += 1;
  }

  let serverEnd = serverLines.length;
  let draftEnd = draftLines.length;
  while (
    serverEnd > start &&
    draftEnd > start &&
    serverLines[serverEnd - 1] === draftLines[draftEnd - 1]
  ) {
    serverEnd -= 1;
    draftEnd -= 1;
  }

  const result: DiffLine[] = [];
  for (let k = 0; k < start; k++) {
    result.push({ kind: "same", text: serverLines[k] ?? "" });
  }
  for (let k = start; k < serverEnd; k++) {
    result.push({ kind: "removed", text: serverLines[k] ?? "" });
  }
  for (let k = start; k < draftEnd; k++) {
    result.push({ kind: "added", text: draftLines[k] ?? "" });
  }
  for (let k = serverEnd; k < serverLines.length; k++) {
    result.push({ kind: "same", text: serverLines[k] ?? "" });
  }
  return result;
}

function diffLinesLcs(
  serverLines: readonly string[],
  draftLines: readonly string[],
): DiffLine[] {
  const n = serverLines.length;
  const m = draftLines.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);

  for (let i = 1; i <= n; i++) {
    const serverLine = serverLines[i - 1] ?? "";
    const row = i * width;
    const prevRow = (i - 1) * width;
    for (let j = 1; j <= m; j++) {
      if (serverLine === draftLines[j - 1]) {
        dp[row + j] = (dp[prevRow + j - 1] ?? 0) + 1;
      } else {
        dp[row + j] = Math.max(dp[prevRow + j] ?? 0, dp[row + j - 1] ?? 0);
      }
    }
  }

  const reversed: DiffLine[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      (serverLines[i - 1] ?? "") === (draftLines[j - 1] ?? "")
    ) {
      reversed.push({ kind: "same", text: serverLines[i - 1] ?? "" });
      i -= 1;
      j -= 1;
    } else if (
      j > 0 &&
      (i === 0 ||
        (dp[i * width + j - 1] ?? 0) >= (dp[(i - 1) * width + j] ?? 0))
    ) {
      reversed.push({ kind: "added", text: draftLines[j - 1] ?? "" });
      j -= 1;
    } else if (i > 0) {
      reversed.push({ kind: "removed", text: serverLines[i - 1] ?? "" });
      i -= 1;
    }
  }

  return reversed.reverse();
}

export function diffLines(serverText: string, draftText: string): DiffLine[] {
  const serverLines = splitLines(serverText);
  const draftLines = splitLines(draftText);
  if (serverLines.length > MAX_LCS_LINES || draftLines.length > MAX_LCS_LINES) {
    return diffLinesLarge(serverLines, draftLines);
  }
  return diffLinesLcs(serverLines, draftLines);
}

function formatSources(
  sources: readonly { citation: string; url?: string }[],
): string {
  return sources
    .map((source) =>
      source.url !== undefined
        ? `${source.citation} <${source.url}>`
        : source.citation,
    )
    .join("\n");
}

function sourcesEqual(
  a: readonly { citation: string; url?: string }[],
  b: readonly { citation: string; url?: string }[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) {
      return false;
    }
    if (left.citation !== right.citation || left.url !== right.url) {
      return false;
    }
  }
  return true;
}

export function compareDraftWithServer(
  server: EditableRevisionSnapshot,
  draft: EditableRevisionSnapshot,
): RevisionComparison {
  const fields: FieldDiff[] = [];

  if (server.title !== draft.title) {
    fields.push({ field: "title", server: server.title, draft: draft.title });
  }
  if (server.visibility !== draft.visibility) {
    fields.push({
      field: "visibility",
      server: server.visibility,
      draft: draft.visibility,
    });
  }
  if (!sourcesEqual(server.sources, draft.sources)) {
    fields.push({
      field: "sources",
      server: formatSources(server.sources),
      draft: formatSources(draft.sources),
    });
  }

  const bodyLines = diffLines(server.body, draft.body);
  const hasChanges =
    fields.length > 0 || bodyLines.some((line) => line.kind !== "same");

  return { fields, bodyLines, hasChanges };
}
