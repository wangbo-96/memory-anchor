/**
 * Memory Anchor 官方 MCP App 本地服务端（纯 Node.js 标准库，零第三方运行时依赖）。
 *
 * 通过 stdio JSON-RPC 2.0 为 Antigravity 提供：
 * 1. UI 资源 ui://memory-anchor/app.html（MIME: text/html;profile=mcp-app），
 *    同时注册左侧全局导航入口（global，全宽大屏）与右侧辅助栏入口（aux_pane）。
 * 2. 入口工具 open_memory_anchor：支持侧边栏一键打开、右侧栏打开与对话调用。
 * 3. 仅供界面内部调用的 app-only 工具（visibility: ["app"]，不占用模型工具列表）：
 *    - get_overview / get_live_status / get_models
 *    - save_schedule
 *    - get_history / get_raw_memory
 *    - get_memory_file / save_memory_file
 *    - check_update / apply_update
 */

import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  GLOBAL_MEMORY_BUDGET_CHARS,
  GLOBAL_SUMMARY_BUDGET_CHARS,
  PROJECT_MEMORY_BUDGET_CHARS,
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  hasIgnoredPathSegment,
} from "./memory_core.mjs";
import {
  CONSOLIDATOR_SIDECAR_ID,
  DEFAULT_AFTER_CHAT_MODEL,
  detectLocalTimezone,
  getConsolidatorSidecarPath,
  parseCurrentSchedule,
  resolveScheduleConfig,
  writeAutomationConfig,
} from "./schedule_config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const APP_RESOURCE_URI = "ui://memory-anchor/app.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

// 单文件编辑大小上限（512 KB），防止误粘贴超大文本
const MAX_EDIT_BYTES = 512 * 1024;

// 自动档位选项（Antigravity 官方 agentapi 通用档位别名，跨账号始终有效）
const AUTO_TIER_MODELS = [
  { id: "", label: "系统默认（自动分配 flash 均衡档）" },
  { id: "flash_lite", label: "自动轻快档（flash_lite，最省额度）" },
  { id: "flash", label: "自动均衡档（flash，速度与质量均衡）" },
  { id: "pro", label: "自动强力档（pro，更细致、耗额较高）" },
];

// 未检测到 agy CLI 或离线时的常用模型兜底清单
const FALLBACK_ACCOUNT_MODELS = [
  { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
  { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
  { id: "gemini-helium-high", label: "Gemini Helium (High)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen (Low)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" },
  { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)" },
  { id: "gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
  { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
];

// 模型分组展示顺序：优先把适合记忆整理的快/省额度模型放在前面
const MODEL_GROUP_ORDER = [
  "Gemini Helium（快且省额度，推荐整理）",
  "Gemini Hydrogen（轻量快速）",
  "Gemini Carbon（均衡推理）",
  "Gemini Neon（旗舰深度推理）",
  "Orchestrator（规划 + 执行组合）",
  "Claude",
  "Gemini 其他",
  "其他可用模型",
];

const LIVE_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_MODELS_CACHE_TTL_MS = 60 * 1000;
let modelsCache = null;
let inflightModelsPromise = null;

function getConfigDir() {
  const custom = (process.env.ANTIGRAVITY_CONFIG_DIR || "").trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".gemini", "config");
}

function getAppDataDir() {
  const custom = (process.env.ANTIGRAVITY_APP_DATA_DIR || "").trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".gemini", "antigravity");
}

function readLocalPluginManifest() {
  const manifestPath = path.join(PLUGIN_ROOT, "plugin.json");
  try {
    const data = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return {
      name: String(data.name || "memory-anchor"),
      version: String(data.version || "0.0.0"),
      repository:
        typeof data.repository === "string"
          ? data.repository.trim()
          : data.repository && typeof data.repository.url === "string"
            ? data.repository.url.trim()
            : "",
    };
  } catch {
    return { name: "memory-anchor", version: "0.0.0", repository: "" };
  }
}

function listFilesByExt(dirPath, ext) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const result = [];
  for (const name of fs.readdirSync(dirPath).sort()) {
    if (name.endsWith(ext)) {
      result.push(name);
    }
  }
  return result;
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

/* ========================= 模型列表同步 ========================= */

function classifyModelGroup(modelId, label) {
  const idLower = String(modelId || "").toLowerCase();
  const labelLower = String(label || "").toLowerCase();

  if (idLower.includes("orchestrator") || labelLower.startsWith("orchestrator")) {
    return "Orchestrator（规划 + 执行组合）";
  }
  if (idLower.includes("helium") || labelLower.startsWith("gemini helium")) {
    return "Gemini Helium（快且省额度，推荐整理）";
  }
  if (idLower.includes("hydrogen") || labelLower.startsWith("gemini hydrogen")) {
    return "Gemini Hydrogen（轻量快速）";
  }
  if (idLower.includes("carbon") || labelLower.startsWith("gemini carbon")) {
    return "Gemini Carbon（均衡推理）";
  }
  if (idLower.includes("neon") || labelLower.startsWith("gemini neon")) {
    return "Gemini Neon（旗舰深度推理）";
  }
  if (idLower.startsWith("claude") || labelLower.startsWith("claude")) {
    return "Claude";
  }
  if (idLower.startsWith("gemini") || labelLower.startsWith("gemini")) {
    return "Gemini 其他";
  }
  return "其他可用模型";
}

function getEffortSortRank(modelId, label) {
  const text = `${modelId} ${label}`.toLowerCase();
  if (/(^|[-(\s])low($|[)\s])/.test(text)) {
    return 1;
  }
  if (/(^|[-(\s])medium($|[)\s])/.test(text)) {
    return 2;
  }
  if (/(^|[-(\s])high($|[)\s])/.test(text)) {
    return 3;
  }
  if (/(^|[-(\s])(xhigh|extra)($|[)\s])/.test(text)) {
    return 4;
  }
  return 5;
}

function organizeModelItems(rawItems) {
  const seen = new Set();
  const normalized = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    const id = String((item && item.id) || "").trim();
    if (!id || seen.has(id) || !/^[A-Za-z0-9._\-:]+$/.test(id)) {
      continue;
    }
    seen.add(id);
    const label = String((item && item.label) || id).trim() || id;
    normalized.push({
      id,
      label,
      group: classifyModelGroup(id, label),
      originalIndex: i,
    });
  }

  normalized.sort((a, b) => {
    const groupA = MODEL_GROUP_ORDER.indexOf(a.group);
    const groupB = MODEL_GROUP_ORDER.indexOf(b.group);
    const rankA = groupA === -1 ? MODEL_GROUP_ORDER.length : groupA;
    const rankB = groupB === -1 ? MODEL_GROUP_ORDER.length : groupB;
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    const baseA = a.label.replace(/\s*\([^)]*\)\s*$/, "");
    const baseB = b.label.replace(/\s*\([^)]*\)\s*$/, "");
    if (baseA !== baseB) {
      return a.originalIndex - b.originalIndex;
    }
    const effortA = getEffortSortRank(a.id, a.label);
    const effortB = getEffortSortRank(b.id, b.label);
    if (effortA !== effortB) {
      return effortA - effortB;
    }
    return a.originalIndex - b.originalIndex;
  });

  return normalized.map(({ id, label, group }) => ({ id, label, group }));
}

