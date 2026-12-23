/**
 * memory-anchor 核心公共模块（纯 Node.js 内置标准库，零第三方依赖）。
 *
 * 供启动钩子、结束钩子、整理工具和部署脚本共同使用，保证在 Windows / macOS / Linux
 * 下对记忆目录路径、项目标识计算、敏感信息脱敏与原子写文件的行为完全一致。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 用于识别“记忆整理任务本身”的标记，避免整理会话被自己再次收入待整理队列
export const CONSOLIDATION_MARKER = "[MEMORY_CONSOLIDATION_JOB]";

// 整理锁超过 30 分钟视为异常残留锁，自动回收，防止进程意外中断后永久卡死
export const LOCK_STALE_MS = 30 * 60 * 1000;

// 单条对话和单场会话导出时的长度上限，避免超大回复撑爆整理上下文
export const MAX_TURN_CHARS = 2000;
export const MAX_SESSION_CHARS = 18000;

// 记忆文件防膨胀字数预算与启动注入截断上限
export const GLOBAL_SUMMARY_BUDGET_CHARS = 1800;
export const MAX_INJECTED_GLOBAL_SUMMARY_CHARS = 2400;
export const LEGACY_INJECTED_SUMMARY_CHARS = 4000;
export const PROJECT_BRIEF_BUDGET_CHARS = 600;
export const MAX_INJECTED_PROJECT_BRIEF_CHARS = 800;
export const GLOBAL_MEMORY_BUDGET_CHARS = 3500;
export const PROJECT_MEMORY_BUDGET_CHARS = 3500;
export const MAX_OTHER_PROJECTS_INDEX = 30;

// 原始提炼草稿与状态文件滚动维护阈值
export const RAW_MEMORY_ACTIVE_DAYS = 30;
export const RAW_MEMORY_MIN_KEEP_FILES = 20;
export const MAX_PROCESSED_STATE_ENTRIES = 500;

// 默认初始化的记忆文件内容模板（仅在文件不存在时创建，绝不覆盖用户已有记忆）
const INITIAL_SUMMARY_TEMPLATE = `# 全局长期记忆摘要（自动维护）

> 本文件由 \`memory-anchor\` 长期记忆系统自动更新，并在每次新对话开始时自动注入。
> 此处仅保留跨项目通用的个人偏好与环境经验（建议不超过 ${GLOBAL_SUMMARY_BUDGET_CHARS} 字）；各项目专属速览与索引由启动钩子按工作区自动加载，无需在此维护项目目录。

## 用户稳定偏好与协作习惯

- 暂未沉淀自动记忆（后续对话会在后台整理后自动补充）。

## 跨项目通用经验与避坑

- 暂无记录。
`;

const INITIAL_GLOBAL_MEMORY_TEMPLATE = `# 全局长期记忆（MEMORY.md）

> 本文件保存经过去重、合并与脱敏的跨项目长期经验（建议控制在 ${GLOBAL_MEMORY_BUDGET_CHARS} 字以内），你可以随时手动编辑或删除不需要的条目。
> 与 \`AGENTS.md\` 的分工：\`AGENTS.md\` 存放人工定义的硬性规范；本文件存放从历史对话中自动沉淀的软经验、偏好与避坑记录（不复读代码或一次性流水账）。

## 1. 用户偏好与习惯

- 暂无记录。

## 2. 环境与工具链事实

- 暂无记录。

## 3. 跨项目工程经验与避坑指南

- 暂无记录。
`;

// 确定性脱敏规则：把常见私钥、API Key、令牌、密码和数据库连接串替换为占位符
const WHOLE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/g,
];

const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._-]{20,}/gi;
const DB_URL_PATTERN =
  /((?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)[^@\s/]+(@)/gi;
const KV_SECRET_PATTERN =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd|secret[_-]?key)\s*[:=]\s*['"]?)([^'"\s,;]{6,})/gi;

/**
 * 获取当前用户的全局长期记忆根目录。
 * 优先读取环境变量 ANTIGRAVITY_MEMORY_DIR（便于测试隔离），默认使用 ~/.gemini/memories。
 */
export function getMemoryRoot() {
  const customRoot = (process.env.ANTIGRAVITY_MEMORY_DIR || "").trim();
  if (customRoot) {
    return path.resolve(customRoot);
  }
  return path.join(os.homedir(), ".gemini", "memories");
}

