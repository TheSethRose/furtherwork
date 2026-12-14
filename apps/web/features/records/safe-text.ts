export type SafeInline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; text: string }
  | { type: "em"; text: string }
  | { type: "link"; label: string; href: string };

export type SafeBlock =
  | { type: "heading"; level: 2 | 3 | 4; inlines: SafeInline[] }
  | { type: "paragraph"; inlines: SafeInline[] }
  | { type: "blockquote"; blocks: SafeBlock[] }
  | { type: "code"; language: string | null; text: string }
  | { type: "list"; ordered: boolean; items: SafeInline[][] };

const MAX_INPUT_LENGTH = 200_000;
const MAX_URL_LENGTH = 8_192;
const MAX_LANGUAGE_LENGTH = 32;

export function isSafeHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    return false;
  }
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (raw.includes("\\")) {
    return false;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return false;
    }
    return url.hostname.length > 0;
  } catch {
    return false;
  }
}

function parseInlines(input: string): SafeInline[] {
  const result: SafeInline[] = [];
  let textBuffer = "";
  const flushText = (): void => {
    if (textBuffer.length > 0) {
      result.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }
  };

  let i = 0;
  while (i < input.length) {
    const ch = input.charAt(i);

    if (ch === "`") {
      const closing = input.indexOf("`", i + 1);
      if (closing > i + 1) {
        flushText();
        result.push({ type: "code", text: input.slice(i + 1, closing) });
        i = closing + 1;
      } else if (closing === i + 1) {
        textBuffer += "``";
        i = closing + 1;
      } else {
        textBuffer += "`";
        i += 1;
      }
      continue;
    }

    if (ch === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket > i + 1 && input.charAt(closeBracket + 1) === "(") {
        let depth = 1;
        let j = closeBracket + 2;
        let closingParen = -1;
        while (j < input.length) {
          const inner = input.charAt(j);
          if (inner === "(") {
            depth += 1;
          } else if (inner === ")") {
            depth -= 1;
            if (depth === 0) {
              closingParen = j;
              break;
            }
          }
          j += 1;
        }
        if (closingParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closingParen).trim();
          if (isSafeHttpUrl(href)) {
            flushText();
            result.push({ type: "link", label, href });
          } else {
            textBuffer += input.slice(i, closingParen + 1);
          }
          i = closingParen + 1;
          continue;
        }
      }
      textBuffer += "[";
      i += 1;
      continue;
    }

    if (input.startsWith("**", i)) {
      const closing = input.indexOf("**", i + 2);
      if (closing > i + 2) {
        flushText();
        result.push({ type: "strong", text: input.slice(i + 2, closing) });
        i = closing + 2;
      } else {
        textBuffer += "*";
        i += 1;
      }
      continue;
    }

    if (ch === "*") {
      const closing = input.indexOf("*", i + 1);
      if (closing > i + 1) {
        flushText();
        result.push({ type: "em", text: input.slice(i + 1, closing) });
        i = closing + 1;
      } else {
        textBuffer += "*";
        i += 1;
      }
      continue;
    }

    textBuffer += ch;
    i += 1;
  }

  flushText();
  return result;
}

type FenceMatch = { language: string | null };

function matchFence(line: string): FenceMatch | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("```")) {
    return null;
  }
  const info = trimmed.slice(3).replace(/^`+/, "").trim();
  const token = info.split(/\s+/, 1)[0] ?? "";
  if (token.length === 0) {
    return { language: null };
  }
  const lower = token.toLowerCase();
  if (lower.length <= MAX_LANGUAGE_LENGTH && /^[a-z0-9.+-]+$/.test(lower)) {
    return { language: lower };
  }
  return { language: null };
}

function isFenceLine(line: string): boolean {
  return line.trimStart().startsWith("```");
}

type HeadingMatch = { level: 2 | 3 | 4; content: string };

function matchHeading(line: string): HeadingMatch | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (match === null) {
    return null;
  }
  const hashes = match[1] ?? "";
  const rawContent = (match[2] ?? "").trim();
  const content = rawContent.replace(/[ \t]+#+$/, "").trim();
  const level: 2 | 3 | 4 =
    hashes.length === 1 ? 2 : hashes.length === 2 ? 3 : 4;
  return { level, content };
}

function stripBlockquoteMarker(line: string): string | null {
  const match = /^ {0,3}>[ \t]?(.*)$/.exec(line);
  if (match === null) {
    return null;
  }
  return match[1] ?? "";
}

type ListMatch = { ordered: boolean; content: string };

function matchList(line: string): ListMatch | null {
  const unordered = /^ {0,3}[-*+][ \t]+(.*)$/.exec(line);
  if (unordered !== null) {
    return { ordered: false, content: (unordered[1] ?? "").trim() };
  }
  const ordered = /^ {0,3}\d{1,9}[.)][ \t]+(.*)$/.exec(line);
  if (ordered !== null) {
    return { ordered: true, content: (ordered[1] ?? "").trim() };
  }
  return null;
}

function isBlockStart(line: string, depth: number): boolean {
  if (matchFence(line) !== null) {
    return true;
  }
  if (matchHeading(line) !== null) {
    return true;
  }
  if (depth === 0 && stripBlockquoteMarker(line) !== null) {
    return true;
  }
  return matchList(line) !== null;
}

function parseBlocks(lines: readonly string[], depth: number): SafeBlock[] {
  const blocks: SafeBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const fence = matchFence(line);
    if (fence !== null) {
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const codeLine = lines[i] ?? "";
        if (isFenceLine(codeLine)) {
          i += 1;
          break;
        }
        codeLines.push(codeLine);
        i += 1;
      }
      blocks.push({
        type: "code",
        language: fence.language,
        text: codeLines.join("\n"),
      });
      continue;
    }

    const heading = matchHeading(line);
    if (heading !== null) {
      blocks.push({
        type: "heading",
        level: heading.level,
        inlines: parseInlines(heading.content),
      });
      i += 1;
      continue;
    }

    if (depth === 0 && stripBlockquoteMarker(line) !== null) {
      const innerLines: string[] = [];
      while (i < lines.length) {
        const quoted = stripBlockquoteMarker(lines[i] ?? "");
        if (quoted === null) {
          break;
        }
        innerLines.push(quoted);
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseBlocks(innerLines, depth + 1),
      });
      continue;
    }

    const listStart = matchList(line);
    if (listStart !== null) {
      const ordered = listStart.ordered;
      const items: SafeInline[][] = [];
      while (i < lines.length) {
        const item = matchList(lines[i] ?? "");
        if (item === null || item.ordered !== ordered) {
          break;
        }
        items.push(parseInlines(item.content));
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const parts: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (current.trim() === "") {
        break;
      }
      if (parts.length > 0 && isBlockStart(current, depth)) {
        break;
      }
      parts.push(current.trim());
      i += 1;
    }
    const text = parts.join(" ");
    if (text.length > 0) {
      blocks.push({ type: "paragraph", inlines: parseInlines(text) });
    }
  }

  return blocks;
}

export function parseResearchText(input: string): SafeBlock[] {
  const bounded =
    input.length > MAX_INPUT_LENGTH ? input.slice(0, MAX_INPUT_LENGTH) : input;
  const normalized = bounded.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0) {
    return [];
  }
  return parseBlocks(normalized.split("\n"), 0);
}