function parseAgyModelsOutput(stdoutText) {
  const items = [];
  for (const rawLine of String(stdoutText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const tabIndex = line.indexOf("\t");
    let id = "";
    let label = "";
    if (tabIndex !== -1) {
      id = line.slice(0, tabIndex).trim();
      label = line.slice(tabIndex + 1).trim();
    } else {
      const parts = line.split(/\s{2,}/);
      if (parts.length < 2) {
        continue;
      }
      id = parts[0].trim();
      label = parts.slice(1).join(" ").trim();
    }
    if (!id || !/^[A-Za-z0-9._\-:]+$/.test(id)) {
      continue;
    }
    items.push({ id, label: label || id });
  }
  return organizeModelItems(items);
}

function findAgyExecutable() {
  const override = (process.env.MEMORY_ANCHOR_AGY_BIN || "").trim();
  if (override) {
    return override;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const localAppData =
      (process.env.LOCALAPPDATA || "").trim() || path.join(os.homedir(), "AppData", "Local");
    candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
    candidates.push(path.join(os.homedir(), ".local", "bin", "agy.exe"));
  } else {
    candidates.push(path.join(os.homedir(), ".local", "bin", "agy"));
    candidates.push(path.join(os.homedir(), ".agy", "bin", "agy"));
    candidates.push("/opt/homebrew/bin/agy");
    candidates.push("/usr/local/bin/agy");
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "agy";
}

function runAgyModelsAsync(agyBin) {
  return new Promise((resolve, reject) => {
    execFile(
      agyBin,
      ["models"],
      {
        env: process.env,
        timeout: 12000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout || ""));
      }
    );
  });
}

async function fetchAvailableModels(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && modelsCache && now < modelsCache.expiresAt) {
    return {
      ...modelsCache.payload,
      cached: true,
    };
  }

  if (inflightModelsPromise) {
    return inflightModelsPromise;
  }

  inflightModelsPromise = (async () => {
    const agyBin = findAgyExecutable();
    try {
      const stdout = await runAgyModelsAsync(agyBin);
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        const payload = {
          ok: true,
          source: "live",
          cached: false,
          tiers: AUTO_TIER_MODELS,
          models: parsed,
          note: `已实时同步当前账号 ${parsed.length} 个可用模型`,
        };
        modelsCache = {
          payload,
          expiresAt: Date.now() + LIVE_MODELS_CACHE_TTL_MS,
        };
        return payload;
      }
    } catch {
      // 未安装 agy CLI 或离线时回退到内置常用模型清单
    }

    const fallbackModels = organizeModelItems(FALLBACK_ACCOUNT_MODELS);
    const payload = {
      ok: true,
      source: "fallback",
      cached: false,
      tiers: AUTO_TIER_MODELS,
      models: fallbackModels,
      note: "未检测到 agy CLI 或暂无法拉取实时列表，已展示常用模型预设（账号不支持时会自动回退到 flash 档）",
    };
    modelsCache = {
      payload,
      expiresAt: Date.now() + FALLBACK_MODELS_CACHE_TTL_MS,
    };
    return payload;
  })();

  try {
    return await inflightModelsPromise;
  } finally {
    inflightModelsPromise = null;
  }
}

/* ========================= 定时整理状态与日志 ========================= */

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

function postLsJson(rpcPath, payloadObj, timeoutMs = 2500) {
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
        path: rpcPath,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          "x-codeium-csrf-token": csrf,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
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

function fetchFirstSidecarLogFrame(sidecarId, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const addr = parseLsAddress();
    if (!addr) {
      reject(new Error("ANTIGRAVITY_LS_ADDRESS unavailable"));
      return;
    }

    const jsonBytes = Buffer.from(JSON.stringify({ sidecarId, tailLines: 60 }), "utf8");
    const frame = Buffer.alloc(5 + jsonBytes.length);
    frame.writeUInt8(0, 0);
    frame.writeUInt32BE(jsonBytes.length, 1);
    jsonBytes.copy(frame, 5);

    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    let settled = false;

    const req = http.request(
      {
        host: addr.host,
        port: addr.port,
        path: "/exa.language_server_pb.LanguageServerService/GetSidecarLogs",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/connect+json",
          "Content-Length": frame.length,
          "x-codeium-csrf-token": csrf,
        },
      },
      (res) => {
        let buf = Buffer.alloc(0);
        res.on("data", (chunk) => {
          if (settled) {
            return;
          }
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 5) {
            return;
          }
          const flags = buf.readUInt8(0);
          const length = buf.readUInt32BE(1);
          if (buf.length < 5 + length) {
            return;
          }

          settled = true;
          const payloadBuf = buf.subarray(5, 5 + length);
          req.destroy();
          if (flags & 0x02) {
            reject(new Error(payloadBuf.toString("utf8")));
            return;
          }
          try {
            const parsed = JSON.parse(payloadBuf.toString("utf8"));
            resolve(String(parsed.logs || ""));
          } catch (err) {
            reject(err);
          }
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolve("");
          }
        });
      }
    );

    req.on("timeout", () => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error("timeout"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.write(frame);
    req.end();
  });
}

function parseSchedulerLogs(logsText, sidecarId) {
  const marker = `=== sidecar "${sidecarId}" started at `;
  const idx = logsText.lastIndexOf(marker);
  const tail = idx !== -1 ? logsText.slice(idx) : logsText;

  let lastStartedAt = "";
  let activeSchedule = "";
  let nextRunUtc = "";
  let willRunByUtc = "";
  let shutDownCleanly = false;
  const recentLogs = [];

  for (const line of tail.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    recentLogs.push(trimmed);
    const startMatch = trimmed.match(/=== sidecar "[^"]+" started at ([^\s=]+) ===/);
    if (startMatch) {
      lastStartedAt = startMatch[1];
      shutDownCleanly = false;
    }
    const schedMatch = trimmed.match(/Scheduler started for schedule:\s*"([^"]+)"/);
    if (schedMatch) {
      activeSchedule = schedMatch[1];
    }
    const nextMatch = trimmed.match(/\(at ([0-9-]+\s+[0-9:]+\s+UTC)\)/);
    if (nextMatch) {
      nextRunUtc = nextMatch[1];
    }
    const byMatch = trimmed.match(/will run by ([0-9-]+\s+[0-9:]+\s+UTC)/);
    if (byMatch) {
      willRunByUtc = byMatch[1];
    }
    if (trimmed.includes("Shutting down cleanly")) {
      shutDownCleanly = true;
    }
  }

  return {
    lastStartedAt,
    activeSchedule,
    nextRunUtc,
    willRunByUtc,
    shutDownCleanly,
    recentLogs: recentLogs.slice(-14),
  };
}

