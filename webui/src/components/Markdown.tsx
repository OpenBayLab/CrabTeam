import { Choice } from "./Choice";
import type { ReactNode } from "react";
import { matchMentionAt, mentionKeys } from "../derive";
import type { Project } from "../types";

const ESCAPABLE = /^[\\`*_{}[\]()#+\-.!|~>]$/;
const WORD_CH = /[\p{L}\p{N}]/u;

function safeHref(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return "";
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : "";
}

function expandTabs(value: string): string {
  return value.replace(/\t/g, "    ");
}

function leadingIndent(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") cols += 1;
    else if (line[i] === "\t") cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

function stripIndent(line: string, cols: number): string {
  let rem = cols;
  let i = 0;
  while (i < line.length && rem > 0) {
    if (line[i] === " ") {
      rem -= 1;
      i += 1;
    } else if (line[i] === "\t") {
      rem -= 4;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function skipCodeSpan(src: string, from: number): number {
  let ticks = 0;
  while (src[from + ticks] === "`") ticks += 1;
  let j = from + ticks;
  while (j < src.length) {
    if (src[j] === "`") {
      let close = 0;
      while (src[j + close] === "`") close += 1;
      if (close === ticks) return j + close;
      j += close;
      continue;
    }
    j += 1;
  }
  return -1;
}

