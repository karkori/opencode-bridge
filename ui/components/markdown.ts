import { copyToClipboard, el } from "../dom";

export interface MarkdownOptions {
  readonly onLink?: (url: string) => void;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function appendInline(parent: HTMLElement, text: string, opts?: MarkdownOptions): void {
  let i = 0;
  let buf = "";

  const flush = (): void => {
    if (buf.length > 0) {
      parent.append(document.createTextNode(buf));
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i] ?? "";

    // Inline code `...`
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end !== -1) {
        flush();
        parent.append(el("code", "md-code", text.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    }

    // Link [label](url)
    if (ch === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHttpUrl(url)) {
            flush();
            const a = document.createElement("a");
            a.className = "md-link";
            a.href = url;
            a.rel = "noopener noreferrer";
            a.target = "_blank";
            a.textContent = label || url;
            a.addEventListener("click", (ev) => {
              if (opts?.onLink) {
                ev.preventDefault();
                opts.onLink(url);
              }
            });
            parent.append(a);
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold **...**
    if (ch === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end !== -1 && end > i + 2) {
        flush();
        const strong = document.createElement("strong");
        appendInline(strong, text.slice(i + 2, end), opts);
        parent.append(strong);
        i = end + 2;
        continue;
      }
    }

    // Italic *...* or _..._
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? (text[i - 1] ?? " ") : " ";
      const next = text[i + 1] ?? " ";
      if (next !== " " && next !== ch && (ch === "*" || /\s|[([{"']/.test(prev))) {
        const end = text.indexOf(ch, i + 1);
        if (end !== -1 && end > i + 1 && text[end - 1] !== " ") {
          flush();
          const em = document.createElement("em");
          appendInline(em, text.slice(i + 1, end), opts);
          parent.append(em);
          i = end + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flush();
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function matchListItem(
  line: string,
): { readonly indent: number; readonly ordered: boolean; readonly text: string } | null {
  const m = /^( *)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  const indent = (m[1] ?? "").length;
  const marker = m[2] ?? "-";
  const ordered = /^\d/.test(marker);
  return { indent, ordered, text: m[3] ?? "" };
}

export function renderMarkdown(src: string, opts?: MarkdownOptions): HTMLElement {
  const root = el("div", "md");
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      idx += 1;
      continue;
    }

    // Fenced code block ```
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !(lines[idx] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[idx] ?? "");
        idx += 1;
      }
      if (idx < lines.length) idx += 1; // skip closing ```

      const codeText = codeLines.join("\n");
      const wrap = el("div", "md-pre-wrap");
      const bar = el("div", "md-pre-bar");
      bar.append(el("span", "muted mono", lang || "code"));
      const copyBtn = el("button", "btn btn-sm btn-ghost", "Copy");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyToClipboard(codeText, copyBtn, "Copy"));
      bar.append(copyBtn);

      const pre = el("pre", "md-pre mono");
      const codeEl = document.createElement("code");
      codeEl.textContent = codeText;
      pre.append(codeEl);
      wrap.append(bar, pre);
      root.append(wrap);
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      root.append(document.createElement("hr"));
      idx += 1;
      continue;
    }

    // ATX heading
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(6, (headingMatch[1] ?? "#").length);
      const h = document.createElement(`h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
      appendInline(h, headingMatch[2] ?? "", opts);
      root.append(h);
      idx += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const bqLines: string[] = [];
      while (idx < lines.length && (lines[idx] ?? "").trim().startsWith(">")) {
        bqLines.push((lines[idx] ?? "").trim().replace(/^>\s?/, ""));
        idx += 1;
      }
      const bq = document.createElement("blockquote");
      const p = document.createElement("p");
      appendInline(p, bqLines.join(" "), opts);
      bq.append(p);
      root.append(bq);
      continue;
    }

    // GFM pipe table
    if (trimmed.includes("|") && idx + 1 < lines.length && isTableSeparator(lines[idx + 1] ?? "")) {
      const headers = parseTableRow(trimmed);
      idx += 2;
      const table = el("table", "md-table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const hCell of headers) {
        const th = document.createElement("th");
        appendInline(th, hCell, opts);
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);

      const tbody = document.createElement("tbody");
      while (idx < lines.length) {
        const rowLine = (lines[idx] ?? "").trim();
        if (!rowLine.includes("|") || rowLine.length === 0) break;
        const cells = parseTableRow(rowLine);
        const tr = document.createElement("tr");
        for (let c = 0; c < headers.length; c++) {
          const td = document.createElement("td");
          appendInline(td, cells[c] ?? "", opts);
          tr.append(td);
        }
        tbody.append(tr);
        idx += 1;
      }
      table.append(tbody);
      root.append(table);
      continue;
    }

    // Lists (1 nesting level by indent)
    const firstList = matchListItem(line);
    if (firstList) {
      const rootList = document.createElement(firstList.ordered ? "ol" : "ul");
      const baseIndent = firstList.indent;
      let lastLi: HTMLLIElement | null = null;
      let nestedList: HTMLUListElement | HTMLOListElement | null = null;

      while (idx < lines.length) {
        const item = matchListItem(lines[idx] ?? "");
        if (!item) break;
        if (item.indent > baseIndent + 1 && lastLi) {
          if (!nestedList) {
            nestedList = document.createElement(item.ordered ? "ol" : "ul");
            lastLi.append(nestedList);
          }
          const subLi = document.createElement("li");
          appendInline(subLi, item.text, opts);
          nestedList.append(subLi);
        } else {
          nestedList = null;
          const li = document.createElement("li");
          appendInline(li, item.text, opts);
          rootList.append(li);
          lastLi = li;
        }
        idx += 1;
      }
      root.append(rootList);
      continue;
    }

    // Paragraph (collect contiguous plain lines)
    const pLines: string[] = [];
    while (idx < lines.length) {
      const cur = lines[idx] ?? "";
      const curTrim = cur.trim();
      if (
        curTrim.length === 0 ||
        curTrim.startsWith("```") ||
        curTrim.startsWith(">") ||
        /^(#{1,6})\s+/.test(curTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        matchListItem(cur) !== null
      ) {
        break;
      }
      pLines.push(curTrim);
      idx += 1;
    }
    const p = document.createElement("p");
    appendInline(p, pLines.join(" "), opts);
    root.append(p);
  }

  return root;
}