/**
 * 读取对话后自动整理常驻守护写出的实时运行快照（.daemon_status.json）。
 */
function readDaemonStatusSnapshot(memoryRoot) {
  const filePath = path.join(memoryRoot, ".daemon_status.json");
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 读取 Antigravity 官方文档定义的本地 sidecar 日志尾部（~/.gemini/antigravity/sidecar_data/.../logs/sidecar.log），
 * 当 stdio MCP 进程未注入 LS RPC 环境变量时，仍能准确展示后台整理器的状态、下次巡检时间与最近日志。
 */
function readLocalSidecarLogStatus(configDir, currentSchedule, daemonStatus) {
  const sidecarJsonPath = getConsolidatorSidecarPath(configDir, PLUGIN_ROOT);
  const discovered = fs.existsSync(sidecarJsonPath);
  const triggerMode = (currentSchedule && currentSchedule.triggerMode) || "scheduled";

  if (!discovered) {
    return {
      available: true,
      source: "log_file",
      discovered: false,
      triggerMode,
      enabled: false,
      status: "",
      lastError: "",
      daemonStatus: triggerMode === "after_chat" ? daemonStatus : null,
      recentLogs: [],
    };
  }

  const logPath = path.join(
    getAppDataDir(),
    "sidecar_data",
    "memory-anchor",
    "consolidator",
    "logs",
    "sidecar.log"
  );
  if (!fs.existsSync(logPath)) {
    const daemonAlive =
      triggerMode === "after_chat" && Boolean(daemonStatus && daemonStatus.running);
    return {
      available: true,
      source: "log_file",
      discovered: true,
      triggerMode,
      enabled: daemonAlive,
      status: daemonAlive ? "SIDECAR_STATUS_RUNNING" : "",
      lastError: "",
      daemonStatus: triggerMode === "after_chat" ? daemonStatus : null,
      recentLogs: [],
    };
  }

  try {
    const stat = fs.statSync(logPath);
    const readSize = Math.min(stat.size, 32 * 1024);
    const fd = fs.openSync(logPath, "r");
    const buf = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
    } finally {
      fs.closeSync(fd);
    }
    const parsed = parseSchedulerLogs(buf.toString("utf8"), CONSOLIDATOR_SIDECAR_ID);
    const running = Boolean(parsed.lastStartedAt && !parsed.shutDownCleanly);
    return {
      available: true,
      source: "log_file",
      discovered: true,
      triggerMode,
      enabled: running,
      status: running ? "SIDECAR_STATUS_RUNNING" : "SIDECAR_STATUS_STOPPED",
      lastError: "",
      lastStartedAt: parsed.lastStartedAt,
      activeSchedule: parsed.activeSchedule,
      nextRunUtc: parsed.nextRunUtc,
      willRunByUtc: parsed.willRunByUtc,
      daemonStatus: triggerMode === "after_chat" ? daemonStatus : null,
      recentLogs: parsed.recentLogs,
    };
  } catch {
    return {
      available: false,
      source: "log_file",
      discovered: true,
      triggerMode,
      enabled: false,
      status: "",
      lastError: "",
      daemonStatus: triggerMode === "after_chat" ? daemonStatus : null,
      recentLogs: [],
    };
  }
}

async function fetchLiveAutomationStatus() {
  const configDir = getConfigDir();
  const memoryRoot = getMemoryRoot();
  const currentSchedule = parseCurrentSchedule(configDir, memoryRoot, PLUGIN_ROOT);
  const triggerMode = currentSchedule.triggerMode || "scheduled";
  const daemonStatus = triggerMode === "after_chat" ? readDaemonStatusSnapshot(memoryRoot) : null;

  if (parseLsAddress()) {
    try {
      const resp = await postLsJson("/exa.language_server_pb.LanguageServerService/GetSidecars", {});
      const list = Array.isArray(resp.sidecars) ? resp.sidecars : [];
      const entry = list.find((item) => item && item.sidecarId === CONSOLIDATOR_SIDECAR_ID);

      if (!entry) {
        return {
          available: true,
          source: "ls_rpc",
          discovered: false,
          triggerMode,
          enabled: false,
          status: "",
          lastError: "",
          daemonStatus,
          recentLogs: [],
        };
      }

      const enabled = Boolean(entry.userConfig && entry.userConfig.enabled);
      const status = String(entry.status || "");
      const lastError = String(entry.lastError || "");
      const result = {
        available: true,
        source: "ls_rpc",
        discovered: true,
        triggerMode,
        enabled,
        status,
        lastError,
        lastStartedAt: "",
        activeSchedule: "",
        nextRunUtc: "",
        willRunByUtc: "",
        daemonStatus,
        recentLogs: [],
      };

      if (enabled && status === "SIDECAR_STATUS_RUNNING") {
        try {
          const logs = await fetchFirstSidecarLogFrame(CONSOLIDATOR_SIDECAR_ID);
          const parsed = parseSchedulerLogs(logs, CONSOLIDATOR_SIDECAR_ID);
          result.lastStartedAt = parsed.lastStartedAt;
          result.activeSchedule = parsed.activeSchedule;
          result.nextRunUtc = parsed.nextRunUtc;
          result.willRunByUtc = parsed.willRunByUtc;
          result.recentLogs = parsed.recentLogs;
        } catch {
          // 保留 GetSidecars 状态
        }
      }
      return result;
    } catch {
      // LS RPC 不可达时平滑回退到 sidecar.log
    }
  }

  return readLocalSidecarLogStatus(configDir, currentSchedule, daemonStatus);
}

/* ========================= 检查与无损更新 ========================= */

function parseGithubOwnerRepo(repoUrl) {
  const match = String(repoUrl || "").match(
    /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
  );
  if (!match) {
    return null;
  }
  return { owner: match[1], repo: match[2] };
}

