/**
 * Antigravity Stop 钩子脚本（memory-anchor）。
 *
 * 在每轮对话结束时轻量执行（毫秒级，不调用模型、不卡主对话）：
 * 1. 跳过记忆整理任务自身的会话，防止无限循环自引用。
 * 2. 将当前会话元数据原子写入 ~/.gemini/memories/pending/<conversation-id>.json，
 *    等待后台定时任务或手动整理流程执行两步脱敏提取与合并。
 * 3. 始终返回 {"decision": "allow"}，绝不阻断正常对话结束。
 */

import fs from "node:fs";
import path from "node:path";
import {
  CONSOLIDATION_MARKER,
  getMemoryRoot,
  hasIgnoredPathSegment,
  makeSafeFilename,
  readStdinJson,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

function emitAllow() {
  writeStdoutJson({ decision: "allow" });
}

/**
 * 判断当前对话是不是记忆整理任务本身（检查最后输入与日志开头一小段）。
 */
function isConsolidationSession(lastUserInput, transcriptPath) {
  if (String(lastUserInput || "").includes(CONSOLIDATION_MARKER)) {
    return true;
  }

  if (!fs.existsSync(transcriptPath)) {
    return false;
  }

  let fd;
  try {
    // 仅读取文件开头 8 KB，足以命中首条用户指令中的任务标记，保持毫秒级耗时
    fd = fs.openSync(transcriptPath, "r");
    const buffer = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const headText = buffer.subarray(0, bytesRead).toString("utf8");
    return headText.includes(CONSOLIDATION_MARKER);
  } catch {
    return false;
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

function main() {
  const event = readStdinJson();
  const conversationId = String(event.conversationId || "").trim();
  const transcriptPath = String(event.transcriptPath || "").trim();

  if (!conversationId || !transcriptPath) {
    emitAllow();
    return;
  }

  if (hasIgnoredPathSegment(transcriptPath)) {
    emitAllow();
    return;
  }

  if (isConsolidationSession(event.lastUserInput, transcriptPath)) {
    emitAllow();
    return;
  }

  const memoryRoot = getMemoryRoot();
  const pendingDir = path.join(memoryRoot, "pending");
  const safeId = makeSafeFilename(conversationId);
  const pendingFile = path.join(pendingDir, `${safeId}.json`);

  const nowMs = Date.now();
  const payload = {
    conversationId,
    transcriptPath,
    workspacePaths: Array.isArray(event.workspacePaths) ? event.workspacePaths : [],
    cwd: String(event.cwd || ""),
    terminationReason: String(event.terminationReason || ""),
    updatedAt: nowMs / 1000,
    updatedAtIso: new Date(nowMs).toISOString(),
  };

  try {
    writeJsonAtomic(pendingFile, payload);
  } catch (error) {
    process.stderr.write(`[memory-anchor session_stop_hook] 写入待整理队列失败: ${error.message}\n`);
  }

  emitAllow();
}

try {
  main();
} catch (error) {
  process.stderr.write(`[memory-anchor session_stop_hook] ${error.message}\n`);
  emitAllow();
}
