import { expect, test } from "vitest";
import type {
  DiffLine,
  EditableRevisionSnapshot,
} from "../../apps/web/features/records/diff";
import {
  compareDraftWithServer,
  diffLines,
} from "../../apps/web/features/records/diff";
import type {
  SafeBlock,
  SafeInline,
} from "../../apps/web/features/records/safe-text";
import {
  isSafeHttpUrl,
  parseResearchText,
} from "../../apps/web/features/records/safe-text";

function inlineText(inlines: readonly SafeInline[]): string {
  return inlines
    .map((inline) => {
      if (inline.type === "link") {
        return inline.label;
      }
      return inline.text;
    })
    .join("");
}

function collectInlines(blocks: readonly SafeBlock[]): SafeInline[] {
  const inlines: SafeInline[] = [];
  for (const block of blocks) {
    if (block.type === "heading" || block.type === "paragraph") {
      inlines.push(...block.inlines);
    } else if (block.type === "blockquote") {
      inlines.push(...collectInlines(block.blocks));
    } else if (block.type === "list") {
      for (const item of block.items) {
        inlines.push(...item);
      }
    }
  }
  return inlines;
}

function allText(blocks: readonly SafeBlock[]): string {
  return collectInlines(blocks)
    .map((inline) => (inline.type === "link" ? inline.label : inline.text))
    .join("");
}

test("headings map # to h2, ## to h3, and ###+ to h4", () => {
  expect(parseResearchText("# One")).toEqual([
    {
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "One" }],
    },
  ]);
  expect(parseResearchText("## Two")).toEqual([
    {
      type: "heading",
      level: 3,
      inlines: [{ type: "text", text: "Two" }],
    },
  ]);
  expect(parseResearchText("### Three")).toEqual([
    {
      type: "heading",
      level: 4,
      inlines: [{ type: "text", text: "Three" }],
    },
  ]);
  expect(parseResearchText("##### Five")).toEqual([
    {
      type: "heading",
      level: 4,
      inlines: [{ type: "text", text: "Five" }],
    },
  ]);
});

test("paragraphs split on blank lines and join wrapped lines", () => {
  expect(parseResearchText("first line\nsecond line\n\nnext para")).toEqual([
    {
      type: "paragraph",
      inlines: [{ type: "text", text: "first line second line" }],
    },
    {
      type: "paragraph",
      inlines: [{ type: "text", text: "next para" }],
    },
  ]);
});

test("CRLF and CR line endings are handled", () => {
  const blocks = parseResearchText("# Title\r\n\r\nBody text\rMore text");
  expect(blocks).toEqual([
    {
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "Title" }],
    },
    {
      type: "paragraph",
      inlines: [{ type: "text", text: "Body text More text" }],
    },
  ]);
});

test("fenced code blocks keep text verbatim and sanitize the language", () => {
  expect(parseResearchText("```ts\nconst x = **not bold**;\n```")).toEqual([
    { type: "code", language: "ts", text: "const x = **not bold**;" },
  ]);
  expect(parseResearchText("```\nplain\n```")).toEqual([
    { type: "code", language: null, text: "plain" },
  ]);
  expect(parseResearchText("```<script>\nplain\n```")).toEqual([
    { type: "code", language: null, text: "plain" },
  ]);
  expect(parseResearchText("```C++\nplain\n```")).toEqual([
    { type: "code", language: "c++", text: "plain" },
  ]);
  expect(parseResearchText("```py\nunterminated")).toEqual([
    { type: "code", language: "py", text: "unterminated" },
  ]);
});

test("blockquotes contain parsed inner blocks without deeper markers leaking", () => {
  expect(parseResearchText("> quoted **bold**\n> second line")).toEqual([
    {
      type: "blockquote",
      blocks: [
        {
          type: "paragraph",
          inlines: [
            { type: "text", text: "quoted " },
            { type: "strong", text: "bold" },
            { type: "text", text: " second line" },
          ],
        },
      ],
    },
  ]);
});

