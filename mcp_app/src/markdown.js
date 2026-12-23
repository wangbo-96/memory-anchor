/**
 * 轻量零依赖 Markdown 渲染器（用于 Memory Anchor 记忆文件与提炼笔记预览）。
 *
 * 设计原则：
 * 1. 默认先转义原始 HTML，彻底杜绝 XSS，不引入第三方解析与清洗库。
 * 2. 重点兼容长期记忆文档常见语法：标题、引用、嵌套列表、任务列表、
 *    列表内缩进代码块、GFM 表格、行内代码（含嵌套在加粗/链接内）、
 *    加粗/斜体/删除线、分割线以及安全外链。
 */

const TOKEN_PREFIX = "\u0000MDTOK";
const TOKEN_SUFFIX = "\u0000";

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeLinkUrl(url) {
  return /^(https?:\/\/|mailto:)/i.test(String(url || "").trim());
}

function isSafeDataImageUrl(url) {
  return /^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(
    String(url || "").trim()
  );
}

function countLeadingSpaces(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") {
      count += 1;
    } else if (line[i] === "\t") {
      count += 2;
    } else {
      break;
    }
  }
  return count;
}

/**
 * 剥离行首不超过 maxSpaces 个缩进空格（Tab 按 2 空格折算），保留多余的代码缩进。
 */
function stripIndent(line, maxSpaces) {
  let removed = 0;
  let index = 0;
  while (index < line.length && removed < maxSpaces) {
    if (line[index] === " ") {
      removed += 1;
      index += 1;
    } else if (line[index] === "\t") {
      removed += 2;
      index += 1;
    } else {
      break;
    }
  }
  return line.slice(index);
}

/**
 * 将行内代码（支持单个或多个反引号包裹）替换为占位符，
 * 确保代码中的特殊符号不会被后续加粗、斜体或链接规则误伤，同时允许加粗包裹行内代码。
 */
function extractInlineCode(text, tokens) {
  let output = "";
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "`") {
      output += text[i];
      i += 1;
      continue;
    }

    // 统计连续反引号长度
    let tickEnd = i;
    while (tickEnd < text.length && text[tickEnd] === "`") {
      tickEnd += 1;
    }
    const tickCount = tickEnd - i;

    // 向后寻找长度完全一致的闭合反引号
    let searchPos = tickEnd;
    let closeStart = -1;
    while (searchPos < text.length) {
      const nextTick = text.indexOf("`", searchPos);
      if (nextTick === -1) {
        break;
      }
      let nextTickEnd = nextTick;
      while (nextTickEnd < text.length && text[nextTickEnd] === "`") {
        nextTickEnd += 1;
      }
      if (nextTickEnd - nextTick === tickCount) {
        closeStart = nextTick;
        break;
      }
      searchPos = nextTickEnd;
    }

    if (closeStart === -1) {
      output += text.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }

    let codeBody = text.slice(tickEnd, closeStart);
    if (
      codeBody.length >= 2 &&
      codeBody.startsWith(" ") &&
      codeBody.endsWith(" ") &&
      codeBody.trim().length > 0
    ) {
      codeBody = codeBody.slice(1, -1);
    }

    const tokenIndex = tokens.length;
    tokens.push(`<code>${escapeHtml(codeBody)}</code>`);
    output += `${TOKEN_PREFIX}${tokenIndex}${TOKEN_SUFFIX}`;
    i = closeStart + tickCount;
  }

  return output;
}

/**
 * 对已完成 HTML 转义的文本应用加粗、斜体和删除线语法。
 */
function applyEmphasisFormatting(escapedText) {
  let html = escapedText;
  html = html.replace(/\*\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*\*/g, "<strong><em>$1</em></strong>");
  html = html.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<del>$1</del>");
  html = html.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, "<em>$1</em>");
  // 下划线斜体只在单词边界触发，避免破坏 memory_summary.md / after_chat 等标识符
  html = html.replace(
    /(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g,
    "<em>$1</em>"
  );
  return html;
}

/**
 * 裁剪裸链接末尾粘连的中文或英文标点（如句末的括号、句号、逗号）。
 */
