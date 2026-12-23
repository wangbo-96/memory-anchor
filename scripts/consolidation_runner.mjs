/**
 * memory-anchor 后台整理执行与本地会话接口公共模块（纯 Node.js 标准库，零依赖）。
 *
 * 供定时门卫脚本（consolidation_gate.mjs）和常驻守护脚本（consolidation_daemon.mjs）共用：
 * 1. 拼装标准两步整理提示词（支持定时批量整理与指定单场对话精准整理）。
 * 2. 跨平台调用 agentapi 启动或复用后台整理会话。
 * 3. 通过本机 ConversationService 查询会话运行状态（避免打扰仍在运行的对话）并在整理完成后自动归档。
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { writeJsonAtomic } from "./memory_core.mjs";

// 后台整理会话标题前缀（用于识别整理任务自身，防止切会话检测误判）
export const CONSOLIDATION_TITLE_PREFIX = "Memory Anchor ";
export const SCHEDULED_JOB_TITLE = "Memory Anchor 自动整理";
export const AFTER_CHAT_JOB_TITLE = "Memory Anchor 对话整理";

/**
 * 拼装整理任务提示词（引用当前机器上真实的绝对路径）。
 * 当传入 conversationIds 时，仅精准整理指定会话并标记触发来源为 after_chat。
 */
export function buildConsolidationPrompt(pluginRoot, memoryRoot, options = {}) {
  const helperScript = path.join(pluginRoot, "scripts", "memory_helper.mjs");
  const skillFile = path.join(pluginRoot, "skills", "memory-consolidation", "SKILL.md");
  const globalMemoryFile = path.join(memoryRoot, "MEMORY.md");
  const summaryFile = path.join(memoryRoot, "memory_summary.md");
  const helperArg = helperScript.includes(" ") ? `"${helperScript}"` : helperScript;

  const targetIds = Array.isArray(options.conversationIds)
    ? options.conversationIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  const maxSessions = Number(options.maxSessions) > 0 ? Number(options.maxSessions) : 10;
  const idleMinutes = options.idleMinutes === undefined ? 15 : Number(options.idleMinutes);
  const trigger = String(options.trigger || (targetIds.length > 0 ? "after_chat" : "scheduled"));

  let prepareCmd = `node ${helperArg} prepare`;
  if (targetIds.length > 0) {
    prepareCmd += ` --conversation-ids ${targetIds.join(",")} --max-sessions ${maxSessions} --trigger ${trigger}`;
  } else {
    prepareCmd += ` --idle-minutes ${idleMinutes} --max-sessions ${maxSessions} --trigger ${trigger}`;
  }

  return (
    `[MEMORY_CONSOLIDATION_JOB] 请阅读技能文件 ${skillFile}，` +
    `严格按照其中的两步整理与防膨胀流程（Phase 1 单会话脱敏提取 + Phase 2 分层合并、擦黑板防膨胀与摘要刷新）整理待处理会话。` +
    `步骤：1）先执行命令 ${prepareCmd}；` +
    `2）如果输出 status 为 noop 或 locked，直接汇报状态并结束；` +
    `3）如果 status 为 ready，按手册完成脱敏提取，遵循字数预算上限（memory_summary.md ≤ 1800 字且不写项目目录，MEMORY.md 与 projects/<slug>.md ≤ 3500 字，项目速览 ≤ 600 字；若返回 budgetActionRequired 须同步执行瘦身）按需更新 ${globalMemoryFile}、相关项目三段式笔记及 ${summaryFile}；` +
    `4）最后务必执行 node ${helperArg} complete --all-staged 标记完成、自动归档过期草稿并释放锁（若中途失败无法继续则执行 release-lock）。`
  );
}

/**
 * 直接调用 agentapi（不经过 shell，避免参数转义与 Windows .bat 找不到可执行文件问题）。
 * 优先使用调度器/Sidecar 注入的 ANTIGRAVITY_AGENTAPI_EXE，其次回退到本机可执行文件。
 */
