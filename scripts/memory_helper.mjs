/**
 * Antigravity 长期记忆整理辅助命令行工具（memory-anchor）。
 *
 * 提供四个子命令，供后台定时整理任务和手动整理流程调用：
 * 1. status       ：查看记忆库现状与待整理队列数量。
 * 2. prepare      ：加锁、筛选闲置新会话、清洗并脱敏导出到 staging/ 目录。
 * 3. complete     ：更新已整理进度、安全清理队列与临时文件并释放锁。
 * 4. release-lock ：异常中断时手动释放整理锁。
 */

import fs from "node:fs";
import path from "node:path";
import {
  CONSOLIDATION_MARKER,
  LOCK_STALE_MS,
  MAX_SESSION_CHARS,
  MAX_TURN_CHARS,
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  hasIgnoredPathSegment,
  makeProjectSlug,
  makeSafeFilename,
  redactSecrets,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

/**
 * 读取已处理会话状态文件；不存在或损坏时返回默认结构。
 */
function loadState(memoryRoot) {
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
 * 尝试获取整理锁；若已有活跃锁返回 false，若锁文件超时残留则自动清理后重新加锁。
 */
function acquireLock(memoryRoot) {
  const lockPath = path.join(memoryRoot, ".consolidate.lock");
  fs.mkdirSync(memoryRoot, { recursive: true });
  const nowMs = Date.now();

  if (fs.existsSync(lockPath)) {
    let isFreshLock = true;
    try {
      const lockData = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const createdAtMs = Number(lockData.createdAtMs || 0);
      if (nowMs - createdAtMs >= LOCK_STALE_MS) {
        isFreshLock = false;
      }
    } catch {
      const stat = fs.statSync(lockPath);
      if (nowMs - stat.mtimeMs >= LOCK_STALE_MS) {
        isFreshLock = false;
      }
    }

    if (isFreshLock) {
      return false;
    }

    try {
      fs.unlinkSync(lockPath);
    } catch {
      return false;
    }
  }

  try {
    const fd = fs.openSync(lockPath, "wx");
    try {
      const lockPayload = {
        pid: process.pid,
        createdAtMs: nowMs,
        createdAtIso: new Date(nowMs).toISOString(),
      };
      fs.writeFileSync(fd, JSON.stringify(lockPayload, null, 2), "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 释放整理锁文件。
 */
function releaseLock(memoryRoot) {
  const lockPath = path.join(memoryRoot, ".consolidate.lock");
  if (!fs.existsSync(lockPath)) {
    return;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // 忽略删除异常
  }
}

/**
 * 去掉 USER_INPUT 中的系统附加元数据标签，只保留用户真正提出的内容。
 */
function cleanUserInput(rawContent) {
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
 * 解析单场对话的 transcript.jsonl，返回 { isSelfJob, digestBody, turnCount }。
 */
function extractTranscriptDigest(transcriptPath) {
  if (!fs.existsSync(transcriptPath)) {
    return { isSelfJob: false, digestBody: "", turnCount: 0 };
  }

  const content = fs.readFileSync(transcriptPath, "utf8");
  const rawLines = content.split(/\r?\n/);
  const blocks = [];
  let turnCount = 0;
  let totalChars = 0;

  for (const rawLine of rawLines) {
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

    const stepType = String(item.type || "");
    const createdAt = String(item.created_at || "");
    let block = "";

    if (stepType === "USER_INPUT") {
      const userText = cleanUserInput(item.content);
      if (userText.includes(CONSOLIDATION_MARKER)) {
        return { isSelfJob: true, digestBody: "", turnCount: 0 };
      }
      if (!userText) {
        continue;
      }

      let safeText = redactSecrets(userText);
      if (safeText.length > MAX_TURN_CHARS) {
        safeText = `${safeText.slice(0, MAX_TURN_CHARS)}\n...[已截断]`;
      }
      block = `### 用户 (${createdAt})\n${safeText}\n`;
      turnCount += 1;
    } else if (stepType === "PLANNER_RESPONSE") {
      const assistantText = String(item.content || "").trim();
      const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      const toolNames = [];
      for (const call of toolCalls) {
        if (call && typeof call === "object" && call.name) {
          toolNames.push(String(call.name));
        }
      }

      if (!assistantText && toolNames.length === 0) {
        continue;
      }

      const parts = [];
      if (toolNames.length > 0) {
        parts.push(`调用工具: ${toolNames.join(", ")}`);
      }
      if (assistantText) {
        let safeReply = redactSecrets(assistantText);
        if (safeReply.length > MAX_TURN_CHARS) {
          safeReply = `${safeReply.slice(0, MAX_TURN_CHARS)}\n...[已截断]`;
        }
        parts.push(safeReply);
      }
      block = `### 助手 (${createdAt})\n${parts.join("\n")}\n`;
    } else {
      // 跳过冗长的原始工具输出和内部思考过程，降低 token 消耗与噪声
      continue;
    }

    if (totalChars + block.length > MAX_SESSION_CHARS) {
      blocks.push("\n...[该会话后续内容超过单会话长度上限，已截断]\n");
      break;
    }

    blocks.push(block);
    totalChars += block.length;
  }

  return {
    isSelfJob: false,
    digestBody: blocks.join("\n").trim(),
    turnCount,
  };
}

/**
 * 列出目录下匹配扩展名的文件列表。
 */
function listFilesByExt(dirPath, ext) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const names = fs.readdirSync(dirPath).sort();
  const matched = [];
  for (const name of names) {
    if (name.endsWith(ext)) {
      matched.push(path.join(dirPath, name));
    }
  }
  return matched;
}

function handleStatus(memoryRoot) {
  ensureMemoryVaultInitialized(memoryRoot);
  const state = loadState(memoryRoot);
  const pendingFiles = listFilesByExt(path.join(memoryRoot, "pending"), ".json");
  const projectFiles = listFilesByExt(path.join(memoryRoot, "projects"), ".md");
  const rawFiles = listFilesByExt(path.join(memoryRoot, "raw_memories"), ".md");
  const lockPath = path.join(memoryRoot, ".consolidate.lock");

  writeStdoutJson(
    {
      memoryRoot,
      hasSummary: fs.existsSync(path.join(memoryRoot, "memory_summary.md")),
      hasGlobalMemory: fs.existsSync(path.join(memoryRoot, "MEMORY.md")),
      pendingCount: pendingFiles.length,
      processedCount: Object.keys(state.processed || {}).length,
      projectMemoryCount: projectFiles.length,
      rawMemoryCount: rawFiles.length,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
      locked: fs.existsSync(lockPath),
    },
    true
  );
}

function handlePrepare(memoryRoot, options) {
  ensureMemoryVaultInitialized(memoryRoot);

  if (!acquireLock(memoryRoot)) {
    writeStdoutJson(
      { status: "locked", message: "已有另一个记忆整理任务正在运行", staged: [] },
      true
    );
    return;
  }

  const pendingDir = path.join(memoryRoot, "pending");
  const stagingDir = path.join(memoryRoot, "staging");
  fs.mkdirSync(stagingDir, { recursive: true });

  // 清理上一次残留的临时导出文件
  for (const entry of fs.readdirSync(stagingDir)) {
    const fullPath = path.join(stagingDir, entry);
    try {
      if (fs.statSync(fullPath).isFile()) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // 忽略清理失败
    }
  }

  const pendingFiles = listFilesByExt(pendingDir, ".json");
  if (pendingFiles.length === 0) {
    releaseLock(memoryRoot);
    writeStdoutJson({ status: "noop", message: "暂无待整理会话", staged: [] }, true);
    return;
  }

  const state = loadState(memoryRoot);
  const processedMap = state.processed || {};
  const nowSec = Date.now() / 1000;
  const idleSeconds = Math.max(0, options.idleMinutes) * 60;
  const excludeConvId =
    options.excludeConversationId || (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();

  const candidates = [];
  for (const pendingFile of pendingFiles) {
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
    if (excludeConvId && convId === excludeConvId) {
      continue;
    }
    if (hasIgnoredPathSegment(transcriptPath)) {
      continue;
    }
    if (!options.force && nowSec - updatedAt < idleSeconds) {
      continue;
    }

    if (!fs.existsSync(transcriptPath)) {
      // 对话日志已被删掉时清理失效排队项
      try {
        fs.unlinkSync(pendingFile);
      } catch {
        // 忽略删除异常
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
          // 忽略删除异常
        }
        continue;
      }
    }

    candidates.push({ updatedAt, pendingFile, meta, transcriptPath, stat });
  }

  // 按时间先后顺序整理，保持记忆演进顺序自然
  candidates.sort((a, b) => a.updatedAt - b.updatedAt);

  const stagedItems = [];
  for (const candidate of candidates) {
    if (stagedItems.length >= options.maxSessions) {
      break;
    }

    const convId = String(candidate.meta.conversationId || "").trim();
    const extracted = extractTranscriptDigest(candidate.transcriptPath);
    if (extracted.isSelfJob || extracted.turnCount === 0 || !extracted.digestBody) {
      try {
        fs.unlinkSync(candidate.pendingFile);
      } catch {
        // 忽略删除异常
      }
      continue;
    }

    let primaryWorkspace = "";
    if (Array.isArray(candidate.meta.workspacePaths) && candidate.meta.workspacePaths.length > 0) {
      primaryWorkspace = String(candidate.meta.workspacePaths[0] || "");
    } else if (candidate.meta.cwd) {
      primaryWorkspace = String(candidate.meta.cwd);
    }

    const projectSlug = primaryWorkspace ? makeProjectSlug(primaryWorkspace) : "";
    const safeId = makeSafeFilename(convId);
    const stagingFile = path.join(stagingDir, `${safeId}.md`);

    const headerLines = [
      `# 待整理会话：${convId}`,
      "",
      `- 工作区路径：${primaryWorkspace || "未知"}`,
      `- 项目标识：${projectSlug || "通用/无项目"}`,
      `- 最后活跃时间：${candidate.meta.updatedAtIso || ""}`,
      `- 有效用户轮次：${extracted.turnCount}`,
      "",
      "---",
      "",
      extracted.digestBody,
      "",
    ];
    fs.writeFileSync(stagingFile, headerLines.join("\n"), "utf8");

    stagedItems.push({
      conversationId: convId,
      pendingFile: candidate.pendingFile,
      stagingFile,
      workspacePath: primaryWorkspace,
      projectSlug,
      queuedUpdatedAt: candidate.updatedAt,
      transcriptSize: candidate.stat.size,
      transcriptMtimeMs: candidate.stat.mtimeMs,
      turnCount: extracted.turnCount,
    });
  }

  if (stagedItems.length === 0) {
    releaseLock(memoryRoot);
    writeStdoutJson(
      { status: "noop", message: "当前没有达到整理条件的新会话", staged: [] },
      true
    );
    return;
  }

  writeJsonAtomic(path.join(stagingDir, "manifest.json"), {
    createdAtIso: new Date().toISOString(),
    staged: stagedItems,
  });

  writeStdoutJson(
    { status: "ready", count: stagedItems.length, staged: stagedItems },
    true
  );
}

function handleComplete(memoryRoot, options) {
  const stagingDir = path.join(memoryRoot, "staging");
  const manifestPath = path.join(stagingDir, "manifest.json");
  const state = loadState(memoryRoot);
  const processedMap = state.processed || {};

  let stagedItems = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(manifest.staged)) {
        stagedItems = manifest.staged;
      }
    } catch {
      stagedItems = [];
    }
  }

  const targetIds = new Set();
  if (options.allStaged) {
    for (const item of stagedItems) {
      targetIds.add(String(item.conversationId || ""));
    }
  } else if (options.conversationIds) {
    for (const rawId of options.conversationIds.split(",")) {
      const cleaned = rawId.trim();
      if (cleaned) {
        targetIds.add(cleaned);
      }
    }
  }

  const nowIso = new Date().toISOString();
  const completedIds = [];
  const keptPendingIds = [];

  for (const item of stagedItems) {
    const convId = String(item.conversationId || "");
    if (!targetIds.has(convId)) {
      continue;
    }

    processedMap[convId] = {
      processedAt: nowIso,
      transcriptSize: item.transcriptSize || 0,
      transcriptMtimeMs: item.transcriptMtimeMs || 0,
      projectSlug: item.projectSlug || "",
      workspacePath: item.workspacePath || "",
    };
    completedIds.push(convId);

    // 若排队文件在整理期间收到了新对话轮次，则保留排队文件待下次继续整理
    const pendingFile = String(item.pendingFile || "");
    const stagedUpdatedAt = Number(item.queuedUpdatedAt || 0);
    if (pendingFile && fs.existsSync(pendingFile)) {
      let shouldDelete = true;
      try {
        const latestMeta = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
        const latestUpdatedAt = Number(latestMeta.updatedAt || 0);
        if (latestUpdatedAt > stagedUpdatedAt + 0.001) {
          shouldDelete = false;
        }
      } catch {
        shouldDelete = true;
      }

      if (shouldDelete) {
        try {
          fs.unlinkSync(pendingFile);
        } catch {
          // 忽略删除异常
        }
      } else {
        keptPendingIds.push(convId);
      }
    }
  }

  state.processed = processedMap;
  if (completedIds.length > 0) {
    state.lastConsolidatedAt = nowIso;
  }
  writeJsonAtomic(path.join(memoryRoot, "state.json"), state);

  if (fs.existsSync(stagingDir)) {
    for (const entry of fs.readdirSync(stagingDir)) {
      const fullPath = path.join(stagingDir, entry);
      try {
        if (fs.statSync(fullPath).isFile()) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // 忽略清理异常
      }
    }
  }

  releaseLock(memoryRoot);
  writeStdoutJson(
    {
      status: "completed",
      completedIds,
      keptPendingIds,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
    },
    true
  );
}

/**
 * 解析命令行参数，保持直观、零外部依赖。
 */
function parseCliArgs(argv) {
  const command = argv[0] || "";
  const options = {
    idleMinutes: 15,
    maxSessions: 10,
    excludeConversationId: "",
    force: false,
    allStaged: false,
    conversationIds: "",
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") {
      options.force = true;
    } else if (arg === "--all-staged") {
      options.allStaged = true;
    } else if (arg === "--idle-minutes" && argv[i + 1] !== undefined) {
      options.idleMinutes = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-sessions" && argv[i + 1] !== undefined) {
      options.maxSessions = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--exclude-conversation-id" && argv[i + 1] !== undefined) {
      options.excludeConversationId = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--conversation-ids" && argv[i + 1] !== undefined) {
      options.conversationIds = String(argv[i + 1]);
      i += 1;
    }
  }

  return { command, options };
}

function main() {
  const { command, options } = parseCliArgs(process.argv.slice(2));
  const memoryRoot = getMemoryRoot();

  if (command === "status") {
    handleStatus(memoryRoot);
    return;
  }
  if (command === "prepare") {
    handlePrepare(memoryRoot, options);
    return;
  }
  if (command === "complete") {
    handleComplete(memoryRoot, options);
    return;
  }
  if (command === "release-lock") {
    releaseLock(memoryRoot);
    writeStdoutJson({ status: "unlocked" }, true);
    return;
  }

  process.stderr.write(
    "用法: node memory_helper.mjs <status|prepare|complete|release-lock> [选项]\n"
  );
  process.exit(1);
}

main();
