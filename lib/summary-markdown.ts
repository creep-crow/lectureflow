export type InlineNode =
  | { type: "text"; value: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "code"; value: string }
  | { type: "timestamp"; label: string; offsetMs: number }
  | { type: "break" };

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: InlineNode[] }
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "unordered-list"; items: InlineNode[][] }
  | { type: "ordered-list"; start: number; items: InlineNode[][] }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "code-block"; language: string; code: string }
  | { type: "hr" };

const TIMESTAMP_PATTERN =
  /\[(?:(\d{1,2}):([0-5]\d):([0-5]\d)|(\d{1,3}):([0-5]\d))\]/;

/**
 * Parses a timestamp string (`MM:SS`, `HH:MM:SS`, or bracketed `[MM:SS]`) into milliseconds.
 * Returns null if the format is invalid.
 */
export function parseTimestampToMs(raw: string): number | null {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  const parts = unwrapped.split(":");
  if (parts.length === 2) {
    if (!/^\d{1,3}$/.test(parts[0]) || !/^[0-5]\d$/.test(parts[1])) {
      return null;
    }
    const minutes = Number(parts[0]);
    const seconds = Number(parts[1]);
    return (minutes * 60 + seconds) * 1000;
  }
  if (parts.length === 3) {
    if (
      !/^\d{1,2}$/.test(parts[0]) ||
      !/^[0-5]\d$/.test(parts[1]) ||
      !/^[0-5]\d$/.test(parts[2])
    ) {
      return null;
    }
    const hours = Number(parts[0]);
    const minutes = Number(parts[1]);
    const seconds = Number(parts[2]);
    return (hours * 3600 + minutes * 60 + seconds) * 1000;
  }
  return null;
}

function formatTimestampLabel(
  h: string | undefined,
  m: string,
  s: string,
): string {
  if (h !== undefined) {
    return `${h.padStart(2, "0")}:${m.padStart(2, "0")}:${s.padStart(2, "0")}`;
  }
  return `${m.padStart(2, "0")}:${s.padStart(2, "0")}`;
}

function pushText(nodes: InlineNode[], value: string) {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === "text") {
    last.value += value;
  } else {
    nodes.push({ type: "text", value });
  }
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/**
 * Parses inline Markdown (inline code, timestamps, bold, italic) into AST nodes.
 * Preserves literal text and avoids interpreting underscores inside snake_case identifiers.
 */