/**
 * 确保全局长期记忆目录和基础文件存在。
 * 仅在缺失时初始化，已有文件一律保留不动。
 */
export function ensureMemoryVaultInitialized(memoryRoot) {
  fs.mkdirSync(memoryRoot, { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "raw_memories"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "pending"), { recursive: true });

  const summaryPath = path.join(memoryRoot, "memory_summary.md");
  if (!fs.existsSync(summaryPath)) {
    fs.writeFileSync(summaryPath, INITIAL_SUMMARY_TEMPLATE, "utf8");
  }

  const globalMemoryPath = path.join(memoryRoot, "MEMORY.md");
  if (!fs.existsSync(globalMemoryPath)) {
    fs.writeFileSync(globalMemoryPath, INITIAL_GLOBAL_MEMORY_TEMPLATE, "utf8");
  }

  const statePath = path.join(memoryRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    const initialState = {
      version: 1,
      lastConsolidatedAt: "",
      processed: {},
    };
    writeJsonAtomic(statePath, initialState);
  }
}

/**
 * 检查路径中是否包含 .ignore 或 .ignores 目录，遵守项目访问限制。
 */
export function hasIgnoredPathSegment(pathText) {
  if (!pathText) {
    return false;
  }
  const normalized = String(pathText).replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === ".ignore" || segment === ".ignores") {
      return true;
    }
  }
  return false;
}

/**
 * 把会话 ID 或原始文本转为安全的文件名片段，去掉路径分隔符和非法字符。
 */
export function makeSafeFilename(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_");
  if (!cleaned) {
    return "unknown";
  }
  return cleaned.slice(0, 100);
}

/**
 * 根据工作区绝对路径生成稳定的项目标识（可读目录名 + 路径哈希后缀），
 * 避免不同位置下同名文件夹互相覆盖记忆文件。
 */
export function makeProjectSlug(workspacePath) {
  if (!workspacePath) {
    return "";
  }

  const normalized = path.normalize(String(workspacePath)).trim();
  if (!normalized) {
    return "";
  }

  const stripped = normalized.replace(/[\\/]+$/, "");
  let folderName = path.basename(stripped);
  if (!folderName) {
    folderName = "workspace";
  }

  // 保留中英文、数字、下划线和短横线，保证各操作系统文件名合法
  let safeName = folderName.replace(/[^\w\-\u4e00-\u9fff]/g, "-");
  safeName = safeName.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  if (!safeName) {
    safeName = "workspace";
  }

  const pathHash = crypto
    .createHash("sha1")
    .update(normalized.toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 8);

  return `${safeName.slice(0, 40)}-${pathHash}`;
}

/**
 * 按行边界安全截断超长文本，避免把标题或代码块从中间截断。
 */
export function truncateOnLineBoundary(text, maxChars, noticeText = "") {
  const cleaned = String(text || "").trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  let clipped = cleaned.slice(0, maxChars);
  const lastNewline = clipped.lastIndexOf("\n");
  if (lastNewline > Math.floor(maxChars / 2)) {
    clipped = clipped.slice(0, lastNewline);
  }

  const suffix =
    noticeText || "...(内容已按长度上限截断，完整细节请按需读取对应记忆文件)";
  return `${clipped.trimEnd()}\n\n${suffix}`;
}

/**
 * 清理项目标题中的常见前缀与末尾 slug 括号，提取简短可读的项目显示名。
 */