function findCloseBracket(src: string, openAt: number): number {
  let depth = 1;
  let i = openAt + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const jumped = skipCodeSpan(src, i);
      if (jumped > 0) {
        i = jumped;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function parseLinkDest(src: string, openParen: number): { dest: string; title: string; end: number } | null {
  let i = openParen + 1;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  if (i >= src.length) return null;
  let dest = "";
  if (src[i] === "<") {
    i += 1;
    while (i < src.length && src[i] !== ">" && src[i] !== "\n") {
      if (src[i] === "\\" && i + 1 < src.length) {
        dest += src[i + 1];
        i += 2;
        continue;
      }
      dest += src[i];
      i += 1;
    }
    if (src[i] !== ">") return null;
    i += 1;
  } else {
    let parens = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\n" || ch === " " || ch === "\t") break;
      if (ch === "\\" && i + 1 < src.length && ESCAPABLE.test(src[i + 1])) {
        dest += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") parens += 1;
      else if (ch === ")") {
        if (parens === 0) break;
        parens -= 1;
      }
      dest += ch;
      i += 1;
    }
  }
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  let title = "";
  if (src[i] === "\"" || src[i] === "'") {
    const quote = src[i];
    i += 1;
    while (i < src.length && src[i] !== quote && src[i] !== "\n") {
      if (src[i] === "\\" && i + 1 < src.length) {
        title += src[i + 1];
        i += 2;
        continue;
      }
      title += src[i];
      i += 1;
    }
    if (src[i] !== quote) return null;
    i += 1;
    while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  }
  if (src[i] !== ")") return null;
  return { dest, title, end: i + 1 };
}

function trimBareUrl(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    if (/[.,;:!?'"]$/.test(url)) {
      url = url.slice(0, -1);
      continue;
    }
    if (url.endsWith(")")) {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (url.endsWith("]")) {
      const opens = (url.match(/\[/g) || []).length;
      const closes = (url.match(/\]/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function findEmphasisClose(src: string, from: number, ch: "*" | "_" | "~", len: number): number {
  let i = from;
  while (i < src.length) {
    const cur = src[i];
    if (cur === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (cur === "`") {
      const jumped = skipCodeSpan(src, i);
      if (jumped > 0) {
        i = jumped;
        continue;
      }
    }
    if (cur === ch) {
      let run = 0;
      while (src[i + run] === ch) run += 1;
      if (run >= len) {
        if (len === 1 && run > 1 && ch !== "~") {
          i += run;
          continue;
        }
        const closeAt = i + run - len;
        const prev = src[closeAt - 1] || "";
        const after = src[closeAt + len] || "";
        // 遵循 GFM 词内下划线规则：路径或标识符中的 a_b_c 两侧为字母数字，绝不能拆成斜体。
        const boundaryOk = ch !== "_" || !after || !WORD_CH.test(after);
        if (prev && !/\s/.test(prev) && boundaryOk) return closeAt;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseInline(src: string, keys: string[], allowLinks = true): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = "";
  let k = 0;
  const flush = () => {
    if (!plain) return;
    out.push(plain);
    plain = "";
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") {
      flush();
      out.push(<br key={`br-${k += 1}`} />);
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.test(src[i + 1])) {
      plain += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (src[i + ticks] === "`") ticks += 1;
      const end = skipCodeSpan(src, i);
      if (end > 0) {
        let code = src.slice(i + ticks, end - ticks).replace(/\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) {
          code = code.slice(1, -1);
        }
        flush();
        out.push(<code className="md-code" key={`c-${k += 1}`}>{code}</code>);
        i = end;
        continue;
      }
      plain += src.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if (ch === "@") {
      const hit = matchMentionAt(src, i, keys);
      if (hit) {
        flush();
        out.push(<span className="at" key={`at-${k += 1}`}>{`@${hit}`}</span>);
        i += hit.length + 1;
        continue;
      }
    }
    if (allowLinks && ch === "[") {
      const closeBracket = findCloseBracket(src, i);
      if (closeBracket > i + 1 && src[closeBracket + 1] === "(") {
        const parsed = parseLinkDest(src, closeBracket + 1);
        if (parsed) {
          const label = src.slice(i + 1, closeBracket);
          const href = safeHref(parsed.dest);
          flush();
          if (href) {
            out.push(
              <a
                className="md-a"
                key={`a-${k += 1}`}
                href={href}
                title={parsed.title || undefined}
                target="_blank"
                rel="noopener noreferrer"
              >
                {parseInline(label, keys, false)}
              </a>,
            );
          } else {
            out.push(<span key={`s-${k += 1}`}>{parseInline(label, keys, false)}</span>);
          }
          i = parsed.end;
          continue;
        }
      }
    }
    if (allowLinks && ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^>\s]+)>/i.exec(src.slice(i));
      if (auto) {
        const href = safeHref(auto[1]);
        if (href) {
          flush();
          out.push(
            <a className="md-a" key={`au-${k += 1}`} href={href} target="_blank" rel="noopener noreferrer">
              {auto[1].replace(/^mailto:/i, "")}
            </a>,
          );
          i += auto[0].length;
          continue;
        }
      }
    }
    if (allowLinks && (src.startsWith("https://", i) || src.startsWith("http://", i))) {
      const prev = i > 0 ? src[i - 1] : "";
      if (!prev || /[\s([<{'"，。；：！？、（）【】《》「」『』“”‘’]/.test(prev)) {
        // 中文消息常在裸 URL 后直接紧跟全角标点或括号，需在全角标点前截断避免污染 href。
        const match = /^https?:\/\/[^\s<>，。；：！？、（）【】《》「」『』“”‘’]+/.exec(src.slice(i));
        if (match) {
          const url = trimBareUrl(match[0]);
          const href = safeHref(url);
          if (url.length > 8 && href) {
            flush();
            out.push(
              <a className="md-a" key={`u-${k += 1}`} href={href} target="_blank" rel="noopener noreferrer">
                {url}
              </a>,
            );
            i += url.length;
            continue;
          }
        }
      }
    }
    if (ch === "~" && src[i + 1] === "~" && src[i + 2] && !/\s/.test(src[i + 2]) && src[i + 2] !== "~") {
      const closeAt = findEmphasisClose(src, i + 2, "~", 2);
      if (closeAt > 0) {
        flush();
        out.push(<del key={`d-${k += 1}`}>{parseInline(src.slice(i + 2, closeAt), keys, allowLinks)}</del>);
        i = closeAt + 2;
        continue;
      }
    }
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? src[i - 1] : "";
      const canOpen = ch === "*" || !prev || !WORD_CH.test(prev);
      if (canOpen) {
        let run = 0;
        while (src[i + run] === ch) run += 1;
        const lengths = run >= 3 ? [3, 2, 1] : run === 2 ? [2, 1] : [1];
        let matched = false;
        for (const len of lengths) {
          const next = src[i + len] || "";
          if (!next || /\s/.test(next) || (len === run ? false : next === ch)) continue;
          const closeAt = findEmphasisClose(src, i + len, ch, len);
          if (closeAt > 0) {
            const inner = parseInline(src.slice(i + len, closeAt), keys, allowLinks);
            flush();
            if (len === 3) out.push(<strong key={`bi-${k += 1}`}><em>{inner}</em></strong>);
            else if (len === 2) out.push(<strong key={`b-${k += 1}`}>{inner}</strong>);
            else out.push(<em key={`i-${k += 1}`}>{inner}</em>);
            i = closeAt + len;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

function isHrLine(line: string): boolean {
  return /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line);
}

function matchFence(line: string): { ch: string; len: number; lang: string } | null {
  const match = /^\s{0,3}(`{3,}|~{3,})([^`~]*)$/.exec(line);
  if (!match) return null;
  return { ch: match[1][0], len: match[1].length, lang: match[2].trim().split(/\s+/)[0] || "" };
}

function matchHeading(line: string): { level: number; text: string } | null {
  const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  if (!match) return null;
  return { level: match[1].length, text: match[2] };
}

type ListHit = {
  indent: number;
  contentIndent: number;
  ordered: boolean;
  start: number;
  content: string;
};

function matchListLine(line: string): ListHit | null {
  if (isHrLine(line)) return null;
  const ul = /^(\s*)([-*+])\s+(.*)$/.exec(line);
  if (ul) {
    const indent = expandTabs(ul[1]).length;
    return { indent, contentIndent: indent + 2, ordered: false, start: 1, content: ul[3] };
  }
  const ol = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(line);
  if (ol) {
    const indent = expandTabs(ol[1]).length;
    return {
      indent,
      contentIndent: indent + ol[2].length + 2,
      ordered: true,
      start: Number(ol[2]) || 1,
      content: ol[3],
    };
  }
  return null;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let cur = "";
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
      if (trimmed[i + 1] === "|") cur += "|";
      else cur += trimmed.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (trimmed[i] === "`") {
      const end = skipCodeSpan(trimmed, i);
      if (end > 0) {
        cur += trimmed.slice(i, end);
        i = end;
        continue;
      }
    }
    if (trimmed[i] === "|") {
      cells.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    cur += trimmed[i];
    i += 1;
  }
  cells.push(cur);
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells;
}

type Align = "left" | "center" | "right" | undefined;

function parseTableAlign(delimLine: string, expectedCols: number): Align[] | null {
  if (!delimLine.includes("|") || expectedCols < 1) return null;
  const cells = splitTableCells(delimLine);
  if (cells.length !== expectedCols) return null;
  const aligns: Align[] = [];
  for (const raw of cells) {
    const c = raw.trim();
    if (!/^:?-+:?$/.test(c)) return null;
    if (c.startsWith(":") && c.endsWith(":")) aligns.push("center");
    else if (c.endsWith(":")) aligns.push("right");
    else if (c.startsWith(":")) aligns.push("left");
    else aligns.push(undefined);
  }
  return aligns;
}

function hasTableHeader(lines: string[], idx: number): { headers: string[]; aligns: Align[] } | null {
  if (idx + 1 >= lines.length || !lines[idx].includes("|")) return null;
  const headers = splitTableCells(lines[idx]);
  const aligns = parseTableAlign(lines[idx + 1], headers.length);
  return aligns ? { headers, aligns } : null;
}

function isSimpleItem(itemLines: string[]): boolean {
  if (itemLines.length === 0) return true;
  return itemLines.every((line, idx) => (
    line.trim() !== ""
    && !matchFence(line)
    && !matchHeading(line)
    && !isHrLine(line)
    && !/^\s{0,3}>/.test(line)
    && !matchListLine(line)
    && !hasTableHeader(itemLines, idx)
  ));
}

function renderHeading(level: number, children: ReactNode[], key: string): ReactNode {
  // 页面顶栏标题独占 h1（无障碍地标与端到端测试均依赖唯一 level-1 heading），消息内标题从 h3 起映射避免冲撞文档大纲。
  if (level === 1) return <h3 className="md-h md-h1" key={key}>{children}</h3>;
  if (level === 2) return <h4 className="md-h md-h2" key={key}>{children}</h4>;
  if (level === 3) return <h5 className="md-h md-h3" key={key}>{children}</h5>;
  return <h6 className={`md-h md-h${level}`} key={key}>{children}</h6>;
}

function parseBlocks(raw: string, keys: string[]): ReactNode[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let b = 0;
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim()) {
      idx += 1;
      continue;
    }

    const fence = matchFence(line);
    if (fence) {
      const closer = new RegExp(`^\\s{0,3}${fence.ch}{${fence.len},}\\s*$`);
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !closer.test(lines[idx])) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push(
        <pre className="md-pre" key={`pre-${b += 1}`}>
          {fence.lang ? <span className="md-lang">{fence.lang}</span> : null}
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push(renderHeading(heading.level, parseInline(heading.text, keys), `h-${b += 1}`));
      idx += 1;
      continue;
    }

    if (isHrLine(line)) {
      blocks.push(<hr className="md-hr" key={`hr-${b += 1}`} />);
      idx += 1;
      continue;
    }

    const tbl = hasTableHeader(lines, idx);
    if (tbl) {
      idx += 2;
      const rows: string[][] = [];
      while (idx < lines.length) {
        const cur = lines[idx];
        if (!cur.trim() || !cur.includes("|") || matchFence(cur) || matchHeading(cur) || isHrLine(cur) || /^\s{0,3}>/.test(cur)) {
          break;
        }
        rows.push(splitTableCells(cur));
        idx += 1;
      }
      blocks.push(
        <div className="md-tbl" key={`tbl-${b += 1}`}>
          <table>
            <thead>
              <tr>
                {tbl.headers.map((cell, cIdx) => (
                  <th key={cIdx} scope="col" style={tbl.aligns[cIdx] ? { textAlign: tbl.aligns[cIdx] } : undefined}>
                    {parseInline(cell.trim(), keys)}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length ? (
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {tbl.headers.map((_, cIdx) => (
                      <td key={cIdx} style={tbl.aligns[cIdx] ? { textAlign: tbl.aligns[cIdx] } : undefined}>
                        {parseInline((row[cIdx] ?? "").trim(), keys)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>,
      );
      continue;
    }

    const quoteMatch = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      const qLines: string[] = [];
      while (idx < lines.length) {
        const hit = /^\s{0,3}>\s?(.*)$/.exec(lines[idx]);
        if (!hit) break;
        qLines.push(hit[1]);
        idx += 1;
      }
      blocks.push(<blockquote className="md-quote" key={`q-${b += 1}`}>{parseBlocks(qLines.join("\n"), keys)}</blockquote>);
      continue;
    }

    const firstItem = matchListLine(line);
    if (firstItem) {
      const baseIndent = firstItem.indent;
      const ordered = firstItem.ordered;
      const rawItems: string[][] = [];
      while (idx < lines.length) {
        if (!lines[idx].trim()) {
          let look = idx + 1;
          while (look < lines.length && !lines[look].trim()) look += 1;
          const nextHit = look < lines.length ? matchListLine(lines[look]) : null;
          if (nextHit && nextHit.indent === baseIndent && nextHit.ordered === ordered) {
            idx = look;
          } else {
            break;
          }
        }
        const hit = matchListLine(lines[idx]);
        if (!hit || hit.indent < baseIndent || (hit.indent === baseIndent && hit.ordered !== ordered)) break;
        if (hit.indent > baseIndent && rawItems.length > 0) {
          rawItems[rawItems.length - 1].push(stripIndent(lines[idx], baseIndent + 2));
          idx += 1;
          continue;
        }
        const itemLines = [hit.content];
        idx += 1;
        while (idx < lines.length) {
          const cur = lines[idx];
          if (!cur.trim()) {
            let look = idx + 1;
            while (look < lines.length && !lines[look].trim()) look += 1;
            if (look < lines.length && leadingIndent(lines[look]) >= hit.contentIndent) {
              itemLines.push("");
              idx += 1;
              continue;
            }
            break;
          }
          const sub = matchListLine(cur);
          if (sub && sub.indent <= baseIndent) break;
          const ind = leadingIndent(cur);
          if (sub && sub.indent > baseIndent) {
            itemLines.push(stripIndent(cur, hit.contentIndent));
            idx += 1;
            continue;
          }
          if (ind >= hit.contentIndent) {
            itemLines.push(stripIndent(cur, hit.contentIndent));
            idx += 1;
            continue;
          }
          break;
        }
        rawItems.push(itemLines);
      }

      const items = rawItems.map((itemLines, itemIdx) => {
        const copy = [...itemLines];
        const taskHit = /^\[([ xX])\]\s+(.*)$/.exec(copy[0] || "");
        let taskDone: boolean | null = null;
        if (taskHit) {
          taskDone = taskHit[1].toLowerCase() === "x";
          copy[0] = taskHit[2];
        }
        const body = isSimpleItem(copy)
          ? parseInline(copy.join("\n"), keys)
          : parseBlocks(copy.join("\n"), keys);
        if (taskDone !== null) {
          return (
            <li className="md-task" key={itemIdx}>
              <Choice disabled checked={taskDone} />
              <div className="md-task-b">{body}</div>
            </li>
          );
        }
        return <li key={itemIdx}>{body}</li>;
      });

      blocks.push(
        ordered
          ? <ol className="md-list" key={`ol-${b += 1}`} start={firstItem.start !== 1 ? firstItem.start : undefined}>{items}</ol>
          : <ul className="md-list" key={`ul-${b += 1}`}>{items}</ul>,
      );
      continue;
    }

    const paraLines: string[] = [line];
    idx += 1;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (
        !cur.trim()
        || matchFence(cur)
        || matchHeading(cur)
        || isHrLine(cur)
        || /^\s{0,3}>/.test(cur)
        || hasTableHeader(lines, idx)
      ) {
        break;
      }
      const listHit = matchListLine(cur);
      if (listHit && (!listHit.ordered || listHit.start === 1)) break;
      paraLines.push(cur);
      idx += 1;
    }
    blocks.push(<p key={`p-${b += 1}`}>{parseInline(paraLines.join("\n"), keys)}</p>);
  }

  if (!blocks.length && raw) {
    return [<p key="p-raw">{parseInline(raw, keys)}</p>];
  }
  return blocks;
}

export function Markdown({ text, project }: { text: string; project: Project }) {
  if (!text) return null;
  return <>{parseBlocks(text, mentionKeys(project))}</>;
}
