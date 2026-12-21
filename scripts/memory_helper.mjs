/**
 * Antigravity 长期记忆整理辅助命令行工具（memory-anchor）。
 *
 * 提供四个子命令，供后台定时整理任务和手动整理流程调用：
 * 1. status       ：查看记忆库现状与待整理队列数量。
 * 2. prepare      ：加锁、筛选闲置新会话、清洗脱敏导出到 staging/，并记录整理前记忆文件快照。
 * 3. complete     ：更新已整理进度、自动检测本批改动了哪些记忆文件、追加写入 history.jsonl（保留最近 100 批）并释放锁。
 * 4. release-lock ：异常中断时手动释放整理锁。
 */

import fs from "node:fs";
import path from "node:path";
import {
  CONSOLIDATION_MARKER,
  LOCK_STALE_MS,
  MAX_SESSION_CHARS,
  MAX_TURN_CHARS,
  cleanUserInput,
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  loadMemoryState,
  makeProjectSlug,
  makeSafeFilename,
  redactSecrets,
  scanEligiblePendingSessions,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

// 整理批次历史日志最多保留最近 100 批，防止文件无限膨胀
const MAX_HISTORY_ENTRIES = 100;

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
 * 采集记忆目录内可编辑记忆文件与 raw_memories 的当前元信息快照，
 * 供 complete 阶段确定性比对本批到底改动了哪些文件。
 */
function captureMemoryFilesSnapshot(memoryRoot) {
  const snapshot = {};

  function recordFile(relKey, absPath) {
    if (!fs.existsSync(absPath)) {
      return;
    }
    try {
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        snapshot[relKey] = { size: stat.size, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // 忽略单文件读取异常
    }
  }

  recordFile("memory_summary.md", path.join(memoryRoot, "memory_summary.md"));
  recordFile("MEMORY.md", path.join(memoryRoot, "MEMORY.md"));

  const projectsDir = path.join(memoryRoot, "projects");
  if (fs.existsSync(projectsDir)) {
    for (const name of fs.readdirSync(projectsDir).sort()) {
      if (name.endsWith(".md")) {
        recordFile(`projects/${name}`, path.join(projectsDir, name));
      }
    }
  }

  const rawDir = path.join(memoryRoot, "raw_memories");
  if (fs.existsSync(rawDir)) {
    for (const name of fs.readdirSync(rawDir).sort()) {
      if (name.endsWith(".md")) {
        recordFile(`raw_memories/${name}`, path.join(rawDir, name));
      }
    }
  }

  return snapshot;
}

/**
 * 对比整理前后的文件快照，分离出：
 * - updatedMemoryFiles：被新增或修改的 memory_summary.md / MEMORY.md / projects/*.md
 * - touchedRawFiles：本批新增或修改的 raw_memories/*.md 文件名列表
 */
function diffSnapshots(beforeSnap, afterSnap) {
  const updatedMemoryFiles = [];
  const touchedRawFiles = [];

  for (const [relKey, afterMeta] of Object.entries(afterSnap)) {
    const prevMeta = beforeSnap ? beforeSnap[relKey] : null;
    const changed =
      !prevMeta ||
      prevMeta.size !== afterMeta.size ||
      Math.abs(prevMeta.mtimeMs - afterMeta.mtimeMs) >= 1;

    if (!changed) {
      continue;
    }

    if (relKey.startsWith("raw_memories/")) {
      touchedRawFiles.push(relKey.slice("raw_memories/".length));
    } else {
      updatedMemoryFiles.push(relKey);
    }
  }

  updatedMemoryFiles.sort();
  touchedRawFiles.sort();
  return { updatedMemoryFiles, touchedRawFiles };
}

/**
 * 为某场会话匹配其对应的 raw_memories 文件名（优先匹配本批刚写入的，再回退到目录已有匹配）。
 */
function findRawMemoryForConversation(memoryRoot, conversationId, touchedRawFiles) {
  const shortId = String(conversationId || "").slice(0, 8).toLowerCase();
  if (!shortId) {
    return "";
  }

  for (const name of touchedRawFiles) {
    if (name.toLowerCase().includes(shortId)) {
      return name;
    }
  }

  const rawDir = path.join(memoryRoot, "raw_memories");
  if (!fs.existsSync(rawDir)) {
    return "";
  }
  const matches = fs
    .readdirSync(rawDir)
    .filter((name) => name.endsWith(".md") && name.toLowerCase().includes(shortId))
    .sort();
  return matches.length > 0 ? matches[matches.length - 1] : "";
}

/**
 * 追加一条整理批次记录到 history.jsonl，并滚动保留最近 MAX_HISTORY_ENTRIES 批（原子写回）。
 */
function appendHistoryEntry(memoryRoot, entry) {
  const historyPath = path.join(memoryRoot, "history.jsonl");
  const records = [];

  if (fs.existsSync(historyPath)) {
    try {
      const content = fs.readFileSync(historyPath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") {
            records.push(parsed);
          }
        } catch {
          // 跳过损坏的单行
        }
      }
    } catch {
      // 忽略读取异常
    }
  }

  records.push(entry);
  const trimmedRecords =
    records.length > MAX_HISTORY_ENTRIES
      ? records.slice(records.length - MAX_HISTORY_ENTRIES)
      : records;

  const tempPath = `${historyPath}.${process.pid}.${Date.now()}.tmp`;
  const body = `${trimmedRecords.map((item) => JSON.stringify(item)).join("\n")}\n`;
  fs.writeFileSync(tempPath, body, "utf8");
  fs.renameSync(tempPath, historyPath);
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

function listFilesByExt(dirPath, ext) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const matched = [];
  for (const name of fs.readdirSync(dirPath).sort()) {
    if (name.endsWith(ext)) {
      matched.push(path.join(dirPath, name));
    }
  }
  return matched;
}

