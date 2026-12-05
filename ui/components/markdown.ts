import { copyToClipboard, el } from "../dom";

export interface MarkdownOptions {
  readonly onLink?: (url: string) => void;
}

const HEADING_PATTERN = /^(#{1,6})\s+(.*)$/;
const HORIZONTAL_RULE_PATTERN = /^(-{3,}|\*{3,}|_{3,})$/;
const LIST_ITEM_PATTERN = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/;
const ITALIC_PREV_PATTERN = /[\s([{"']/;
const TABLE_SEPARATOR_CELL_PATTERN = /^:?-{2,}:?$/;
const MAX_INLINE_DEPTH = 8;
const MARKDOWN_CACHE_LIMIT = 256;
const MAX_MEMOIZED_BLOCK_LENGTH = 8_192;

interface ListItemMatch {
  readonly indent: number;
  readonly ordered: boolean;
  readonly text: string;
}

interface DelimiterFinderState {
  next: number;
  exhausted: boolean;
}

interface MarkdownCacheEntry {
  readonly text: string;
  readonly node: HTMLElement;
}

type TableAlignment = "left" | "right" | "center" | null;

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Creates a forward-only delimiter finder.
 *
 * Both `indexOf` calls and the scan position advance monotonically, so every
 * needle is scanned at most once per inline block. This keeps pathological
 * inputs (thousands of unclosed `[` or backticks) linear instead of O(n²).
 */
function createDelimiterFinder(text: string): (needle: string, from: number) => number {
  const states = new Map<string, DelimiterFinderState>();
  return (needle: string, from: number): number => {
    let state = states.get(needle);
    if (!state) {
      state = { next: -1, exhausted: false };
      states.set(needle, state);
    }
    if (state.exhausted) return -1;
    if (state.next !== -1 && state.next >= from) return state.next;

    const found = text.indexOf(needle, Math.max(0, from));
    state.next = found;
    if (found === -1) state.exhausted = true;
    return found;
  };
}

function appendInline(parent: HTMLElement, text: string, opts?: MarkdownOptions, depth = 0): void {
  if (text.length === 0) return;
  if (depth > MAX_INLINE_DEPTH) {
    parent.append(document.createTextNode(text));
    return;
  }

  const find = createDelimiterFinder(text);
  let segmentStart = 0;
  let i = 0;

  const flush = (end: number): void => {
    if (end > segmentStart) {
      parent.append(document.createTextNode(text.slice(segmentStart, end)));
      segmentStart = end;
    }
  };

  while (i < text.length) {
    const ch = text.charAt(i);

    // Inline code `...`
    if (ch === "`") {
      const end = find("`", i + 1);
      if (end !== -1) {
        flush(i);
        parent.append(el("code", "md-code", text.slice(i + 1, end)));
        i = end + 1;
        segmentStart = i;
        continue;
      }
    }

    // Link [label](url)
    if (ch === "[") {
      const closeBracket = find("]", i + 1);
      if (closeBracket !== -1 && text.charAt(closeBracket + 1) === "(") {
        const closeParen = find(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHttpUrl(url)) {
            flush(i);
            const a = document.createElement("a");
            a.className = "md-link";
            a.href = url;
            a.rel = "noopener noreferrer";
            a.target = "_blank";
            a.textContent = label || url;
            parent.append(a);
            i = closeParen + 1;
            segmentStart = i;
            continue;
          }
        }
      }
    }

    // Bold **...**
    if (ch === "*" && text.charAt(i + 1) === "*") {
      const end = find("**", i + 2);
      if (end !== -1 && end > i + 2) {
        flush(i);
        const strong = document.createElement("strong");
        appendInline(strong, text.slice(i + 2, end), opts, depth + 1);
        parent.append(strong);
        i = end + 2;
        segmentStart = i;
        continue;
      }
    }

    // Italic *...* or _..._
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? text.charAt(i - 1) : " ";
      const next = text.charAt(i + 1);
      if (
        next !== "" &&
        next !== " " &&
        next !== ch &&
        (ch === "*" || ITALIC_PREV_PATTERN.test(prev))
      ) {
        const end = find(ch, i + 1);
        if (end !== -1 && end > i + 1 && text.charAt(end - 1) !== " ") {
          flush(i);
          const em = document.createElement("em");
          appendInline(em, text.slice(i + 1, end), opts, depth + 1);
          parent.append(em);
          i = end + 1;
          segmentStart = i;
          continue;
        }
      }
    }

    i += 1;
  }

  flush(text.length);
}

function hasUnescapedPipe(line: string): boolean {
  let escaped = false;
  for (const ch of line) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") return true;
  }
  return false;
}

function stripOuterPipes(line: string): string {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  return trimmed;
}

function parseTableRow(line: string): string[] {
  const body = stripOuterPipes(line);
  const cells: string[] = [];
  let current = "";
  let escaped = false;

  for (const ch of body) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (escaped) current += "\\";
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  const trimmed = line.trim();
  if (!hasUnescapedPipe(trimmed)) return null;
  const cells = parseTableRow(trimmed);
  if (cells.length === 0) return null;

  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_SEPARATOR_CELL_PATTERN.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return alignments;
}

function isTableStart(lines: readonly string[], start: number): boolean {
  const header = lines[start];
  const separator = lines[start + 1];
  if (header === undefined || separator === undefined) return false;
  if (!hasUnescapedPipe(header)) return false;

  const alignments = parseTableAlignments(separator);
  if (!alignments) return false;
  return parseTableRow(header).length === alignments.length;
}

function matchListItem(line: string): ListItemMatch | null {
  const match = LIST_ITEM_PATTERN.exec(line);
  if (!match) return null;

  const rawIndent = match[1] ?? "";
  let indent = 0;
  for (const ch of rawIndent) {
    indent += ch === "\t" ? 4 : 1;
  }
  const marker = match[2] ?? "-";
  return { indent, ordered: /^\d/.test(marker), text: match[3] ?? "" };
}

function isHorizontalRule(trimmed: string): boolean {
  return HORIZONTAL_RULE_PATTERN.test(trimmed);
}

function findBlockEnd(lines: readonly string[], start: number): number {
  const line = lines[start] ?? "";
  const trimmed = line.trim();

  if (trimmed.length === 0) return start + 1;

  // Fenced code block ```
  if (trimmed.startsWith("```")) {
    for (let i = start + 1; i < lines.length; i += 1) {
      if ((lines[i] ?? "").trim().startsWith("```")) return i + 1;
    }
    return lines.length;
  }

  if (isHorizontalRule(trimmed)) return start + 1;
  if (HEADING_PATTERN.test(trimmed)) return start + 1;

  // Blockquote
  if (trimmed.startsWith(">")) {
    let i = start + 1;
    while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) i += 1;
    return i;
  }

  // GFM pipe table
  if (isTableStart(lines, start)) {
    let i = start + 2;
    while (i < lines.length) {
      const row = lines[i] ?? "";
      if (row.trim().length === 0 || !hasUnescapedPipe(row)) break;
      i += 1;
    }
    return i;
  }

  // Lists
  if (matchListItem(line)) {
    let i = start + 1;
    while (i < lines.length && matchListItem(lines[i] ?? "")) i += 1;
    return i;
  }

  // Paragraph
  let i = start + 1;
  while (i < lines.length) {
    const current = lines[i] ?? "";
    const currentTrim = current.trim();
    if (
      currentTrim.length === 0 ||
      currentTrim.startsWith("```") ||
      currentTrim.startsWith(">") ||
      HEADING_PATTERN.test(currentTrim) ||
      isHorizontalRule(currentTrim) ||
      matchListItem(current) !== null ||
      isTableStart(lines, i)
    ) {
      break;
    }
    i += 1;
  }
  return i;
}

function buildCodeBlock(lines: readonly string[], start: number, end: number): HTMLElement {
  const firstTrim = (lines[start] ?? "").trim();
  const lang = firstTrim.slice(3).trim();
  const lastLineIndex = end - 1;
  const hasClosingFence =
    lastLineIndex > start && (lines[lastLineIndex] ?? "").trim().startsWith("```");
  const codeLines = lines.slice(start + 1, hasClosingFence ? lastLineIndex : end);
  const codeText = codeLines.join("\n");

  const wrap = el("div", "md-pre-wrap");
  const bar = el("div", "md-pre-bar");
  bar.append(el("span", "muted mono", lang || "code"));
  const copyBtn = el("button", "btn btn-sm btn-ghost md-copy", "Copy");
  copyBtn.type = "button";
  bar.append(copyBtn);

  const pre = el("pre", "md-pre mono");
  const codeEl = document.createElement("code");
  codeEl.textContent = codeText;
  pre.append(codeEl);
  wrap.append(bar, pre);
  return wrap;
}

function createListItem(text: string, opts?: MarkdownOptions): HTMLLIElement {
  const li = document.createElement("li");
  appendInline(li, text, opts);
  return li;
}

interface ListLevel {
  readonly indent: number;
  readonly list: HTMLUListElement | HTMLOListElement;
  lastLi: HTMLLIElement;
}

function buildList(
  lines: readonly string[],
  start: number,
  end: number,
  first: ListItemMatch,
  opts?: MarkdownOptions,
): HTMLUListElement | HTMLOListElement {
  const rootList = document.createElement(first.ordered ? "ol" : "ul");
  const firstLi = createListItem(first.text, opts);
  rootList.append(firstLi);
  const stack: ListLevel[] = [{ indent: first.indent, list: rootList, lastLi: firstLi }];

  for (let i = start + 1; i < end; i += 1) {
    const item = matchListItem(lines[i] ?? "");
    if (!item) break;

    while (stack.length > 1 && item.indent < (stack[stack.length - 1]?.indent ?? 0)) {
      stack.pop();
    }
    const level = stack[stack.length - 1];
    if (!level) break;

    if (item.indent > level.indent) {
      const nested = document.createElement(item.ordered ? "ol" : "ul");
      const li = createListItem(item.text, opts);
      nested.append(li);
      level.lastLi.append(nested);
      stack.push({ indent: item.indent, list: nested, lastLi: li });
    } else {
      const li = createListItem(item.text, opts);
      level.list.append(li);
      level.lastLi = li;
    }
  }

  return rootList;
}

function buildTable(
  lines: readonly string[],
  start: number,
  end: number,
  opts?: MarkdownOptions,
): HTMLElement {
  const headers = parseTableRow(lines[start] ?? "");
  const alignments = parseTableAlignments(lines[start + 1] ?? "") ?? [];

  const table = el("table", "md-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (let c = 0; c < headers.length; c += 1) {
    const th = document.createElement("th");
    const align = alignments[c];
    if (align) th.style.textAlign = align;
    appendInline(th, headers[c] ?? "", opts);
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (let i = start + 2; i < end; i += 1) {
    const cells = parseTableRow(lines[i] ?? "");
    const tr = document.createElement("tr");
    for (let c = 0; c < headers.length; c += 1) {
      const td = document.createElement("td");
      const align = alignments[c];
      if (align) td.style.textAlign = align;
      appendInline(td, cells[c] ?? "", opts);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  return table;
}

function buildBlock(
  lines: readonly string[],
  start: number,
  end: number,
  opts?: MarkdownOptions,
): HTMLElement {
  const line = lines[start] ?? "";
  const trimmed = line.trim();

  if (trimmed.startsWith("```")) return buildCodeBlock(lines, start, end);
  if (isHorizontalRule(trimmed)) return document.createElement("hr");

  const headingMatch = HEADING_PATTERN.exec(trimmed);
  if (headingMatch) {
    const level = Math.min(6, (headingMatch[1] ?? "#").length);
    const heading = document.createElement(`h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
    appendInline(heading, headingMatch[2] ?? "", opts);
    return heading;
  }

  if (trimmed.startsWith(">")) {
    const quoteLines: string[] = [];
    for (let i = start; i < end; i += 1) {
      quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
    }
    const quote = document.createElement("blockquote");
    const paragraph = document.createElement("p");
    appendInline(paragraph, quoteLines.join(" "), opts);
    quote.append(paragraph);
    return quote;
  }

  if (isTableStart(lines, start)) return buildTable(lines, start, end, opts);

  const firstList = matchListItem(line);
  if (firstList) return buildList(lines, start, end, firstList, opts);

  const paragraphLines: string[] = [];
  for (let i = start; i < end; i += 1) {
    const current = (lines[i] ?? "").trim();
    if (current.length > 0) paragraphLines.push(current);
  }
  const paragraph = document.createElement("p");
  appendInline(paragraph, paragraphLines.join(" "), opts);
  return paragraph;
}

function bindInteractive(node: HTMLElement, opts?: MarkdownOptions): void {
  for (const link of node.querySelectorAll<HTMLAnchorElement>("a.md-link")) {
    const url = link.getAttribute("href") ?? "";
    link.addEventListener("click", (ev) => {
      if (!opts?.onLink) return;
      ev.preventDefault();
      opts.onLink(url);
    });
  }

  for (const button of node.querySelectorAll<HTMLButtonElement>("button.md-copy")) {
    button.addEventListener("click", () => {
      const code = button.closest(".md-pre-wrap")?.querySelector("code");
      copyToClipboard(code?.textContent ?? "", button, "Copy");
    });
  }
}

const blockCache = new Map<string, MarkdownCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

function hashBlock(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function takeCachedBlock(key: string, text: string): HTMLElement | null {
  const entry = blockCache.get(key);
  if (!entry || entry.text !== text) return null;

  // Refresh LRU position.
  blockCache.delete(key);
  blockCache.set(key, entry);
  cacheHits += 1;
  return entry.node.cloneNode(true) as HTMLElement;
}

function storeCachedBlock(key: string, text: string, node: HTMLElement): void {
  blockCache.delete(key);
  blockCache.set(key, { text, node: node.cloneNode(true) as HTMLElement });
  while (blockCache.size > MARKDOWN_CACHE_LIMIT) {
    const oldest = blockCache.keys().next();
    if (oldest.done === true) break;
    blockCache.delete(oldest.value);
  }
  cacheMisses += 1;
}

/** Clears the block-level render cache. Intended for tests and memory-sensitive resets. */
export function clearMarkdownCache(): void {
  blockCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

/** Returns cache counters so tests can assert block memoization reuse. */
export function getMarkdownCacheStats(): {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
} {
  return { size: blockCache.size, hits: cacheHits, misses: cacheMisses };
}

export function renderMarkdown(src: string, opts?: MarkdownOptions): HTMLElement {
  const root = el("div", "md");
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let idx = 0;

  while (idx < lines.length) {
    if ((lines[idx] ?? "").trim().length === 0) {
      idx += 1;
      continue;
    }

    const end = findBlockEnd(lines, idx);
    if (end <= idx) {
      idx += 1;
      continue;
    }

    // Very large blocks are rendered without memoization to bound cache memory
    // and avoid cloning multi-kilobyte DOM subtrees on every poll.
    let blockLength = end - idx - 1;
    for (let i = idx; i < end; i += 1) {
      blockLength += (lines[i] ?? "").length;
    }
    const blockText =
      blockLength <= MAX_MEMOIZED_BLOCK_LENGTH ? lines.slice(idx, end).join("\n") : null;

    let node: HTMLElement;
    if (blockText !== null) {
      const key = hashBlock(blockText);
      const cached = takeCachedBlock(key, blockText);
      if (cached) {
        node = cached;
      } else {
        node = buildBlock(lines, idx, end, opts);
        storeCachedBlock(key, blockText, node);
      }
    } else {
      node = buildBlock(lines, idx, end, opts);
    }

    bindInteractive(node, opts);
    root.append(node);
    idx = end;
  }

  return root;
}