test("unordered and ordered lists produce inline items", () => {
  expect(parseResearchText("- one\n- two **bold**")).toEqual([
    {
      type: "list",
      ordered: false,
      items: [
        [{ type: "text", text: "one" }],
        [
          { type: "text", text: "two " },
          { type: "strong", text: "bold" },
        ],
      ],
    },
  ]);
  expect(parseResearchText("1. first\n2. second")).toEqual([
    {
      type: "list",
      ordered: true,
      items: [
        [{ type: "text", text: "first" }],
        [{ type: "text", text: "second" }],
      ],
    },
  ]);
});

test("inline code, strong, and em are parsed and code content stays literal", () => {
  const blocks = parseResearchText(
    "a `**literal** [x](https://example.com)` b **strong** c *em* d",
  );
  expect(blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "a " },
        { type: "code", text: "**literal** [x](https://example.com)" },
        { type: "text", text: " b " },
        { type: "strong", text: "strong" },
        { type: "text", text: " c " },
        { type: "em", text: "em" },
        { type: "text", text: " d" },
      ],
    },
  ]);
});

test("unclosed inline markers stay as literal text", () => {
  expect(collectInlines(parseResearchText("**bold and `code"))).toEqual([
    { type: "text", text: "**bold and `code" },
  ]);
  expect(collectInlines(parseResearchText("*em"))).toEqual([
    { type: "text", text: "*em" },
  ]);
});

test("isSafeHttpUrl accepts only plain http and https URLs", () => {
  expect(isSafeHttpUrl("https://example.com/path?q=1#frag")).toBe(true);
  expect(isSafeHttpUrl("http://example.com")).toBe(true);
  expect(isSafeHttpUrl("https://sub.example.com:8443/a_(b)")).toBe(true);
});

test("isSafeHttpUrl rejects unsafe, relative, malformed, and obfuscated URLs", () => {
  const unsafe = [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.test/path",
    "/relative/path",
    "example.com/no-scheme",
    "",
    "https://",
    "not a url",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "https://exa mple.com",
    "https://example.com/\u0001",
    "https://example.com/\u007f",
    "https:\\\\evil.test/path",
  ];
  for (const url of unsafe) {
    expect(isSafeHttpUrl(url), url).toBe(false);
  }
});

test("safe http and https markdown links become link inlines", () => {
  const blocks = parseResearchText(
    "see [Example](https://example.com/path) and [Plain](http://example.com) end",
  );
  expect(blocks).toEqual([
    {
      type: "paragraph",
      inlines: [
        { type: "text", text: "see " },
        { type: "link", label: "Example", href: "https://example.com/path" },
        { type: "text", text: " and " },
        { type: "link", label: "Plain", href: "http://example.com" },
        { type: "text", text: " end" },
      ],
    },
  ]);
});

test("link URLs containing balanced parentheses keep the full href", () => {
  const blocks = parseResearchText(
    "[Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) tail",
  );
  expect(collectInlines(blocks)).toContainEqual({
    type: "link",
    label: "Wiki",
    href: "https://en.wikipedia.org/wiki/Foo_(bar)",
  });
});

test("unsafe markdown links are neutralized to plain inert text", () => {
  const unsafeUrls = [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.test/path",
    "java\tscript:alert(1)",
    "https://exa mple.com",
  ];
  for (const url of unsafeUrls) {
    const source = `[click](${url})`;
    const blocks = parseResearchText(source);
    const inlines = collectInlines(blocks);
    expect(
      inlines.some((inline) => inline.type === "link"),
      url,
    ).toBe(false);
    expect(inlineText(inlines), url).toContain(source);
  }
});

test("whitespace and control-char obfuscated link URLs never become links", () => {
  const sources = [
    "[x](java\u0001script:alert(1))",
    "[x](\u000bjavascript:alert(1))",
    "[x](https://example.com/\u007f)",
    "[x](https://exa\u0000mple.com)",
  ];
  for (const source of sources) {
    const inlines = collectInlines(parseResearchText(source));
    expect(inlines.some((inline) => inline.type === "link")).toBe(false);
    expect(inlineText(inlines)).toContain(source);
  }
});