function cleanProjectDisplayTitle(rawHeading, fallbackSlug = "") {
  let title = String(rawHeading || "")
    .replace(/^#+\s*/, "")
    .trim();

  title = title
    .replace(/^(?:项目长期记忆|项目记忆|长期记忆更新)\s*[：:]\s*/u, "")
    .trim();

  // 去掉标题末尾形如 （memory-anchor-2e8867c6） 或 (34ddc863) 的标识后缀
  title = title
    .replace(/\s*[（(][A-Za-z0-9_\-\u4e00-\u9fff]*[0-9a-f]{8}[)）]\s*$/iu, "")
    .trim();

  if (title) {
    return title;
  }

  const fallback = String(fallbackSlug || "")
    .replace(/\.md$/i, "")
    .replace(/-[0-9a-f]{8}$/i, "")
    .trim();
  return fallback || "未命名项目";
}

/**
 * 从项目记忆 Markdown 中提取简短项目名与“项目速览”小抄。
 * 同时兼容新版（带“## 项目速览”小节）与旧版（无独立速览小节）项目记忆文件。
 */
export function parseProjectMemoryBrief(markdownText, fallbackSlug = "") {
  const lines = String(markdownText || "").split(/\r?\n/);

  let rawHeading = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) {
      rawHeading = trimmed;
      break;
    }
    if (!rawHeading && trimmed.startsWith("## ") && !trimmed.startsWith("## 项目速览")) {
      rawHeading = trimmed;
    }
  }
  const title = cleanProjectDisplayTitle(rawHeading, fallbackSlug);

  // 优先查找新版标准结构中的 "## 项目速览" 小节
  let briefStartIndex = -1;
  let briefEndIndex = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (briefStartIndex === -1) {
      if (/^##\s+项目速览/u.test(trimmed)) {
        briefStartIndex = i + 1;
      }
    } else if (/^##\s+/u.test(trimmed)) {
      briefEndIndex = i;
      break;
    }
  }

  if (briefStartIndex !== -1) {
    const briefBody = lines.slice(briefStartIndex, briefEndIndex).join("\n").trim();
    return {
      title,
      brief: briefBody,
      hasExplicitBrief: true,
    };
  }

  // 兼容旧版格式：提取首个二级标题之前的引言要点；若开头无引言则取前 10 行非标题正文
  const fallbackLines = [];
  let hitSubHeading = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) {
      continue;
    }
    if (trimmed.startsWith("## ")) {
      hitSubHeading = true;
      if (fallbackLines.length > 0) {
        break;
      }
      continue;
    }
    if (!trimmed && fallbackLines.length === 0) {
      continue;
    }
    fallbackLines.push(line);
    if (hitSubHeading && fallbackLines.length >= 10) {
      break;
    }
  }

  return {
    title,
    brief: fallbackLines.join("\n").trim(),
    hasExplicitBrief: false,
  };
}

/**
 * 通过写临时文件再原子替换的方式写入 JSON，避免中途中断把文件写坏。
 */
export function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

/**
 * 读取全部标准输入并按 UTF-8 解析为 JSON；输入为空或格式异常时返回空对象。
 */
export function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 统一以 UTF-8 向标准输出写入 JSON 结果。
 */
export function writeStdoutJson(payload, pretty = false) {
  const text = pretty ? `${JSON.stringify(payload, null, 2)}\n` : JSON.stringify(payload);
  process.stdout.write(text, "utf8");
}

/**
 * 对文本执行确定性正则脱敏，把常见密钥、密码和令牌替换为 [REDACTED_SECRET]。
 */
export function redactSecrets(text) {
  if (!text) {
    return "";
  }

  let result = String(text);
  for (const pattern of WHOLE_SECRET_PATTERNS) {
    result = result.replace(pattern, "[REDACTED_SECRET]");
  }
  result = result.replace(BEARER_PATTERN, "$1[REDACTED_SECRET]");
  result = result.replace(DB_URL_PATTERN, "$1[REDACTED_SECRET]$2");
  result = result.replace(KV_SECRET_PATTERN, "$1[REDACTED_SECRET]");
  return result;
}

/**
 * 读取已处理会话状态文件（state.json）；不存在或损坏时返回默认结构。
 */
export function loadMemoryState(memoryRoot) {
  const statePath = path.join(memoryRoot, "state.json");
  if (!fs.existsSync(statePath)) {
    return { version: 1, lastConsolidatedAt: "", processed: {} };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.processed && typeof parsed.processed === "object") {
      return parsed;
    }
  } catch {
    // 文件损坏时退回干净结构，避免阻塞后续整理
  }
  return { version: 1, lastConsolidatedAt: "", processed: {} };
}

/**
 * 检查当前是否存在尚未过期的活跃整理锁（不创建也不删除锁）。
 */