function handleStatus(memoryRoot) {
  ensureMemoryVaultInitialized(memoryRoot);
  const state = loadMemoryState(memoryRoot);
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

  const stagingDir = path.join(memoryRoot, "staging");
  fs.mkdirSync(stagingDir, { recursive: true });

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

  const excludeConvId =
    options.excludeConversationId || (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  const targetedIds = options.conversationIds
    ? options.conversationIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];

  const candidates = scanEligiblePendingSessions(memoryRoot, {
    idleMinutes: options.idleMinutes,
    force: options.force,
    excludeConversationId: excludeConvId,
    onlyConversationIds: targetedIds,
  });

  if (candidates.length === 0) {
    releaseLock(memoryRoot);
    writeStdoutJson({ status: "noop", message: "当前没有达到整理条件的新会话", staged: [] }, true);
    return;
  }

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

  // 记录本批整理前的文件快照，供 complete 阶段精确计算本批更新了哪些记忆文件
  const trigger = options.trigger || (options.force ? "manual" : "scheduled");
  const beforeSnapshot = captureMemoryFilesSnapshot(memoryRoot);

  writeJsonAtomic(path.join(stagingDir, "manifest.json"), {
    startedAtIso: new Date().toISOString(),
    trigger,
    beforeSnapshot,
    staged: stagedItems,
  });

  writeStdoutJson({ status: "ready", count: stagedItems.length, staged: stagedItems }, true);
}

function handleComplete(memoryRoot, options) {
  const stagingDir = path.join(memoryRoot, "staging");
  const manifestPath = path.join(stagingDir, "manifest.json");
  const state = loadMemoryState(memoryRoot);
  const processedMap = state.processed || {};

  let manifest = {};
  let stagedItems = [];
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(manifest.staged)) {
        stagedItems = manifest.staged;
      }
    } catch {
      manifest = {};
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
  const afterSnapshot = captureMemoryFilesSnapshot(memoryRoot);
  const { updatedMemoryFiles, touchedRawFiles } = diffSnapshots(
    manifest.beforeSnapshot || null,
    afterSnapshot
  );

  const completedIds = [];
  const keptPendingIds = [];
  const sessionRecords = [];

  for (const item of stagedItems) {
    const convId = String(item.conversationId || "");
    if (!targetIds.has(convId)) {
      continue;
    }

    const rawMemoryFile = findRawMemoryForConversation(memoryRoot, convId, touchedRawFiles);
    processedMap[convId] = {
      processedAt: nowIso,
      transcriptSize: item.transcriptSize || 0,
      transcriptMtimeMs: item.transcriptMtimeMs || 0,
      projectSlug: item.projectSlug || "",
      workspacePath: item.workspacePath || "",
      ...(rawMemoryFile ? { rawMemoryFile } : {}),
    };
    completedIds.push(convId);

    sessionRecords.push({
      conversationId: convId,
      projectSlug: item.projectSlug || "",
      workspacePath: item.workspacePath || "",
      turnCount: item.turnCount || 0,
      rawMemoryFile,
      extracted: Boolean(rawMemoryFile),
    });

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
    const batchId = `${nowIso.replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;
    appendHistoryEntry(memoryRoot, {
      batchId,
      startedAt: manifest.startedAtIso || nowIso,
      completedAt: nowIso,
      trigger: manifest.trigger || "scheduled",
      sessionCount: sessionRecords.length,
      extractedCount: sessionRecords.filter((s) => s.extracted).length,
      updatedFiles: updatedMemoryFiles,
      sessions: sessionRecords,
    });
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
      updatedFiles: updatedMemoryFiles,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
    },
    true
  );
}

function parseCliArgs(argv) {
  const command = argv[0] || "";
  const options = {
    idleMinutes: 15,
    maxSessions: 10,
    excludeConversationId: "",
    trigger: "",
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
    } else if (arg === "--trigger" && argv[i + 1] !== undefined) {
      options.trigger = String(argv[i + 1]);
      i += 1;
    } else if (
      (arg === "--conversation-ids" || arg === "--conversation-id") &&
      argv[i + 1] !== undefined
    ) {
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