test("raw HTML stays as literal text nodes, never markup", () => {
  const htmlSamples = [
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "<svg onload=alert(1)>",
    '<iframe src="javascript:alert(1)"></iframe>',
    '<a href="javascript:alert(1)">click</a>',
  ];
  for (const html of htmlSamples) {
    const blocks = parseResearchText(`before ${html} after`);
    const inlines = collectInlines(blocks);
    expect(
      inlines.every((inline) => inline.type === "text"),
      html,
    ).toBe(true);
    expect(allText(blocks), html).toBe(`before ${html} after`);
  }
});

test("raw HTML inside headings, lists, and strong stays literal", () => {
  const heading = parseResearchText("# <script>alert(1)</script>");
  expect(heading[0]).toEqual({
    type: "heading",
    level: 2,
    inlines: [{ type: "text", text: "<script>alert(1)</script>" }],
  });

  const list = parseResearchText("- <img onerror=alert(1)>");
  expect(list[0]).toEqual({
    type: "list",
    ordered: false,
    items: [[{ type: "text", text: "<img onerror=alert(1)>" }]],
  });

  const strong = parseResearchText("**<svg onload=alert(1)>**");
  expect(strong[0]).toEqual({
    type: "paragraph",
    inlines: [{ type: "strong", text: "<svg onload=alert(1)>" }],
  });
});

test("empty input yields no blocks", () => {
  expect(parseResearchText("")).toEqual([]);
  expect(parseResearchText("\n\n  \n")).toEqual([]);
});

test("very large input is bounded cleanly without hanging", () => {
  const blocks = parseResearchText("a".repeat(250_000));
  expect(blocks).toHaveLength(1);
  const first = blocks[0];
  expect(first?.type).toBe("paragraph");
  if (first?.type === "paragraph") {
    expect(inlineText(first.inlines).length).toBeLessThanOrEqual(200_000);
  }
});

function snapshot(
  overrides: Partial<EditableRevisionSnapshot> = {},
): EditableRevisionSnapshot {
  return {
    title: "Title",
    body: "body line",
    visibility: "public",
    sources: [{ citation: "A source", url: "https://example.com/a" }],
    ...overrides,
  };
}

test("diffLines reports identical text as all same lines", () => {
  expect(diffLines("a\nb\nc", "a\nb\nc")).toEqual([
    { kind: "same", text: "a" },
    { kind: "same", text: "b" },
    { kind: "same", text: "c" },
  ]);
});

test("diffLines shows removed server lines before added draft lines", () => {
  expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
    { kind: "same", text: "a" },
    { kind: "removed", text: "b" },
    { kind: "added", text: "x" },
    { kind: "same", text: "c" },
  ] satisfies DiffLine[]);
});

test("diffLines handles pure additions and pure removals", () => {
  expect(diffLines("a\nc", "a\nb\nc")).toEqual([
    { kind: "same", text: "a" },
    { kind: "added", text: "b" },
    { kind: "same", text: "c" },
  ]);
  expect(diffLines("a\nb\nc", "a\nc")).toEqual([
    { kind: "same", text: "a" },
    { kind: "removed", text: "b" },
    { kind: "same", text: "c" },
  ]);
});

test("diffLines handles empty sides", () => {
  expect(diffLines("", "")).toEqual([]);
  expect(diffLines("", "new")).toEqual([{ kind: "added", text: "new" }]);
  expect(diffLines("old", "")).toEqual([{ kind: "removed", text: "old" }]);
});

test("diffLines ignores a trailing newline and CRLF differences", () => {
  expect(diffLines("a\nb\n", "a\nb")).toEqual([
    { kind: "same", text: "a" },
    { kind: "same", text: "b" },
  ]);
  expect(diffLines("a\r\nb\r\n", "a\nb\n")).toEqual([
    { kind: "same", text: "a" },
    { kind: "same", text: "b" },
  ]);
});

