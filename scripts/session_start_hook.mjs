/**
 * Antigravity SessionStart 钩子脚本（memory-anchor）。
 *
 * 在每次新对话启动时运行：
 * 1. 如本机首次使用，自动初始化 ~/.gemini/memories/ 目录结构。
 * 2. 读取精简记忆摘要（memory_summary.md），按行边界限长防撑爆上下文。
 * 3. 若当前工作区存在对应项目笔记（projects/<slug>.md），附上按需读取路径指针。
 * 4. 输出符合 SessionStart 协议的 injectSteps JSON；任何异常均 fail-open 不阻塞启动。
 */

import fs from "node:fs";
import path from "node:path";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  makeProjectSlug,
  readStdinJson,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

// 注入摘要的最大字符数上限，保证启动上下文长期轻量化
const MAX_SUMMARY_CHARS = 4000;

/**
 * 按行边界安全截断超长文本，避免把标题或代码块从中间截断。
 */
function truncateOnLineBoundary(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }

  let clipped = text.slice(0, maxChars);
  const lastNewline = clipped.lastIndexOf("\n");
  if (lastNewline > Math.floor(maxChars / 2)) {
    clipped = clipped.slice(0, lastNewline);
  }
  return `${clipped.trimEnd()}\n\n...(摘要已按长度上限截断，完整内容请按需读取 MEMORY.md)`;
}

function main() {
  const event = readStdinJson();
  const memoryRoot = getMemoryRoot();

  // 新电脑首次使用时自动建好记忆目录，无需人工预先建文件夹
  ensureMemoryVaultInitialized(memoryRoot);

  const summaryPath = path.join(memoryRoot, "memory_summary.md");
  const globalMemoryPath = path.join(memoryRoot, "MEMORY.md");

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

  let projectNotePath = "";
  if (primaryWorkspace) {
    const slug = makeProjectSlug(primaryWorkspace);
    const candidate = path.join(memoryRoot, "projects", `${slug}.md`);
    if (fs.existsSync(candidate)) {
      projectNotePath = candidate;
    }
  }

  if (!summaryText && !projectNotePath) {
    writeStdoutJson({});
    return;
  }

  const sections = [
    "[长期记忆已加载 - memory-anchor]",
    "以下是本地自动沉淀的长期记忆精简摘要。它们是历史经验参考；如果与当前仓库代码、文件现状、用户最新指示或 AGENTS.md 硬规则冲突，始终以当前代码和用户最新指示为准。",
  ];

  if (summaryText) {
    sections.push(truncateOnLineBoundary(summaryText, MAX_SUMMARY_CHARS));
  }

  const pointerLines = ["---", `全局详细记忆文件（按需查阅）：${globalMemoryPath}`];
  if (projectNotePath) {
    pointerLines.push(`当前工作区专属记忆文件（按需查阅）：${projectNotePath}`);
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