export function invokeAgentApi(agentApiArgs) {
  const exe = (process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (exe) {
    return spawnSync(exe, ["agentapi", ...agentApiArgs], {
      env: process.env,
      encoding: "utf8",
      windowsHide: true,
    });
  }

  // Windows 下若环境变量未注入 ANTIGRAVITY_AGENTAPI_EXE，从 agentapi.bat 解析真实 exe 路径
  if (process.platform === "win32") {
    const whereRes = spawnSync("where.exe", ["agentapi.bat"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const batPath = String(whereRes.stdout || "")
      .split(/\r?\n/)[0]
      .trim();
    if (batPath && fs.existsSync(batPath)) {
      const batText = fs.readFileSync(batPath, "utf8");
      const exeMatch = batText.match(/"([^"]+language_server[^"]*\.exe)"/i);
      if (exeMatch && fs.existsSync(exeMatch[1])) {
        return spawnSync(exeMatch[1], ["agentapi", ...agentApiArgs], {
          env: process.env,
          encoding: "utf8",
          windowsHide: true,
        });
      }
    }
  }

  return spawnSync("agentapi", agentApiArgs, {
    env: process.env,
    encoding: "utf8",
    windowsHide: true,
  });
}

/**
 * 从 agentapi new-conversation 的标准输出中提取新建会话的 ID。
 *
 * 注意：agentapi 返回的 JSON 中，prompt 字段排在 conversationId 之前，且 prompt 里可能包含
 * 被整理的用户正常对话 UUID（例如 --conversation-ids <uuid>）。
 * 因此 JSON 解析成功时只认明确的会话 ID 字段，绝不回退到全文正则盲抓；
 * 仅在非 JSON 纯文本输出时才做 UUID 兜底，并跳过 excludeIds 中的待整理对话编号。
 */
export function extractConversationIdFromOutput(stdoutText, excludeIds = []) {
  const text = String(stdoutText || "").trim();
  if (!text) {
    return "";
  }

  const excludedSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean)
  );

  let parsed = null;
  let parsedAsJson = false;
  try {
    parsed = JSON.parse(text);
    parsedAsJson = Boolean(parsed && typeof parsed === "object");
  } catch {
    parsedAsJson = false;
  }

  if (parsedAsJson) {
    // 按常见返回结构逐个读取新建会话 ID，避免读到 prompt 文本里的无关 UUID
    const candidates = [
      parsed.response && parsed.response.newConversation && parsed.response.newConversation.conversationId,
      parsed.response && parsed.response.newConversation && parsed.response.newConversation.id,
      parsed.payload && parsed.payload.newConversation && parsed.payload.newConversation.conversationId,
      parsed.payload && parsed.payload.newConversation && parsed.payload.newConversation.id,
      parsed.newConversation && parsed.newConversation.conversationId,
      parsed.newConversation && parsed.newConversation.id,
      parsed.response && parsed.response.conversation && parsed.response.conversation.id,
      parsed.response && parsed.response.conversation && parsed.response.conversation.conversationId,
      parsed.response && parsed.response.conversationId,
      parsed.conversation && parsed.conversation.id,
      parsed.conversation && parsed.conversation.conversationId,
      parsed.conversationId,
      parsed.conversation_id,
    ];

    for (const candidate of candidates) {
      if (typeof candidate !== "string") {
        continue;
      }
      const trimmed = candidate.trim();
      if (trimmed && !excludedSet.has(trimmed.toLowerCase())) {
        return trimmed;
      }
    }

    // JSON 已成功解析但未找到明确的新会话 ID 字段，直接返回空，防止误抓 prompt 中的用户对话 ID
    return "";
  }

  // 仅在非 JSON 纯文本输出时回退到 UUID 匹配，同时跳过被整理的目标会话 ID
  const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  for (const match of text.matchAll(uuidPattern)) {
    const matchedId = match[0];
    if (matchedId && !excludedSet.has(matchedId.toLowerCase())) {
      return matchedId;
    }
  }
  return "";
}

export function getReuseStatePath(memoryRoot) {
  return path.join(memoryRoot, ".reuse_conversation.json");
}

export function loadSavedReuseConversationId(memoryRoot) {
  const filePath = getReuseStatePath(memoryRoot);
  if (!fs.existsSync(filePath)) {
    return "";
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
  } catch {
    return "";
  }
}

export function saveReuseConversationId(memoryRoot, conversationId) {
  if (!conversationId) {
    return;
  }
  writeJsonAtomic(getReuseStatePath(memoryRoot), {
    conversationId,
    updatedAtIso: new Date().toISOString(),
  });
}

/**
 * 构造计划执行的 agentapi 参数（供 --dry-run 与实际启动共用）。
 */
export function buildAgentApiLaunchPlan({ memoryRoot, promptText, model, reuseConversation, title }) {
  const jobTitle = title || SCHEDULED_JOB_TITLE;
  const newConvArgs = ["new-conversation"];
  if (model) {
    newConvArgs.push(`--model=${model}`);
  }
  newConvArgs.push(`--title=${jobTitle}`, "--", promptText);

  const savedReuseId = reuseConversation ? loadSavedReuseConversationId(memoryRoot) : "";
  if (savedReuseId) {
    const sendArgs = ["send-message", "--as-user"];
    if (model) {
      sendArgs.push(`--model=${model}`);
    }
    sendArgs.push(savedReuseId, promptText);
    return {
      savedReuseId,
      sendArgs,
      newConvArgs,
    };
  }

  return {
    savedReuseId: "",
    sendArgs: null,
    newConvArgs,
  };
}

/**
 * 启动一次后台整理会话（若开启复用且存在历史整理会话 ID，先尝试续发，失败自动回退为新建）。
 */
export function launchConsolidationConversation({
  memoryRoot,
  promptText,
  model,
  reuseConversation,
  title,
  excludeIds = [],
  logPrefix = "[memory-anchor runner]",
}) {
  const excludedSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const plan = buildAgentApiLaunchPlan({
    memoryRoot,
    promptText,
    model,
    reuseConversation,
    title,
  });

  if (plan.savedReuseId && plan.sendArgs && !excludedSet.has(plan.savedReuseId.toLowerCase())) {
    const sendRes = invokeAgentApi(plan.sendArgs);
    if (sendRes.status === 0) {
      return {
        ok: true,
        reused: true,
        conversationId: plan.savedReuseId,
        stdout: sendRes.stdout || "",
        stderr: sendRes.stderr || "",
        status: 0,
        error: null,
      };
    }
    process.stderr.write(
      `${logPrefix} 复用旧整理会话失败，自动回退为新建会话: ${sendRes.stderr || sendRes.error?.message || ""}\n`
    );
  }

  const launchRes = invokeAgentApi(plan.newConvArgs);
  if (launchRes.status !== 0) {
    return {
      ok: false,
      reused: false,
      conversationId: "",
      stdout: launchRes.stdout || "",
      stderr: launchRes.stderr || "",
      status: launchRes.status || 1,
      error: launchRes.error || null,
    };
  }

  const newId = extractConversationIdFromOutput(launchRes.stdout, excludeIds);
  if (reuseConversation && newId) {
    saveReuseConversationId(memoryRoot, newId);
  }

  return {
    ok: true,
    reused: false,
    conversationId: newId,
    stdout: launchRes.stdout || "",
    stderr: launchRes.stderr || "",
    status: 0,
    error: null,
  };
}

function parseLsAddress() {
  const raw = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  if (!raw) {
    return null;
  }
  const idx = raw.lastIndexOf(":");
  if (idx <= 0) {
    return null;
  }
  const host = raw.slice(0, idx).replace(/^\[|\]$/g, "");
  const port = Number(raw.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0) {
    return null;
  }
  return { host, port };
}

function postConversationService(method, payloadObj, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const addr = parseLsAddress();
    if (!addr) {
      reject(new Error("ANTIGRAVITY_LS_ADDRESS unavailable"));
      return;
    }

    const body = Buffer.from(JSON.stringify(payloadObj || {}), "utf8");
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";

    const req = http.request(
      {
        host: addr.host,
        port: addr.port,
        path: `/product.v1.ConversationService/${method}`,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf,
          "Content-Length": body.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 120)}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * 查询本机某场对话的元数据与实时运行状态；接口不可达时返回 null（调用方优雅降级）。
 */
export async function getConversationInfo(conversationId) {
  const id = String(conversationId || "").trim();
  if (!id) {
    return null;
  }
  try {
    const resp = await postConversationService("GetConversation", { conversationId: id }, 3000);
    if (resp && resp.conversation && typeof resp.conversation === "object") {
      return resp.conversation;
    }
    return resp && typeof resp === "object" ? resp : null;
  } catch {
    return null;
  }
}

/**
 * 将后台整理完成的对话自动归档隐藏，避免刷屏左侧对话列表。
 *
 * 安全护栏：默认在归档前核验对话 ID 不属于待整理目标，且对话标题必须以 "Memory Anchor " 开头，
 * 确保绝对不会误归档用户的任何正常对话。
 */
export async function archiveConversation(conversationId, options = {}) {
  const id = String(conversationId || "").trim();
  if (!id) {
    return false;
  }

  const excludedSet = new Set(
    (Array.isArray(options.excludeIds) ? options.excludeIds : [])
      .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (excludedSet.has(id.toLowerCase())) {
    return false;
  }

  const requireConsolidationTitle = options.requireConsolidationTitle !== false;
  if (requireConsolidationTitle) {
    const info = await getConversationInfo(id);
    const title = String((info && info.annotations && info.annotations.title) || "");
    if (!title.startsWith(CONSOLIDATION_TITLE_PREFIX)) {
      return false;
    }
  }

  try {
    await postConversationService(
      "UpdateConversation",
      {
        conversationId: id,
        annotations: { archived: true },
      },
      3000
    );
    return true;
  } catch {
    return false;
  }
}