export function parseInlineMarkdown(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let i = 0;

  while (i < text.length) {
    // Escaped punctuation
    if (
      text[i] === "\\" &&
      i + 1 < text.length &&
      /[\\`*_[\]#>+-]/.test(text[i + 1])
    ) {
      pushText(nodes, text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span: `...`
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        nodes.push({ type: "code", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
      pushText(nodes, "`");
      i += 1;
      continue;
    }

    // Timestamp citation: [MM:SS] or [HH:MM:SS]
    if (text[i] === "[") {
      const remaining = text.slice(i);
      const match = remaining.match(
        /^\[(?:(\d{1,2}):([0-5]\d):([0-5]\d)|(\d{1,3}):([0-5]\d))\]/,
      );
      if (match) {
        const offsetMs = parseTimestampToMs(match[0]);
        if (offsetMs !== null) {
          const label =
            match[1] !== undefined
              ? formatTimestampLabel(match[1], match[2], match[3])
              : formatTimestampLabel(undefined, match[4], match[5]);
          nodes.push({ type: "timestamp", label, offsetMs });
          i += match[0].length;
          continue;
        }
      }
    }

    // Bold + italic: ***...***
    if (text.startsWith("***", i)) {
      const end = text.indexOf("***", i + 3);
      if (end > i + 3) {
        const inner = text.slice(i + 3, end);
        if (inner.trim()) {
          nodes.push({
            type: "strong",
            children: [{ type: "em", children: parseInlineMarkdown(inner) }],
          });
          i = end + 3;
          continue;
        }
      }
    }

    // Bold: **...**
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        const inner = text.slice(i + 2, end);
        if (inner.trim()) {
          nodes.push({
            type: "strong",
            children: parseInlineMarkdown(inner),
          });
          i = end + 2;
          continue;
        }
      }
    }

    // Bold: __...__ (only at word boundaries to avoid snake_case)
    if (text.startsWith("__", i) && !isWordChar(text[i - 1])) {
      let searchFrom = i + 2;
      let end = -1;
      while (searchFrom < text.length) {
        const candidate = text.indexOf("__", searchFrom);
        if (candidate === -1) break;
        if (!isWordChar(text[candidate + 2])) {
          end = candidate;
          break;
        }
        searchFrom = candidate + 2;
      }
      if (end > i + 2) {
        const inner = text.slice(i + 2, end);
        if (inner.trim()) {
          nodes.push({
            type: "strong",
            children: parseInlineMarkdown(inner),
          });
          i = end + 2;
          continue;
        }
      }
    }

    // Italic: *...* (single asterisk, not followed by whitespace or another asterisk)
    if (text[i] === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
      let searchFrom = i + 1;
      let end = -1;
      while (searchFrom < text.length) {
        const candidate = text.indexOf("*", searchFrom);
        if (candidate === -1) break;
        if (text[candidate - 1] !== " " && text[candidate + 1] !== "*") {
          end = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (end > i + 1) {
        const inner = text.slice(i + 1, end);
        nodes.push({
          type: "em",
          children: parseInlineMarkdown(inner),
        });
        i = end + 1;
        continue;
      }
    }

    // Italic: _..._ (word-bounded to avoid snake_case)
    if (
      text[i] === "_" &&
      text[i + 1] !== "_" &&
      text[i + 1] !== " " &&
      !isWordChar(text[i - 1])
    ) {
      let searchFrom = i + 1;
      let end = -1;
      while (searchFrom < text.length) {
        const candidate = text.indexOf("_", searchFrom);
        if (candidate === -1) break;
        if (
          text[candidate - 1] !== " " &&
          text[candidate + 1] !== "_" &&
          !isWordChar(text[candidate + 1])
        ) {
          end = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (end > i + 1) {
        const inner = text.slice(i + 1, end);
        nodes.push({
          type: "em",
          children: parseInlineMarkdown(inner),
        });
        i = end + 1;
        continue;
      }
    }

    // Advance to next potential special character
    pushText(nodes, text[i]);
    i += 1;
  }

  return nodes;
}

function parseLinesWithBreaks(lines: string[]): InlineNode[] {
  const result: InlineNode[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    if (idx > 0) {
      result.push({ type: "break" });
    }
    const parsed = parseInlineMarkdown(lines[idx]);
    result.push(...parsed);
  }
  return result;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^```([A-Za-z0-9_-]*)\s*$/;
const HR_RE = /^(?:\*{3,}|-{3,}|_{3,})\s*$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*(\d+)\.\s+(.*)$/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;

function isBlockStart(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return (
    FENCE_RE.test(trimmed) ||
    HEADING_RE.test(trimmed) ||
    HR_RE.test(trimmed) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    BLOCKQUOTE_RE.test(trimmed)
  );
}

/**
 * Safely parses Markdown text into structured blocks without producing raw HTML.
 * Gracefully handles plain-text summaries with line breaks.
 */
export function parseSummaryMarkdown(input: string): MarkdownBlock[] {
  const normalized = input.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(FENCE_RE);
    if (fenceMatch) {
      const language = fenceMatch[1] || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith("```")) {
        i += 1;
      }
      blocks.push({
        type: "code-block",
        language,
        code: codeLines.join("\n"),
      });
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(HEADING_RE);
    if (headingMatch) {
      const level = Math.min(6, headingMatch[1].length) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | 6;
      blocks.push({
        type: "heading",
        level,
        children: parseInlineMarkdown(headingMatch[2]),
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = lines[i].trim().match(BLOCKQUOTE_RE);
        if (!qm) break;
        quoteLines.push(qm[1]);
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseSummaryMarkdown(quoteLines.join("\n")),
      });
      continue;
    }

    // Unordered list
    if (UL_RE.test(rawLine)) {
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const lm = lines[i].match(UL_RE);
        if (!lm) break;
        const itemLines = [lm[1]];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          !isBlockStart(lines[i])
        ) {
          itemLines.push(lines[i].trim());
          i += 1;
        }
        items.push(parseLinesWithBreaks(itemLines));
      }
      blocks.push({ type: "unordered-list", items });
      continue;
    }

    // Ordered list
    const olStart = rawLine.match(OL_RE);
    if (olStart) {
      const start = Number(olStart[1]) || 1;
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const lm = lines[i].match(OL_RE);
        if (!lm) break;
        const itemLines = [lm[2]];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          !isBlockStart(lines[i])
        ) {
          itemLines.push(lines[i].trim());
          i += 1;
        }
        items.push(parseLinesWithBreaks(itemLines));
      }
      blocks.push({ type: "ordered-list", start, items });
      continue;
    }

    // Paragraph (preserve soft line breaks for plain text summaries)
    const paraLines: string[] = [rawLine];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !isBlockStart(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({
      type: "paragraph",
      children: parseLinesWithBreaks(paraLines),
    });
  }

  return blocks;
}