function splitTrailingUrlPunctuation(rawUrl) {
  let url = rawUrl;
  let trailing = "";

  while (url.length > 0) {
    const lastChar = url[url.length - 1];
    if (".,;:!?，。；：！？、）】》」』”’\"'*~".includes(lastChar)) {
      trailing = lastChar + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (lastChar === ")") {
      const openCount = (url.match(/\(/g) || []).length;
      const closeCount = (url.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        trailing = lastChar + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    if (lastChar === "]") {
      const openCount = (url.match(/\[/g) || []).length;
      const closeCount = (url.match(/\]/g) || []).length;
      if (closeCount > openCount) {
        trailing = lastChar + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }

  return { url, trailing };
}

function buildSafeAnchorHtml(labelHtml, url) {
  const safeUrl = escapeHtml(url.trim());
  return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" data-md-link="1">${labelHtml}</a>`;
}

function restoreTokens(text, tokens) {
  let result = text;
  // 最多展开两层（例如链接文字内嵌行内代码）
  for (let pass = 0; pass < 3; pass += 1) {
    const next = result.replace(/\u0000MDTOK(\d+)\u0000/g, (_, idxStr) => {
      const idx = Number(idxStr);
      return Number.isInteger(idx) && tokens[idx] !== undefined ? tokens[idx] : "";
    });
    if (next === result) {
      break;
    }
    result = next;
  }
  return result;
}

/**
 * 渲染单行或段落内的行内 Markdown 语法。
 */
function renderInline(rawText) {
  if (!rawText) {
    return "";
  }

  const tokens = [];
  const pushToken = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `${TOKEN_PREFIX}${idx}${TOKEN_SUFFIX}`;
  };

  // 1. 先抽离行内代码，保护其中的所有字符
  let text = extractInlineCode(rawText, tokens);

  // 2. 处理图片语法 ![alt](url)：data:image 直接渲染，远程地址受 MCP App CSP 限制转为安全外链
  text = text.replace(
    /!\[([^\]]*)\]\(((?:[^\s()]+|\([^\s()]*\))+)\)/g,
    (fullMatch, alt, url) => {
      const trimmedUrl = url.trim();
      if (isSafeDataImageUrl(trimmedUrl)) {
        return pushToken(
          `<img src="${escapeHtml(trimmedUrl)}" alt="${escapeHtml(alt)}" class="md-img">`
        );
      }
      if (isSafeLinkUrl(trimmedUrl)) {
        const label = alt ? `图片：${escapeHtml(alt)}` : escapeHtml(trimmedUrl);
        return pushToken(buildSafeAnchorHtml(label, trimmedUrl));
      }
      return fullMatch;
    }
  );

  // 3. 处理标准链接 [label](url)，链接文本内部支持行内代码与加粗/斜体
  text = text.replace(
    /\[([^\]]+)\]\(((?:[^\s()]+|\([^\s()]*\))+)\)/g,
    (fullMatch, label, url) => {
      const trimmedUrl = url.trim();
      if (!isSafeLinkUrl(trimmedUrl)) {
        return fullMatch;
      }
      const labelHtml = applyEmphasisFormatting(escapeHtml(label));
      return pushToken(buildSafeAnchorHtml(labelHtml, trimmedUrl));
    }
  );

  // 4. 处理尖括号自动链接 <https://...>
  text = text.replace(/<(https?:\/\/[^\s<>]+)>/gi, (_, url) => {
    return pushToken(buildSafeAnchorHtml(escapeHtml(url), url));
  });

  // 5. 处理正文中的裸 http/https 链接（此时代码段与显式链接已占位保护，同时遇中文标点自动截断）
  text = text.replace(
    /https?:\/\/[^\s<>\u0000，。；：！？、（）【】《》「」『』“”‘’]+/gi,
    (rawUrl) => {
      const { url, trailing } = splitTrailingUrlPunctuation(rawUrl);
      if (!url || !isSafeLinkUrl(url)) {
        return rawUrl;
      }
      return `${pushToken(buildSafeAnchorHtml(escapeHtml(url), url))}${trailing}`;
    }
  );

  // 6. 转义剩余普通文本并应用加粗、斜体、删除线
  const escaped = escapeHtml(text);
  const formatted = applyEmphasisFormatting(escaped);

  // 7. 还原行内代码与链接占位符
  return restoreTokens(formatted, tokens);
}

function matchFenceOpen(line) {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^`]*)$/);
  if (!m) {
    return null;
  }
  const fence = m[1];
  const fenceChar = fence[0];
  const info = m[2].trim();
  const lang = info ? info.split(/\s+/)[0] : "";
  return {
    char: fenceChar,
    length: fence.length,
    indent: countLeadingSpaces(line),
    lang,
  };
}

function isFenceClose(line, fence) {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) {
      return false;
    }
  }
  return true;
}

function isHorizontalRule(line) {
  return /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
}

function matchHeading(line) {
  return line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
}

function matchListItem(line) {
  const ulMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
  if (ulMatch) {
    const indent = countLeadingSpaces(ulMatch[1]);
    return {
      type: "ul",
      indent,
      contentIndent: indent + 2,
      startNum: 1,
      text: ulMatch[3],
    };
  }
  const olMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (olMatch) {
    const indent = countLeadingSpaces(olMatch[1]);
    return {
      type: "ol",
      indent,
      contentIndent: indent + olMatch[2].length + 2,
      startNum: Number(olMatch[2]) || 1,
      text: olMatch[3],
    };
  }
  return null;
}

/**
 * 拆分 GFM 表格行，跳过反引号代码片段和反斜杠转义内的竖线。
 */
function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells = [];
  let current = "";
  let inCode = false;
  let tickLen = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && !inCode && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < trimmed.length && trimmed[runEnd] === "`") {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      if (!inCode) {
        inCode = true;
        tickLen = runLen;
      } else if (runLen === tickLen) {
        inCode = false;
        tickLen = 0;
      }
      current += trimmed.slice(i, runEnd);
      i = runEnd - 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(separatorLine) {
  if (!separatorLine || !separatorLine.includes("|")) {
    return null;
  }
  const cells = splitTableRow(separatorLine);
  if (cells.length === 0) {
    return null;
  }
  const aligns = [];
  for (const cell of cells) {
    const cleaned = cell.replace(/\s+/g, "");
    if (!/^:?-{3,}:?$/.test(cleaned)) {
      return null;
    }
    if (cleaned.startsWith(":") && cleaned.endsWith(":")) {
      aligns.push("center");
    } else if (cleaned.endsWith(":")) {
      aligns.push("right");
    } else if (cleaned.startsWith(":")) {
      aligns.push("left");
    } else {
      aligns.push("");
    }
  }
  return aligns;
}

function isBlockStart(lines, index) {
  const line = lines[index];
  if (!line.trim()) {
    return true;
  }
  if (matchHeading(line) || isHorizontalRule(line) || matchFenceOpen(line)) {
    return true;
  }
  if (/^\s{0,3}>/.test(line)) {
    return true;
  }
  if (matchListItem(line)) {
    return true;
  }
  if (
    line.includes("|") &&
    index + 1 < lines.length &&
    parseTableAlignments(lines[index + 1]) !== null
  ) {
    return true;
  }
  return false;
}

function renderCodeBlock(lang, codeLines) {
  const headerHtml = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : "";
  return `<div class="md-code-block">${headerHtml}<pre><code>${escapeHtml(
    codeLines.join("\n")
  )}</code></pre></div>`;
}

function renderListItem(item) {
  let firstLine = item.text;
  let taskClass = "";
  let checkboxHtml = "";

  const taskMatch = firstLine.match(/^\[([ xX])\]\s+(.*)$/);
  if (taskMatch) {
    const checked = taskMatch[1].toLowerCase() === "x";
    taskClass = ' class="md-task-item"';
    checkboxHtml = `<input type="checkbox" class="md-task-checkbox" disabled${
      checked ? " checked" : ""
    }>`;
    firstLine = taskMatch[2];
  }

  const headHtml = `${checkboxHtml}${renderInline(firstLine)}`;
  if (item.bodyLines.length === 0) {
    return `<li${taskClass}>${headHtml}</li>`;
  }

  const nestedHtml = parseBlocks(item.bodyLines);
  return `<li${taskClass}><div class="md-li-head">${headHtml}</div>${nestedHtml}</li>`;
}

/**
 * 递归解析块级元素：标题、分割线、围栏代码块、引用、表格、嵌套列表与段落。
 */
function parseBlocks(lines) {
  const htmlParts = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. 跳过空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 2. 围栏代码块（``` 或 ~~~）
    const fence = matchFenceOpen(line);
    if (fence) {
      i += 1;
      const codeLines = [];
      while (i < lines.length && !isFenceClose(lines[i], fence)) {
        codeLines.push(fence.indent > 0 ? stripIndent(lines[i], fence.indent) : lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      htmlParts.push(renderCodeBlock(fence.lang, codeLines));
      continue;
    }

    // 3. ATX 标题（# 至 ######）
    const heading = matchHeading(line);
    if (heading) {
      const level = heading[1].length;
      htmlParts.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // 4. 分割线
    if (isHorizontalRule(line)) {
      htmlParts.push("<hr>");
      i += 1;
      continue;
    }

    // 5. 引用块（支持嵌套任意块级元素）
    if (/^\s{0,3}>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      htmlParts.push(`<blockquote>${parseBlocks(quoteLines)}</blockquote>`);
      continue;
    }

    // 6. GFM 表格
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        const headerCells = splitTableRow(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          if (matchHeading(lines[i]) || matchFenceOpen(lines[i]) || /^\s{0,3}>/.test(lines[i])) {
            break;
          }
          bodyRows.push(splitTableRow(lines[i]));
          i += 1;
        }

        const colCount = Math.max(aligns.length, headerCells.length);
        const headHtml = Array.from({ length: colCount }, (_, colIdx) => {
          const alignAttr = aligns[colIdx] ? ` style="text-align:${aligns[colIdx]}"` : "";
          return `<th${alignAttr}>${renderInline(headerCells[colIdx] || "")}</th>`;
        }).join("");

        const rowsHtml = bodyRows
          .map((row) => {
            const cellsHtml = Array.from({ length: colCount }, (_, colIdx) => {
              const alignAttr = aligns[colIdx] ? ` style="text-align:${aligns[colIdx]}"` : "";
              return `<td${alignAttr}>${renderInline(row[colIdx] || "")}</td>`;
            }).join("");
            return `<tr>${cellsHtml}</tr>`;
          })
          .join("");

        htmlParts.push(
          `<div class="md-table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml}</tbody></table></div>`
        );
        continue;
      }
    }

    // 7. 有序 / 无序 / 任务列表（支持多层嵌套与列表内缩进代码块）
    const firstListItem = matchListItem(line);
    if (firstListItem) {
      const listType = firstListItem.type;
      const baseIndent = firstListItem.indent;
      const startNum = firstListItem.startNum;
      const items = [];

      while (i < lines.length) {
        const currentMatch = matchListItem(lines[i]);
        if (!currentMatch || currentMatch.type !== listType || currentMatch.indent !== baseIndent) {
          break;
        }

        const item = {
          text: currentMatch.text,
          bodyLines: [],
        };
        const contentIndent = currentMatch.contentIndent;
        i += 1;

        // 跟踪列表项内部的围栏代码块，避免代码块内的空行或列表符号提前打断当前条目
        let innerFence = null;
        while (i < lines.length) {
          const nextLine = lines[i];

          if (innerFence) {
            const stripped = stripIndent(nextLine, contentIndent);
            item.bodyLines.push(stripped);
            if (isFenceClose(stripped, innerFence)) {
              innerFence = null;
            }
            i += 1;
            continue;
          }

          if (!nextLine.trim()) {
            // 空行向前探查：如果下一条非空行仍属于当前条目的缩进内容，保留空行继续收集
            let lookAhead = i + 1;
            while (lookAhead < lines.length && !lines[lookAhead].trim()) {
              lookAhead += 1;
            }
            if (lookAhead >= lines.length) {
              i = lookAhead;
              break;
            }
            const nextNonEmpty = lines[lookAhead];
            const nextIndent = countLeadingSpaces(nextNonEmpty);
            if (nextIndent > baseIndent) {
              item.bodyLines.push("");
              i += 1;
              continue;
            }
            // 同级下一项仍属于当前列表，跳出当前条目交给外层循环继续收集
            const sibling = matchListItem(nextNonEmpty);
            if (sibling && sibling.type === listType && sibling.indent === baseIndent) {
              i = lookAhead;
              break;
            }
            i = lookAhead;
            break;
          }

          const nextIndent = countLeadingSpaces(nextLine);
          if (nextIndent > baseIndent) {
            const stripped = stripIndent(nextLine, contentIndent);
            item.bodyLines.push(stripped);
            const openedFence = matchFenceOpen(nextLine.trimStart());
            if (openedFence) {
              innerFence = openedFence;
            }
            i += 1;
            continue;
          }

          break;
        }

        items.push(item);
      }

      const openTag = listType === "ol" && startNum !== 1 ? `<ol start="${startNum}">` : `<${listType}>`;
      const itemsHtml = items.map(renderListItem).join("");
      htmlParts.push(`${openTag}${itemsHtml}</${listType}>`);
      continue;
    }

    // 8. 普通段落（保留单换行，便于阅读中文多行笔记）
    const paraLines = [];
    while (i < lines.length && lines[i].trim()) {
      if (paraLines.length > 0 && isBlockStart(lines, i)) {
        break;
      }
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      htmlParts.push(`<p>${paraLines.map((pl) => renderInline(pl)).join("<br>")}</p>`);
    } else {
      i += 1;
    }
  }

  return htmlParts.join("\n");
}

/**
 * 将 Markdown 文本渲染为安全的 HTML 字符串。
 */
export function renderMarkdown(markdownText) {
  const normalized = String(markdownText ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "");
  if (!normalized.trim()) {
    return '<div class="md-empty">当前文件内容为空</div>';
  }
  return parseBlocks(normalized.split("\n"));
}