test("diffLines keeps the LCS minimal for reordered repeated lines", () => {
  const result = diffLines("a\nb\na\nb", "b\na\nb\na");
  const reconstructed = result
    .filter((line) => line.kind !== "removed")
    .map((line) => line.text)
    .join("\n");
  expect(reconstructed).toBe("b\na\nb\na");
  expect(result.some((line) => line.kind === "removed")).toBe(true);
  expect(result.some((line) => line.kind === "added")).toBe(true);
});

test("compareDraftWithServer reports no changes for identical snapshots", () => {
  const server = snapshot();
  const result = compareDraftWithServer(server, snapshot());
  expect(result.fields).toEqual([]);
  expect(result.bodyLines).toEqual([{ kind: "same", text: "body line" }]);
  expect(result.hasChanges).toBe(false);
});

test("compareDraftWithServer reports title, visibility, and sources fields", () => {
  const server = snapshot();
  const draft = snapshot({
    title: "New title",
    visibility: "private",
    sources: [
      { citation: "A source", url: "https://example.com/a" },
      { citation: "B source" },
    ],
  });
  const result = compareDraftWithServer(server, draft);
  expect(result.fields).toEqual([
    { field: "title", server: "Title", draft: "New title" },
    { field: "visibility", server: "public", draft: "private" },
    {
      field: "sources",
      server: "A source <https://example.com/a>",
      draft: "A source <https://example.com/a>\nB source",
    },
  ]);
  expect(result.hasChanges).toBe(true);
});

test("compareDraftWithServer shows body removed and added lines", () => {
  const server = snapshot({ body: "keep\nold line\ntail" });
  const draft = snapshot({ body: "keep\nnew line\ntail" });
  const result = compareDraftWithServer(server, draft);
  expect(result.fields).toEqual([]);
  expect(result.bodyLines).toEqual([
    { kind: "same", text: "keep" },
    { kind: "removed", text: "old line" },
    { kind: "added", text: "new line" },
    { kind: "same", text: "tail" },
  ]);
  expect(result.hasChanges).toBe(true);
});

test("compareDraftWithServer detects a source URL-only change", () => {
  const server = snapshot({
    sources: [{ citation: "Cite", url: "https://example.com/old" }],
  });
  const draft = snapshot({
    sources: [{ citation: "Cite", url: "https://example.com/new" }],
  });
  const result = compareDraftWithServer(server, draft);
  expect(result.fields).toEqual([
    {
      field: "sources",
      server: "Cite <https://example.com/old>",
      draft: "Cite <https://example.com/new>",
    },
  ]);
  expect(result.hasChanges).toBe(true);
});

test("diffLines handles texts over 1500 lines via the safe fallback", () => {
  const serverLines = Array.from(
    { length: 2000 },
    (_, index) => `line ${index}`,
  );
  const draftLines = [...serverLines];
  draftLines[1000] = "changed line";
  const result = diffLines(serverLines.join("\n"), draftLines.join("\n"));
  expect(result).toHaveLength(2001);
  expect(result.filter((line) => line.kind === "same")).toHaveLength(1999);
  expect(result.filter((line) => line.kind === "removed")).toEqual([
    { kind: "removed", text: "line 1000" },
  ]);
  expect(result.filter((line) => line.kind === "added")).toEqual([
    { kind: "added", text: "changed line" },
  ]);
});

test("diffLines fallback handles large identical and disjoint texts", () => {
  const identical = Array.from({ length: 1600 }, (_, i) => `same ${i}`).join(
    "\n",
  );
  const sameResult = diffLines(identical, identical);
  expect(sameResult).toHaveLength(1600);
  expect(sameResult.every((line) => line.kind === "same")).toBe(true);

  const server = Array.from({ length: 2000 }, (_, i) => `s${i}`).join("\n");
  const draft = Array.from({ length: 2000 }, (_, i) => `d${i}`).join("\n");
  const disjoint = diffLines(server, draft);
  expect(disjoint.filter((line) => line.kind === "removed")).toHaveLength(2000);
  expect(disjoint.filter((line) => line.kind === "added")).toHaveLength(2000);
  expect(disjoint.some((line) => line.kind === "same")).toBe(false);
});