function collectInlineTextRuns(
  nodes: readonly InlineNode[],
  runs: string[],
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "code":
        runs.push(node.value);
        break;
      case "timestamp":
        runs.push(node.label);
        break;
      case "strong":
      case "em":
        collectInlineTextRuns(node.children, runs);
        break;
      case "break":
        break;
    }
  }
}

function collectBlockTextRuns(
  blocks: readonly MarkdownBlock[],
  runs: string[],
): void {
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        collectInlineTextRuns(block.children, runs);
        break;
      case "unordered-list":
      case "ordered-list":
        for (const item of block.items) {
          collectInlineTextRuns(item, runs);
        }
        break;
      case "blockquote":
        collectBlockTextRuns(block.blocks, runs);
        break;
      case "code-block":
        runs.push(block.code);
        break;
      case "hr":
        break;
    }
  }
}

/**
 * Extracts visible text runs emitted by `SummaryMarkdown` in render order,
 * including timestamp labels, inline code, and fenced code blocks, while
 * excluding non-rendered Markdown syntax markers.
 */
export function collectSummaryMarkdownTextRuns(
  input: string | readonly MarkdownBlock[],
): string[] {
  const blocks =
    typeof input === "string" ? parseSummaryMarkdown(input) : input;
  const runs: string[] = [];
  collectBlockTextRuns(blocks, runs);
  return runs;
}

function collectInlineTimestampOffsets(
  nodes: readonly InlineNode[],
  offsets: Set<number>,
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "timestamp":
        offsets.add(node.offsetMs);
        break;
      case "strong":
      case "em":
        collectInlineTimestampOffsets(node.children, offsets);
        break;
      case "text":
      case "code":
      case "break":
        break;
    }
  }
}

function collectBlockTimestampOffsets(
  blocks: readonly MarkdownBlock[],
  offsets: Set<number>,
): void {
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        collectInlineTimestampOffsets(block.children, offsets);
        break;
      case "unordered-list":
      case "ordered-list":
        for (const item of block.items) {
          collectInlineTimestampOffsets(item, offsets);
        }
        break;
      case "blockquote":
        collectBlockTimestampOffsets(block.blocks, offsets);
        break;
      case "code-block":
      case "hr":
        break;
    }
  }
}

/**
 * Collects all parsed timestamp offsets (`offsetMs`) referenced by a summary
 * so parent views can scope `activeTimestampMs` per card.
 */
export function collectSummaryMarkdownTimestampOffsets(
  input: string | readonly MarkdownBlock[],
): Set<number> {
  const blocks =
    typeof input === "string" ? parseSummaryMarkdown(input) : input;
  const offsets = new Set<number>();
  collectBlockTimestampOffsets(blocks, offsets);
  return offsets;
}

export { TIMESTAMP_PATTERN };
