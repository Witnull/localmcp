import React, { useMemo } from "react";

function renderInline(text, keyPrefix = "in") {
  const str = String(text ?? "");
  const nodes = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(([^)]+)\))/g;
  let last = 0;
  let idx = 0;
  let m;
  while ((m = tokenRe.exec(str)) !== null) {
    if (m.index > last) {
      nodes.push(str.slice(last, m.index));
    }
    const tok = m[0];
    const key = `${keyPrefix}-${idx++}`;
    if (tok.startsWith("`") && tok.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded-[2px] border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[12.5px] text-foreground"
        >
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          {tok.slice(2, -2)}
        </strong>
      );
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {tok.slice(1, -1)}
        </em>
      );
    } else if (tok.startsWith("[")) {
      const closeBracket = tok.indexOf("](");
      const label = tok.slice(1, closeBracket);
      const href = tok.slice(closeBracket + 2, -1).trim();
      if (/^https?:\/\//i.test(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--hg-accent-text)] underline underline-offset-2 hover:opacity-80"
          >
            {label}
          </a>
        );
      } else {
        nodes.push(
          <span key={key} className="font-mono text-[12.5px] text-muted-foreground">
            {label}
          </span>
        );
      }
    }
    last = m.index + tok.length;
  }
  if (last < str.length) {
    nodes.push(str.slice(last));
  }
  return nodes;
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(line) {
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(line.trim());
}

function parseBlocks(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({ type: "heading", level: headingMatch[1].length, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim() !== "") {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", text: quoteLines.join(" ") });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const indent = lines[i].match(/^(\s*)/)[1].length;
        items.push({ indent, text: lines[i].replace(/^\s*[-*+]\s+/, "") });
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith(">") &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "p", text: paraLines.join(" ") });
    }
  }

  return blocks;
}

export function SkillMarkdownView({ markdown, onDoubleClick }) {
  const blocks = useMemo(() => parseBlocks(markdown), [markdown]);

  return (
    <div
      onDoubleClick={onDoubleClick}
      title="Double-click to edit in place"
      className="min-h-0 flex-1 cursor-text overflow-y-auto rounded-[3px] border border-border bg-background/80 px-5 py-4 text-[14px] leading-relaxed text-foreground/95 transition-colors hover:border-ring/50"
    >
      {blocks.length === 0 ? (
        <p className="italic text-muted-foreground">
          Empty instructions. Double-click here to start writing Markdown.
        </p>
      ) : (
        <div className="mx-auto flex max-w-[78ch] flex-col gap-3">
          {blocks.map((block, bIdx) => {
            if (block.type === "heading") {
              const cls =
                block.level === 1
                  ? "border-b border-border pb-1.5 text-[20px] font-semibold tracking-tight text-foreground"
                  : block.level === 2
                    ? "pt-2 text-[16.5px] font-semibold text-foreground"
                    : block.level === 3
                      ? "pt-1 text-[14.5px] font-semibold text-foreground"
                      : "text-[13.5px] font-semibold text-muted-foreground";
              return (
                <div key={bIdx} className={cls}>
                  {renderInline(block.text, `h-${bIdx}`)}
                </div>
              );
            }
            if (block.type === "hr") {
              return <hr key={bIdx} className="my-1 border-border" />;
            }
            if (block.type === "code") {
              return (
                <pre
                  key={bIdx}
                  className="overflow-x-auto rounded-[3px] border border-border bg-muted/50 px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed text-foreground"
                >
                  <code>{block.text}</code>
                </pre>
              );
            }
            if (block.type === "quote") {
              return (
                <blockquote
                  key={bIdx}
                  className="border-l-2 border-border pl-3 text-[13.5px] italic text-muted-foreground"
                >
                  {renderInline(block.text, `q-${bIdx}`)}
                </blockquote>
              );
            }
            if (block.type === "table") {
              return (
                <div key={bIdx} className="overflow-x-auto rounded-[3px] border border-border">
                  <table className="w-full border-collapse text-left text-[13px]">
                    <thead className="bg-muted/40">
                      <tr>
                        {block.headers.map((h, hi) => (
                          <th key={hi} className="border-b border-border px-3 py-1.5 font-semibold text-foreground">
                            {renderInline(h, `th-${bIdx}-${hi}`)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {block.rows.map((row, ri) => (
                        <tr key={ri} className="hover:bg-muted/20">
                          {row.map((cell, ci) => (
                            <td key={ci} className="px-3 py-1.5 align-top text-foreground/90">
                              {renderInline(cell, `td-${bIdx}-${ri}-${ci}`)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }
            if (block.type === "ul") {
              return (
                <ul key={bIdx} className="flex flex-col gap-1.5 pl-5 list-disc">
                  {block.items.map((item, ii) => (
                    <li
                      key={ii}
                      className={item.indent >= 2 ? "ml-4 list-[circle]" : ""}
                    >
                      {renderInline(item.text, `ul-${bIdx}-${ii}`)}
                    </li>
                  ))}
                </ul>
              );
            }
            if (block.type === "ol") {
              return (
                <ol key={bIdx} className="flex flex-col gap-1.5 pl-5 list-decimal">
                  {block.items.map((item, ii) => (
                    <li key={ii}>{renderInline(item, `ol-${bIdx}-${ii}`)}</li>
                  ))}
                </ol>
              );
            }
            return (
              <p key={bIdx} className="text-foreground/90">
                {renderInline(block.text, `p-${bIdx}`)}
              </p>
            );
          })}
        </div>
      )}
    </div>
  );
}
