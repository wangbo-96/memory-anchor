/**
 * Antigravity SessionStart 钩子脚本（memory-anchor）。
 *
 * 在每次新对话启动时运行（按工作区精准投喂，防止项目增多撑爆上下文）：
 * 1. 如本机首次使用，自动初始化 ~/.gemini/memories/ 目录结构。
 * 2. 读取跨项目全局精简摘要（memory_summary.md），按行边界限长防膨胀。
 * 3. 若当前工作区存在对应项目笔记（projects/<slug>.md），自动提取顶部“项目速览”直接注入，并附上完整文件路径指针。
 * 4. 轻量扫描其他项目笔记的文件名与简短标题，生成一行紧凑索引供跨项目按需查阅。
 * 5. 输出符合 SessionStart 协议的 injectSteps JSON；任何异常均 fail-open 不阻塞启动。
 */

import fs from "node:fs";
import path from "node:path";
import {
  LEGACY_INJECTED_SUMMARY_CHARS,
  MAX_INJECTED_GLOBAL_SUMMARY_CHARS,
  MAX_INJECTED_PROJECT_BRIEF_CHARS,
  MAX_OTHER_PROJECTS_INDEX,
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  makeProjectSlug,
  parseProjectMemoryBrief,
  readStdinJson,
  truncateOnLineBoundary,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

/**
 * 读取文件开头一小段文本，用于毫秒级提取其他项目笔记的标题，避免一次性全量读取大文件。
 */
function readFileHeadText(filePath, maxBytes = 1024) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 扫描 projects/ 目录下除当前工作区之外的其他项目笔记，按最近更新时间排序生成紧凑单行索引。
 */
function buildOtherProjectsIndex(projectsDir, currentFileName) {
  if (!fs.existsSync(projectsDir)) {
    return { totalOtherCount: 0, indexLine: "" };
  }

  const entries = [];
  for (const name of fs.readdirSync(projectsDir)) {
    if (!name.endsWith(".md") || name === currentFileName) {
      continue;
    }

    const fullPath = path.join(projectsDir, name);
    let mtimeMs = 0;
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        continue;
      }
      mtimeMs = stat.mtimeMs;
    } catch {
      continue;
    }

    const headText = readFileHeadText(fullPath, 1024);
    const parsed = parseProjectMemoryBrief(headText, name);
    entries.push({
      fileName: name,
      title: parsed.title,
      mtimeMs,
    });
  }

  if (entries.length === 0) {
    return { totalOtherCount: 0, indexLine: "" };
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const shown = entries.slice(0, MAX_OTHER_PROJECTS_INDEX);
  const itemsText = shown.map((item) => `${item.title} (${item.fileName})`).join("、");
  const omittedCount = entries.length - shown.length;
  const tailText = omittedCount > 0 ? ` 等共 ${entries.length} 个项目` : "";

  return {
    totalOtherCount: entries.length,
    indexLine: `其他项目记忆索引（跨项目参考时按需读取 projects/ 下对应文件）：${itemsText}${tailText}`,
  };
}