export function isConsolidationLocked(memoryRoot) {
  const lockPath = path.join(memoryRoot, ".consolidate.lock");
  if (!fs.existsSync(lockPath)) {
    return false;
  }

  const nowMs = Date.now();
  try {
    const lockData = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const createdAtMs = Number(lockData.createdAtMs || 0);
    return nowMs - createdAtMs < LOCK_STALE_MS;
  } catch {
    try {
      const stat = fs.statSync(lockPath);
      return nowMs - stat.mtimeMs < LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

/**
 * 去掉 USER_INPUT 中的系统附加元数据标签，只保留用户真正提出的内容。
 */
export function cleanUserInput(rawContent) {
  if (!rawContent) {
    return "";
  }
  const text = String(rawContent);
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) {
    return match[1].trim();
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

/**
 * 快速检查单份对话日志是否包含至少 1 条有效用户输入且不是整理任务自身。
 * 供门卫脚本在零模型消耗下判断是否需要启动整理会话。
 */
export function inspectTranscriptHasWork(transcriptPath) {
  if (!fs.existsSync(transcriptPath)) {
    return { isSelfJob: false, hasUserTurn: false };
  }

  let content = "";
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { isSelfJob: false, hasUserTurn: false };
  }

  let hasUserTurn = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let item;
    try {
      item = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (String(item.type || "") !== "USER_INPUT") {
      continue;
    }

    const userText = cleanUserInput(item.content);
    if (userText.includes(CONSOLIDATION_MARKER)) {
      return { isSelfJob: true, hasUserTurn: false };
    }
    if (userText) {
      hasUserTurn = true;
    }
  }

  return { isSelfJob: false, hasUserTurn };
}

/**
 * 扫描 ~/.gemini/memories/pending/ 中真正达到整理条件的会话候选列表。
 * 顺手清理已删除或无新增变化的过期排队文件；按最后活跃时间从早到晚排序。
 */
export function scanEligiblePendingSessions(memoryRoot, options = {}) {
  const pendingDir = path.join(memoryRoot, "pending");
  if (!fs.existsSync(pendingDir)) {
    return [];
  }

  const idleMinutes = options.idleMinutes === undefined ? 15 : Number(options.idleMinutes);
  const force = Boolean(options.force);
  const excludeConvId = String(options.excludeConversationId || "").trim();
  const onlyIdsRaw = Array.isArray(options.onlyConversationIds)
    ? options.onlyConversationIds
    : options.onlyConversationIds instanceof Set
      ? Array.from(options.onlyConversationIds)
      : [];
  const onlyIdSet = new Set(onlyIdsRaw.map((id) => String(id || "").trim()).filter(Boolean));
  const hasTargetedIds = onlyIdSet.size > 0;

  const state = loadMemoryState(memoryRoot);
  const processedMap = state.processed || {};
  const nowSec = Date.now() / 1000;
  const idleSeconds = Math.max(0, idleMinutes) * 60;

  const candidates = [];
  const names = fs.readdirSync(pendingDir).sort();
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }

    const pendingFile = path.join(pendingDir, name);
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
    } catch {
      continue;
    }

    const convId = String(meta.conversationId || "").trim();
    const transcriptPath = String(meta.transcriptPath || "").trim();
    const updatedAt = Number(meta.updatedAt || 0);

    if (!convId || !transcriptPath) {
      continue;
    }
    if (hasTargetedIds && !onlyIdSet.has(convId)) {
      continue;
    }
    if (excludeConvId && convId === excludeConvId) {
      continue;
    }
    if (hasIgnoredPathSegment(transcriptPath)) {
      continue;
    }
    // 指定精准会话 ID 时由上层守护进程负责防抖判定，不再套用定时模式的闲置分钟门槛
    if (!force && !hasTargetedIds && nowSec - updatedAt < idleSeconds) {
      continue;
    }

    if (!fs.existsSync(transcriptPath)) {
      try {
        fs.unlinkSync(pendingFile);
      } catch {
        // 忽略清理异常
      }
      continue;
    }

    const stat = fs.statSync(transcriptPath);
    const prev = processedMap[convId];
    if (prev) {
      const prevSize = Number(prev.transcriptSize ?? -1);
      const prevMtimeMs = Number(prev.transcriptMtimeMs ?? -1);
      if (stat.size === prevSize && Math.abs(stat.mtimeMs - prevMtimeMs) < 1) {
        try {
          fs.unlinkSync(pendingFile);
        } catch {
          // 忽略清理异常
        }
        continue;
      }
    }

    candidates.push({ updatedAt, pendingFile, meta, transcriptPath, stat });
  }

  candidates.sort((a, b) => a.updatedAt - b.updatedAt);
  return candidates;
}

