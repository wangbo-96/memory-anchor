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

// 默认初始化的记忆文件内容模板（仅在文件不存在时创建，绝不覆盖用户已有记忆）
const INITIAL_SUMMARY_TEMPLATE = `# 全局长期记忆摘要（自动维护）

> 本文件由 \`memory-anchor\` 长期记忆系统自动更新，并在每次新对话开始时自动注入。
> 为避免占用过多上下文，请保持内容精简（建议不超过 2500 字），详细内容请按需查阅 \`MEMORY.md\` 或 \`projects/\` 下的项目笔记。

## 用户稳定偏好与协作习惯

- 暂未沉淀自动记忆（后续对话会在后台整理后自动补充）。

## 跨项目通用经验与避坑

- 暂无记录。

## 项目记忆目录

- 暂无项目笔记（产生项目级记忆后会在此列出对应文件）。
`;

const INITIAL_GLOBAL_MEMORY_TEMPLATE = `# 全局长期记忆（MEMORY.md）

> 本文件保存经过去重、合并与脱敏的跨项目长期经验，你可以随时手动编辑或删除不需要的条目。
> 与 \`AGENTS.md\` 的分工：\`AGENTS.md\` 存放人工定义的硬性规范；本文件存放从历史对话中自动沉淀的软经验、偏好与避坑记录。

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