function main() {
  const event = readStdinJson();
  const memoryRoot = getMemoryRoot();

  // 新电脑首次使用时自动建好记忆目录，无需人工预先建文件夹
  ensureMemoryVaultInitialized(memoryRoot);

  const summaryPath = path.join(memoryRoot, "memory_summary.md");
  const globalMemoryPath = path.join(memoryRoot, "MEMORY.md");
  const projectsDir = path.join(memoryRoot, "projects");

  let summaryText = "";
  if (fs.existsSync(summaryPath)) {
    try {
      summaryText = fs.readFileSync(summaryPath, "utf8").trim();
    } catch {
      summaryText = "";
    }
  }

  // 解析当前工作区路径，查找是否存在专属项目笔记
  let primaryWorkspace = "";
  if (Array.isArray(event.workspacePaths) && event.workspacePaths.length > 0) {
    primaryWorkspace = String(event.workspacePaths[0] || "");
  } else if (event.cwd) {
    primaryWorkspace = String(event.cwd);
  }

  // 轻量登记当前最新开启的会话 ID，供“每次对话后自动整理”守护识别切换新对话信号
  const conversationId = String(event.conversationId || "").trim();
  if (conversationId) {
    try {
      writeJsonAtomic(path.join(memoryRoot, ".active_session.json"), {
        conversationId,
        startedAtMs: Date.now(),
        workspacePath: primaryWorkspace,
      });
    } catch {
      // 忽略写入异常，绝不阻塞新对话启动
    }
  }

  let currentProjectFileName = "";
  let projectNotePath = "";
  let projectTitle = "";
  let projectBriefText = "";

  if (primaryWorkspace) {
    const slug = makeProjectSlug(primaryWorkspace);
    if (slug) {
      const fileName = `${slug}.md`;
      const candidate = path.join(projectsDir, fileName);
      if (fs.existsSync(candidate)) {
        currentProjectFileName = fileName;
        projectNotePath = candidate;
        try {
          const projectMarkdown = fs.readFileSync(candidate, "utf8");
          const parsedProject = parseProjectMemoryBrief(projectMarkdown, fileName);
          projectTitle = parsedProject.title;
          projectBriefText = parsedProject.brief;
        } catch {
          projectTitle = "";
          projectBriefText = "";
        }
      }
    }
  }

  const hasLegacyProjectCatalog = /^##\s+项目记忆目录/mu.test(summaryText);
  const otherProjects = hasLegacyProjectCatalog
    ? { totalOtherCount: 0, indexLine: "" }
    : buildOtherProjectsIndex(projectsDir, currentProjectFileName);

  if (!summaryText && !projectNotePath && otherProjects.totalOtherCount === 0) {
    writeStdoutJson({});
    return;
  }

  const sections = [
    "[长期记忆已加载 - memory-anchor]",
    "以下是本地自动沉淀的长期记忆精简摘要。它们是历史经验参考；如果与当前仓库代码、文件现状、用户最新指示或 AGENTS.md 硬规则冲突，始终以当前代码和用户最新指示为准。",
  ];

  if (summaryText) {
    // 兼容尚未迁移的旧版摘要（含项目目录时沿用 4000 上限），新版纯全局摘要按 2400 上限守护
    const summaryCap = hasLegacyProjectCatalog
      ? LEGACY_INJECTED_SUMMARY_CHARS
      : MAX_INJECTED_GLOBAL_SUMMARY_CHARS;
    sections.push(
      truncateOnLineBoundary(
        summaryText,
        summaryCap,
        "...(全局摘要已按长度上限截断，完整内容请按需读取 MEMORY.md)"
      )
    );
  }

  if (projectNotePath && projectBriefText) {
    const clippedBrief = truncateOnLineBoundary(
      projectBriefText,
      MAX_INJECTED_PROJECT_BRIEF_CHARS,
      `...(当前项目速览已按上限截断，完整内容请按需读取 ${projectNotePath})`
    );
    const headingSuffix = projectTitle ? `（${projectTitle}）` : "";
    sections.push(`## 当前工作区记忆速览${headingSuffix}\n\n${clippedBrief}`);
  }

  const pointerLines = ["---", `全局详细记忆文件（按需查阅）：${globalMemoryPath}`];
  if (projectNotePath) {
    pointerLines.push(`当前工作区专属记忆文件（按需查阅）：${projectNotePath}`);
  }
  if (otherProjects.indexLine) {
    pointerLines.push(otherProjects.indexLine);
  }
  sections.push(pointerLines.join("\n"));

  writeStdoutJson({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: sections.join("\n\n"),
        },
      },
    ],
  });
}

try {
  main();
} catch (error) {
  // 钩子必须 fail-open，绝不阻碍用户开启新对话
  process.stderr.write(`[memory-anchor session_start_hook] ${error.message}\n`);
  writeStdoutJson({});
}