function compareSemver(verA, verB) {
  const aParts = String(verA || "0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const bParts = String(verB || "0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i += 1) {
    const a = aParts[i] || 0;
    const b = bParts[i] || 0;
    if (a < b) {
      return -1;
    }
    if (a > b) {
      return 1;
    }
  }
  return 0;
}

async function checkForUpdate() {
  const local = readLocalPluginManifest();
  const customManifestUrl = (process.env.MEMORY_ANCHOR_UPDATE_MANIFEST_URL || "").trim();

  let manifestUrl = customManifestUrl;
  let commitApiUrl = "";
  if (!manifestUrl) {
    const gh = parseGithubOwnerRepo(local.repository);
    if (!gh) {
      return {
        ok: false,
        currentVersion: local.version,
        repository: local.repository,
        error: "plugin.json 中未配置有效的 GitHub 仓库地址",
      };
    }
    manifestUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/main/plugin.json?t=${Date.now()}`;
    commitApiUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/main`;
  }

  let remoteManifest;
  try {
    const resp = await fetch(manifestUrl, {
      headers: { "User-Agent": "memory-anchor-updater", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    remoteManifest = await resp.json();
  } catch (error) {
    return {
      ok: false,
      currentVersion: local.version,
      repository: local.repository,
      error: `无法连接 GitHub 获取最新版本（${error.message}），请检查网络或代理设置`,
    };
  }

  const latestVersion = String(remoteManifest.version || "0.0.0");
  const hasUpdate = compareSemver(local.version, latestVersion) < 0;

  let latestCommitSha = "";
  let latestCommitMessage = "";
  if (commitApiUrl) {
    try {
      const cResp = await fetch(commitApiUrl, {
        headers: {
          "User-Agent": "memory-anchor-updater",
          Accept: "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(4000),
      });
      if (cResp.ok) {
        const commitData = await cResp.json();
        latestCommitSha = String(commitData.sha || "").slice(0, 7);
        const fullMsg = String((commitData.commit && commitData.commit.message) || "");
        latestCommitMessage = fullMsg.split(/\r?\n/)[0].trim();
      }
    } catch {
      // 忽略提交摘要查询失败
    }
  }

  return {
    ok: true,
    currentVersion: local.version,
    latestVersion,
    hasUpdate,
    repository: local.repository,
    latestCommitSha,
    latestCommitMessage,
  };
}

function applyLosslessUpdate() {
  const local = readLocalPluginManifest();
  const customCloneSource = (process.env.MEMORY_ANCHOR_UPDATE_CLONE_URL || "").trim();
  let cloneUrl = customCloneSource;

  if (!cloneUrl) {
    const gh = parseGithubOwnerRepo(local.repository);
    if (!gh) {
      throw new Error("plugin.json 中缺少受信任的 GitHub 仓库地址");
    }
    cloneUrl = `https://github.com/${gh.owner}/${gh.repo}.git`;
  }

  const gitCheck = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  if (gitCheck.status !== 0) {
    throw new Error("本机未检测到 git 命令，请先安装 Git 或在 Antigravity 对话里手动更新");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-anchor-update-"));
  try {
    const cloneRes = spawnSync(
      "git",
      ["clone", "--depth", "1", "--branch", "main", cloneUrl, tempDir],
      { encoding: "utf8", timeout: 45000, windowsHide: true }
    );
    if (cloneRes.status !== 0) {
      throw new Error(`拉取远程仓库失败: ${(cloneRes.stderr || cloneRes.stdout || "").trim()}`);
    }

    const fetchedManifestPath = path.join(tempDir, "plugin.json");
    if (!fs.existsSync(fetchedManifestPath)) {
      throw new Error("远程仓库中缺少 plugin.json，已取消更新");
    }
    const fetchedManifest = JSON.parse(fs.readFileSync(fetchedManifestPath, "utf8"));
    if (fetchedManifest.name !== local.name) {
      throw new Error(
        `插件名称不匹配（期望 ${local.name}，实际 ${fetchedManifest.name}），已取消更新`
      );
    }

    const deployScript = path.join(tempDir, "scripts", "deploy.mjs");
    if (!fs.existsSync(deployScript)) {
      throw new Error("远程仓库中缺少 scripts/deploy.mjs，已取消更新");
    }

    const deployRes = spawnSync(process.execPath, [deployScript], {
      cwd: tempDir,
      env: process.env,
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    });
    if (deployRes.status !== 0) {
      throw new Error(
        `执行无损更新脚本失败: ${(deployRes.stderr || deployRes.stdout || "").trim()}`
      );
    }

    let deployResult = {};
    try {
      deployResult = JSON.parse(deployRes.stdout);
    } catch {
      deployResult = {};
    }

    return {
      ok: true,
      previousVersion: local.version,
      newVersion: String(fetchedManifest.version || local.version),
      preservedExistingConfig: Boolean(deployResult.preservedExistingConfig),
      selfTestPassed: Boolean(deployResult.selfTest && deployResult.selfTest.passed),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/* ========================= 记忆文件与历次整理记录 ========================= */

function resolveEditableMemoryPath(memoryRoot, rawKey) {
  const key = String(rawKey || "").trim();
  if (!key || key.includes("\\") || key.includes("..") || hasIgnoredPathSegment(key)) {
    throw new Error("非法的记忆文件标识");
  }

  let targetPath = "";
  if (key === "memory_summary.md" || key === "MEMORY.md") {
    targetPath = path.join(memoryRoot, key);
  } else if (key.startsWith("projects/")) {
    const fileName = key.slice("projects/".length);
    if (!fileName || fileName.includes("/") || !fileName.endsWith(".md")) {
      throw new Error("仅允许读写 projects/ 目录下的 .md 文件");
    }
    targetPath = path.join(memoryRoot, "projects", fileName);
  } else {
    throw new Error("只允许查看和编辑 memory_summary.md、MEMORY.md 或 projects/*.md");
  }

  const normalizedRoot = path.resolve(memoryRoot) + path.sep;
  const normalizedTarget = path.resolve(targetPath);
  if (!normalizedTarget.startsWith(normalizedRoot)) {
    throw new Error("目标路径越界，已拒绝访问");
  }
  return { key, filePath: normalizedTarget };
}

function resolveRawMemoryPath(memoryRoot, rawFileName) {
  const name = String(rawFileName || "").trim();
  if (
    !name ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    !name.endsWith(".md") ||
    hasIgnoredPathSegment(name)
  ) {
    throw new Error("非法的原始提炼笔记文件名");
  }

  const rawRoot = path.resolve(memoryRoot, "raw_memories");
  const targetPath = path.resolve(rawRoot, name);
  if (!targetPath.startsWith(rawRoot + path.sep)) {
    throw new Error("目标路径越界，已拒绝访问");
  }
  return { file: name, filePath: targetPath };
}

function memoryFileKeyExists(memoryRoot, key) {
  try {
    const resolved = resolveEditableMemoryPath(memoryRoot, key);
    return fs.existsSync(resolved.filePath);
  } catch {
    return false;
  }
}

/**
 * 判断某份单场原始提炼笔记是否可查阅（单文件仍存在，或已被按月装订进 archive-YYYY-MM.md）。
 */
function rawMemoryEntryExists(rawFileSet, rawFileName) {
  const name = String(rawFileName || "").trim();
  if (!name) {
    return false;
  }
  if (rawFileSet.has(name)) {
    return true;
  }
  const monthMatch = name.match(/^(\d{4}-\d{2})-\d{2}_.+\.md$/i);
  if (monthMatch) {
    return rawFileSet.has(`archive-${monthMatch[1]}.md`);
  }
  return false;
}

/**
 * 从月度合订本 archive-YYYY-MM.md 中按原单文件名提取对应归档小节。
 */
function extractArchivedRawSection(archiveText, originalFileName) {
  const lines = String(archiveText || "").split(/\r?\n/);
  const targetHeading = `## 归档条目：${originalFileName}`;
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (startIdx === -1) {
      if (trimmed === targetHeading) {
        startIdx = i + 1;
      }
    } else if (trimmed.startsWith("## 归档条目：")) {
      endIdx = i;
      while (endIdx > startIdx && (!lines[endIdx - 1].trim() || lines[endIdx - 1].trim() === "---")) {
        endIdx -= 1;
      }
      break;
    }
  }

  if (startIdx === -1) {
    return "";
  }
  return lines.slice(startIdx, endIdx).join("\n").trim();
}

function buildConsolidationHistory(memoryRoot) {
  ensureMemoryVaultInitialized(memoryRoot);

  const historyPath = path.join(memoryRoot, "history.jsonl");
  const rawDir = path.join(memoryRoot, "raw_memories");
  const rawFiles = listFilesByExt(rawDir, ".md");
  const rawFileSet = new Set(rawFiles);

  const batches = [];
  const recordedKeys = new Set();

  if (fs.existsSync(historyPath)) {
    try {
      const content = fs.readFileSync(historyPath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const item = JSON.parse(trimmed);
          if (!item || typeof item !== "object" || !item.completedAt) {
            continue;
          }
          const sessions = Array.isArray(item.sessions) ? item.sessions : [];
          for (const s of sessions) {
            if (s && s.conversationId) {
              recordedKeys.add(`${s.conversationId}|${item.completedAt}`);
              recordedKeys.add(String(s.conversationId));
            }
          }
          const updatedFiles = Array.isArray(item.updatedFiles) ? item.updatedFiles : [];
          batches.push({
            batchId: String(item.batchId || item.completedAt),
            completedAt: String(item.completedAt),
            trigger: String(item.trigger || "scheduled"),
            sessionCount: Number(item.sessionCount || sessions.length),
            extractedCount: Number(
              item.extractedCount !== undefined
                ? item.extractedCount
                : sessions.filter((s) => s && s.rawMemoryFile).length
            ),
            updatedFiles: updatedFiles.map((key) => ({
              key: String(key),
              exists: memoryFileKeyExists(memoryRoot, key),
            })),
            sessions: sessions.map((s) => {
              const rawName = String(s.rawMemoryFile || "");
              return {
                conversationId: String(s.conversationId || ""),
                projectSlug: String(s.projectSlug || ""),
                workspacePath: String(s.workspacePath || ""),
                rawMemoryFile: rawName,
                rawExists: rawMemoryEntryExists(rawFileSet, rawName),
                extracted: Boolean(s.extracted || rawName),
              };
            }),
          });
        } catch {
          // 跳过格式损坏的单行
        }
      }
    } catch {
      // 忽略读取异常
    }
  }

  // 从 state.json 回填旧版已处理会话（按 3 分钟时间窗聚类）
  const statePath = path.join(memoryRoot, "state.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const processed = state && typeof state.processed === "object" ? state.processed : {};
      const legacySessions = [];

      for (const [convId, meta] of Object.entries(processed)) {
        if (!meta || typeof meta !== "object" || !meta.processedAt) {
          continue;
        }
        const processedAt = String(meta.processedAt);
        if (recordedKeys.has(`${convId}|${processedAt}`) || recordedKeys.has(convId)) {
          continue;
        }
        const shortId = convId.slice(0, 8).toLowerCase();
        const recordedRaw = meta.rawMemoryFile ? String(meta.rawMemoryFile) : "";
        const matchedRaw =
          (recordedRaw && rawMemoryEntryExists(rawFileSet, recordedRaw) ? recordedRaw : "") ||
          rawFiles.find((name) => !name.startsWith("archive-") && name.toLowerCase().includes(shortId)) ||
          "";

        legacySessions.push({
          conversationId: convId,
          processedAt,
          processedMs: Date.parse(processedAt) || 0,
          projectSlug: String(meta.projectSlug || ""),
          workspacePath: String(meta.workspacePath || ""),
          rawMemoryFile: matchedRaw,
          rawExists: Boolean(matchedRaw),
          extracted: Boolean(matchedRaw),
        });
      }

      legacySessions.sort((a, b) => a.processedMs - b.processedMs);

      const CLUSTER_WINDOW_MS = 3 * 60 * 1000;
      const groups = [];
      for (const session of legacySessions) {
        const lastGroup = groups[groups.length - 1];
        if (!lastGroup || Math.abs(session.processedMs - lastGroup.endMs) > CLUSTER_WINDOW_MS) {
          groups.push({
            endMs: session.processedMs,
            completedAt: session.processedAt,
            sessions: [session],
          });
        } else {
          lastGroup.sessions.push(session);
          if (session.processedMs >= lastGroup.endMs) {
            lastGroup.endMs = session.processedMs;
            lastGroup.completedAt = session.processedAt;
          }
        }
      }

      for (const group of groups) {
        const extractedCount = group.sessions.filter((s) => s.extracted).length;
        const inferredFiles = [];
        if (extractedCount > 0) {
          if (memoryFileKeyExists(memoryRoot, "memory_summary.md")) {
            inferredFiles.push({ key: "memory_summary.md", exists: true });
          }
          if (memoryFileKeyExists(memoryRoot, "MEMORY.md")) {
            inferredFiles.push({ key: "MEMORY.md", exists: true });
          }
          const seenSlugs = new Set();
          for (const s of group.sessions) {
            if (s.extracted && s.projectSlug && !seenSlugs.has(s.projectSlug)) {
              seenSlugs.add(s.projectSlug);
              const pKey = `projects/${s.projectSlug}.md`;
              if (memoryFileKeyExists(memoryRoot, pKey)) {
                inferredFiles.push({ key: pKey, exists: true });
              }
            }
          }
        }

        batches.push({
          batchId: `legacy-${group.completedAt.replace(/[-:.TZ+]/g, "").slice(0, 14)}`,
          completedAt: group.completedAt,
          trigger: "legacy",
          sessionCount: group.sessions.length,
          extractedCount,
          updatedFiles: inferredFiles,
          sessions: group.sessions.map((s) => ({
            conversationId: s.conversationId,
            projectSlug: s.projectSlug,
            workspacePath: s.workspacePath,
            rawMemoryFile: s.rawMemoryFile,
            rawExists: s.rawExists,
            extracted: s.extracted,
          })),
        });
      }
    } catch {
      // 忽略 state.json 解析异常
    }
  }

  batches.sort((a, b) => (Date.parse(b.completedAt) || 0) - (Date.parse(a.completedAt) || 0));
  return {
    ok: true,
    totalBatches: batches.length,
    batches: batches.slice(0, 100),
  };
}

function buildFileMeta(memoryRoot, key, label, kind) {
  const fullPath = key.startsWith("projects/")
    ? path.join(memoryRoot, "projects", key.slice("projects/".length))
    : path.join(memoryRoot, key);

  const budgetChars =
    kind === "summary"
      ? GLOBAL_SUMMARY_BUDGET_CHARS
      : kind === "global"
        ? GLOBAL_MEMORY_BUDGET_CHARS
        : PROJECT_MEMORY_BUDGET_CHARS;

  let size = 0;
  let charCount = 0;
  let updatedAt = "";
  if (fs.existsSync(fullPath)) {
    const stat = fs.statSync(fullPath);
    size = stat.size;
    updatedAt = stat.mtime.toISOString();
    try {
      charCount = fs.readFileSync(fullPath, "utf8").trim().length;
    } catch {
      charCount = 0;
    }
  }
  return { key, label, kind, size, charCount, budgetChars, updatedAt };
}

async function buildOverviewPayload() {
  const memoryRoot = getMemoryRoot();
  const configDir = getConfigDir();
  ensureMemoryVaultInitialized(memoryRoot);

  let state = { lastConsolidatedAt: "", processed: {} };
  const statePath = path.join(memoryRoot, "state.json");
  if (fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        state = parsed;
      }
    } catch {
      // 状态文件损坏时不影响界面打开
    }
  }

  const pendingFiles = listFilesByExt(path.join(memoryRoot, "pending"), ".json");
  const projectFileNames = listFilesByExt(path.join(memoryRoot, "projects"), ".md");
  const allRawFiles = listFilesByExt(path.join(memoryRoot, "raw_memories"), ".md");
  const rawArchiveCount = allRawFiles.filter((name) => name.startsWith("archive-")).length;

  const files = [
    buildFileMeta(memoryRoot, "memory_summary.md", "全局精简摘要（memory_summary.md）", "summary"),
    buildFileMeta(memoryRoot, "MEMORY.md", "全局长期记忆（MEMORY.md）", "global"),
  ];
  for (const name of projectFileNames) {
    files.push(buildFileMeta(memoryRoot, `projects/${name}`, `项目记忆：${name}`, "project"));
  }

  const localManifest = readLocalPluginManifest();
  const liveStatus = await fetchLiveAutomationStatus();

  return {
    ok: true,
    plugin: {
      name: localManifest.name,
      version: localManifest.version,
      repository: localManifest.repository,
    },
    status: {
      memoryRoot,
      pendingCount: pendingFiles.length,
      processedCount: Object.keys(state.processed || {}).length,
      projectMemoryCount: projectFileNames.length,
      rawMemoryCount: allRawFiles.length - rawArchiveCount,
      rawArchiveCount,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
      locked: fs.existsSync(path.join(memoryRoot, ".consolidate.lock")),
    },
    schedule: parseCurrentSchedule(configDir, memoryRoot, PLUGIN_ROOT),
    liveStatus,
    files,
  };
}

function handleSaveSchedule(data) {
  const memoryRoot = getMemoryRoot();
  const configDir = getConfigDir();
  ensureMemoryVaultInitialized(memoryRoot);

  const timeZone = String(data.timeZone || "").trim() || detectLocalTimezone();
  if (!/^[A-Za-z0-9_+\-/]+$/.test(timeZone)) {
    throw new Error("时区格式无效，示例：Asia/Shanghai 或 UTC");
  }

  const triggerMode = String(data.triggerMode || "scheduled").trim().toLowerCase();
  let cadence = String(data.cadence || "").trim().toLowerCase();
  if (!cadence) {
    cadence = String(data.mode || "quiet") === "custom" ? "custom" : "hourly";
  }

  const quietStart = Number(data.quietStart ?? 21);
  const quietEnd = Number(data.quietEnd ?? 8);
  const respectQuietHours = Boolean(data.respectQuietHours);

  let scheduleInfo;
  if (triggerMode === "after_chat") {
    // 对话后模式下校验可选夜间暂停时段，同时尽量保留用户的定时偏好
    if (respectQuietHours) {
      if (
        !Number.isInteger(quietStart) ||
        !Number.isInteger(quietEnd) ||
        quietStart < 0 ||
        quietStart > 23 ||
        quietEnd < 0 ||
        quietEnd > 23 ||
        quietStart === quietEnd
      ) {
        throw new Error("夜间暂停的起止小时必须是 0-23 且不能相同");
      }
    }
    try {
      if (cadence === "custom" && String(data.cronExpr || "").trim()) {
        scheduleInfo = resolveScheduleConfig({ cron: String(data.cronExpr || "").trim() });
      } else if (cadence === "daily") {
        scheduleInfo = resolveScheduleConfig({
          cadence: "daily",
          dailyHour: Number(data.dailyHour ?? 20),
          dailyMinute: Number(data.dailyMinute ?? 0),
        });
      } else if (!data.quietEnabled) {
        scheduleInfo = resolveScheduleConfig({ cadence, quietHours: "off" });
      } else {
        scheduleInfo = resolveScheduleConfig({ cadence, quietHours: `${quietStart}-${quietEnd}` });
      }
    } catch {
      scheduleInfo = resolveScheduleConfig({ cadence: "hourly", quietHours: "21-8" });
    }
    scheduleInfo.uiMeta = {
      ...(scheduleInfo.uiMeta || {}),
      quietStart: Number.isInteger(quietStart) ? quietStart : 21,
      quietEnd: Number.isInteger(quietEnd) ? quietEnd : 8,
    };
  } else if (cadence === "custom") {
    scheduleInfo = resolveScheduleConfig({ cron: String(data.cronExpr || "").trim() });
  } else if (cadence === "daily") {
    scheduleInfo = resolveScheduleConfig({
      cadence: "daily",
      dailyHour: Number(data.dailyHour),
      dailyMinute: Number(data.dailyMinute || 0),
    });
  } else if (!data.quietEnabled) {
    scheduleInfo = resolveScheduleConfig({ cadence, quietHours: "off" });
  } else {
    if (!Number.isInteger(quietStart) || !Number.isInteger(quietEnd)) {
      throw new Error("夜间免打扰起止小时必须是 0-23 的整数");
    }
    scheduleInfo = resolveScheduleConfig({ cadence, quietHours: `${quietStart}-${quietEnd}` });
  }

  const modelValue =
    data.model === undefined || data.model === null
      ? triggerMode === "after_chat"
        ? DEFAULT_AFTER_CHAT_MODEL
        : ""
      : String(data.model);

  const written = writeAutomationConfig(configDir, PLUGIN_ROOT, memoryRoot, scheduleInfo, timeZone, {
    triggerMode,
    model: modelValue,
    idleMinutes: data.idleMinutes,
    maxSessions: data.maxSessions,
    reuseConversation: data.reuseConversation,
    debounceSeconds: data.debounceSeconds,
    triggerOnIdle: data.triggerOnIdle,
    triggerOnSwitch: data.triggerOnSwitch,
    autoArchive: data.autoArchive,
    respectQuietHours,
  });

  return {
    ok: true,
    written,
    schedule: parseCurrentSchedule(configDir, memoryRoot, PLUGIN_ROOT),
  };
}

function handleGetMemoryFile(data) {
  const memoryRoot = getMemoryRoot();
  ensureMemoryVaultInitialized(memoryRoot);
  const resolved = resolveEditableMemoryPath(memoryRoot, data.key);
  if (!fs.existsSync(resolved.filePath)) {
    throw new Error("目标记忆文件不存在");
  }
  const content = fs.readFileSync(resolved.filePath, "utf8");
  const stat = fs.statSync(resolved.filePath);
  return {
    ok: true,
    key: resolved.key,
    path: resolved.filePath,
    content,
    charCount: content.length,
    updatedAt: stat.mtime.toISOString(),
  };
}

function handleSaveMemoryFile(data) {
  const memoryRoot = getMemoryRoot();
  ensureMemoryVaultInitialized(memoryRoot);
  const resolved = resolveEditableMemoryPath(memoryRoot, data.key);
  if (typeof data.content !== "string") {
    throw new Error("content 必须是字符串");
  }
  if (Buffer.byteLength(data.content, "utf8") > MAX_EDIT_BYTES) {
    throw new Error("文件内容超过 512 KB 上限");
  }
  writeTextAtomic(resolved.filePath, data.content);
  const stat = fs.statSync(resolved.filePath);
  return {
    ok: true,
    key: resolved.key,
    charCount: data.content.length,
    updatedAt: stat.mtime.toISOString(),
  };
}

function handleGetRawMemory(data) {
  const memoryRoot = getMemoryRoot();
  ensureMemoryVaultInitialized(memoryRoot);
  const resolved = resolveRawMemoryPath(memoryRoot, data.file);

  if (fs.existsSync(resolved.filePath)) {
    const content = fs.readFileSync(resolved.filePath, "utf8");
    const stat = fs.statSync(resolved.filePath);
    return {
      ok: true,
      file: resolved.file,
      archived: false,
      content,
      charCount: content.length,
      updatedAt: stat.mtime.toISOString(),
    };
  }

  // 若单文件已被按月装订归档，自动从 archive-YYYY-MM.md 中定位并截取该场会话的原始条目
  const monthMatch = resolved.file.match(/^(\d{4}-\d{2})-\d{2}_.+\.md$/i);
  if (monthMatch) {
    const archiveName = `archive-${monthMatch[1]}.md`;
    const archiveResolved = resolveRawMemoryPath(memoryRoot, archiveName);
    if (fs.existsSync(archiveResolved.filePath)) {
      const archiveText = fs.readFileSync(archiveResolved.filePath, "utf8");
      const stat = fs.statSync(archiveResolved.filePath);
      const sectionText = extractArchivedRawSection(archiveText, resolved.file);
      const body = sectionText || archiveText;
      return {
        ok: true,
        file: resolved.file,
        archived: true,
        archiveFile: archiveName,
        content: body,
        charCount: body.length,
        updatedAt: stat.mtime.toISOString(),
      };
    }
  }

  throw new Error("未找到对应的原始提炼笔记文件");
}

/* ========================= MCP 工具与资源声明 ========================= */

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const MCP_TOOLS = [
  {
    name: "open_memory_anchor",
    title: "Memory Anchor",
    description:
      "打开 Memory Anchor 长期记忆管理中心（查看统计、调整定时与夜间免打扰、选择整理模型、查阅历次整理记录与提炼笔记、编辑记忆文件及在线检查更新）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "Memory Anchor" },
          { type: "aux_pane", title: "Memory Anchor" },
        ],
      },
    },
  },
  {
    name: "get_overview",
    title: "读取记忆库总览",
    description: "返回 Memory Anchor 插件版本、队列统计、定时与策略配置、运行状态与可编辑文件列表。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "get_live_status",
    title: "读取内置定时整理实时状态",
    description: "读取插件内置定时整理器状态、下次巡检时间与最近调度日志。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "get_models",
    title: "读取当前账号可用模型列表",
    description: "调用 agy models 拉取当前账号真实可用的模型列表（带缓存与兜底）。",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "save_schedule",
    title: "保存定时与策略设置",
    description: "校验并保存定时频率、夜间免打扰、模型、闲置分钟数、单批上限与会话复用设置。",
    inputSchema: {
      type: "object",
      properties: {
        triggerMode: { type: "string" },
        debounceSeconds: { type: "number" },
        triggerOnIdle: { type: "boolean" },
        triggerOnSwitch: { type: "boolean" },
        autoArchive: { type: "boolean" },
        respectQuietHours: { type: "boolean" },
        cadence: { type: "string" },
        quietEnabled: { type: "boolean" },
        quietStart: { type: "number" },
        quietEnd: { type: "number" },
        dailyHour: { type: "number" },
        dailyMinute: { type: "number" },
        cronExpr: { type: "string" },
        timeZone: { type: "string" },
        model: { type: "string" },
        idleMinutes: { type: "number" },
        maxSessions: { type: "number" },
        reuseConversation: { type: "boolean" },
      },
      additionalProperties: true,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "get_history",
    title: "读取历次整理记录",
    description: "按批次倒序返回历次长期记忆整理记录。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "get_raw_memory",
    title: "读取单场原始提炼笔记",
    description: "按白名单读取 raw_memories/*.md 原文。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "get_memory_file",
    title: "读取记忆文件",
    description: "按白名单读取 memory_summary.md、MEMORY.md 或 projects/*.md。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
      },
      required: ["key"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "save_memory_file",
    title: "保存记忆文件",
    description: "按白名单原子保存记忆文件内容。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        content: { type: "string" },
      },
      required: ["key", "content"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "check_update",
    title: "检查插件更新",
    description: "对比本地 plugin.json 与 GitHub 仓库最新版本号。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "apply_update",
    title: "执行一键无损更新",
    description: "从受信任的 GitHub 仓库拉取最新版并运行无损升级脚本。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
];

async function executeTool(name, args) {
  const input = args && typeof args === "object" ? args : {};

  if (name === "open_memory_anchor") {
    const overview = await buildOverviewPayload();
    const st = overview.status;
    const sc = overview.schedule || {};
    const afterChatTriggerSummary =
      sc.triggerOnIdle === false
        ? "切换对话时触发"
        : sc.triggerOnSwitch === false
          ? `停手 ${sc.debounceSeconds} 秒`
          : `停手 ${sc.debounceSeconds} 秒或切对话`;
    const modeSummary =
      sc.triggerMode === "after_chat"
        ? `每次对话后自动整理（${afterChatTriggerSummary}，模型 ${sc.model || "flash_lite"}）`
        : `定时批量（${sc.timeZone} ${sc.cronExpr}）`;
    const summaryText =
      `Memory Anchor v${overview.plugin.version}｜待整理会话：${st.pendingCount}｜` +
      `已整理会话：${st.processedCount}｜项目记忆：${st.projectMemoryCount}｜` +
      `当前模式：${modeSummary}`;
    return {
      content: [{ type: "text", text: summaryText }],
      structuredContent: overview,
    };
  }

  if (name === "get_overview") {
    const result = await buildOverviewPayload();
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }

  if (name === "get_live_status") {
    const result = await fetchLiveAutomationStatus();
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }

  if (name === "get_models") {
    const result = await fetchAvailableModels(Boolean(input.refresh));
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }

  if (name === "save_schedule") {
    const result = handleSaveSchedule(input);
    return {
      content: [{ type: "text", text: "定时与策略设置已保存" }],
      structuredContent: result,
    };
  }

  if (name === "get_history") {
    const result = buildConsolidationHistory(getMemoryRoot());
    return {
      content: [{ type: "text", text: `共 ${result.totalBatches} 批整理记录` }],
      structuredContent: result,
    };
  }

  if (name === "get_raw_memory") {
    const result = handleGetRawMemory(input);
    return {
      content: [{ type: "text", text: result.content }],
      structuredContent: result,
    };
  }

  if (name === "get_memory_file") {
    const result = handleGetMemoryFile(input);
    return {
      content: [{ type: "text", text: result.content }],
      structuredContent: result,
    };
  }

  if (name === "save_memory_file") {
    const result = handleSaveMemoryFile(input);
    return {
      content: [{ type: "text", text: `已保存 ${result.key}（${result.charCount} 字）` }],
      structuredContent: result,
    };
  }

  if (name === "check_update") {
    const result = await checkForUpdate();
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }

  if (name === "apply_update") {
    const result = applyLosslessUpdate();
    return {
      content: [{ type: "text", text: `已无损更新至 v${result.newVersion}` }],
      structuredContent: result,
    };
  }

  throw new Error(`未知工具: ${name}`);
}

function readBundledAppHtml() {
  const htmlPath = path.join(PLUGIN_ROOT, "mcp_app", "app.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`未找到 MCP App 页面文件: ${htmlPath}`);
  }
  return fs.readFileSync(htmlPath, "utf8");
}

/* ========================= stdio JSON-RPC 2.0 传输层 ========================= */

function sendJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJsonRpc({
    jsonrpc: "2.0",
    id,
    error: { code, message: String(message || "Internal error") },
  });
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const method = String(msg.method || "");
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};

  // 通知类消息无需响应
  if (!hasId) {
    return;
  }

  try {
    if (method === "initialize") {
      const local = readLocalPluginManifest();
      const negotiated =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(msg.id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "memory-anchor",
          version: local.version,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResult(msg.id, {});
      return;
    }

    if (method === "resources/list") {
      sendResult(msg.id, {
        resources: [
          {
            uri: APP_RESOURCE_URI,
            name: "Memory Anchor",
            description: "Memory Anchor 长期记忆与内置定时整理管理界面",
            mimeType: APP_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    if (method === "resources/templates/list") {
      sendResult(msg.id, { resourceTemplates: [] });
      return;
    }

    if (method === "resources/read") {
      const uri = String(params.uri || "").trim();
      if (uri !== APP_RESOURCE_URI) {
        sendError(msg.id, -32602, `未找到资源: ${uri}`);
        return;
      }
      const html = readBundledAppHtml();
      sendResult(msg.id, {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    if (method === "tools/list") {
      sendResult(msg.id, { tools: MCP_TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = String(params.name || "").trim();
      try {
        const result = await executeTool(toolName, params.arguments);
        sendResult(msg.id, result);
      } catch (toolError) {
        const errMsg = toolError instanceof Error ? toolError.message : String(toolError);
        sendResult(msg.id, {
          isError: true,
          content: [{ type: "text", text: errMsg }],
          structuredContent: { ok: false, error: errMsg },
        });
      }
      return;
    }

    sendError(msg.id, -32601, `不支持的方法: ${method}`);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    sendError(msg.id, -32603, errMsg);
  }
}

function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let inflightCount = 0;
  let inputClosed = false;

  function exitIfDrained() {
    if (inputClosed && inflightCount === 0) {
      process.exit(0);
    }
  }

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, "JSON 解析失败");
      return;
    }
    inflightCount += 1;
    handleJsonRpcMessage(parsed)
      .catch((err) => {
        process.stderr.write(`[memory-anchor mcp] 未捕获异常: ${err?.stack || err}\n`);
      })
      .finally(() => {
        inflightCount -= 1;
        exitIfDrained();
      });
  });

  rl.on("close", () => {
    inputClosed = true;
    exitIfDrained();
  });
}

startStdioServer();
