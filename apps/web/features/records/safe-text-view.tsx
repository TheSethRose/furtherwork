import type { ReactNode } from "react";
import type { SafeBlock, SafeInline } from "./safe-text";
import { parseResearchText } from "./safe-text";

function renderInline(inline: SafeInline, key: string): ReactNode {
  switch (inline.type) {
    case "text":
      return <span key={key}>{inline.text}</span>;
    case "code":
      return <code key={key}>{inline.text}</code>;
    case "strong":
      return <strong key={key}>{inline.text}</strong>;
    case "em":
      return <em key={key}>{inline.text}</em>;
    case "link":
      return (
        <a
          href={inline.href}
          key={key}
          rel="noopener noreferrer"
          target="_blank"
        >
          {inline.label}
        </a>
      );
  }
}

function renderInlines(inlines: SafeInline[]): ReactNode[] {
  return inlines.map((inline, index) =>
    renderInline(inline, `inline-${index}`),
  );
}

function renderBlock(block: SafeBlock, key: string): ReactNode {
  switch (block.type) {
    case "heading": {
      const content = renderInlines(block.inlines);
      if (block.level === 2) return <h2 key={key}>{content}</h2>;
      if (block.level === 3) return <h3 key={key}>{content}</h3>;
      return <h4 key={key}>{content}</h4>;
    }
    case "paragraph":
      return <p key={key}>{renderInlines(block.inlines)}</p>;
    case "blockquote":
      return (
        <blockquote key={key}>
          {block.blocks.map((child, index) =>
            renderBlock(child, `${key}-child-${index}`),
          )}
        </blockquote>
      );
    case "code":
      return (
        <pre key={key}>
          <code>{block.text}</code>
        </pre>
      );
    case "list": {
      const seen = new Map<string, number>();
      const items = block.items.map((item) => {
        const base = item
          .map((inline) =>
            inline.type === "link" ? inline.label : inline.text,
          )
          .join("");
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        const itemKey =
          count === 0 ? `${key}-item-${base}` : `${key}-item-${base}-${count}`;
        return <li key={itemKey}>{renderInlines(item)}</li>;
      });
      return block.ordered ? (
        <ol key={key}>{items}</ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
  }
}

export function SafeTextView({ text }: { text: string }) {
  const blocks = parseResearchText(text);
  return (
    <div className="safe-text">
      {blocks.map((block, index) => renderBlock(block, `block-${index}`))}
    </div>
  );
}
