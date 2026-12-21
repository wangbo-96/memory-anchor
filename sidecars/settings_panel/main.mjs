/**
 * Memory Anchor 可视化设置与记忆管理侧边栏后端（零第三方依赖）。
 *
 * 运行在 Antigravity 内置的 sidecar_sdk 之上（仅监听 127.0.0.1 回环地址，POST 请求由 SDK 校验令牌）：
 * 1. GET  /api/overview     ：读取记忆库统计、定时与策略设置、Automations 实时运行状态及可编辑文件列表。
 * 2. GET  /api/live-status  ：单独查询 Automations 定时任务的实时运行状态与下一次排期时间（只读）。
 * 3. POST /api/schedule     ：校验并保存频率、夜间免打扰、模型、闲置时间、批量上限与会话复用设置。
 * 4. GET  /api/memory-file  ：按严格白名单读取 memory_summary.md / MEMORY.md / projects/*.md。
 * 5. POST /api/memory-file  ：按严格白名单原子保存用户编辑后的记忆文件。
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  hasIgnoredPathSegment,
} from "../../scripts/memory_core.mjs";
import {
  CONSOLIDATOR_SIDECAR_ID,
  detectLocalTimezone,
  parseCurrentSchedule,
  resolveScheduleConfig,
  writeAutomationConfig,
} from "../../scripts/schedule_config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");

// 单文件编辑大小上限（512 KB），防止误粘贴超大文本
const MAX_EDIT_BYTES = 512 * 1024;

function getConfigDir() {
  const custom = (process.env.ANTIGRAVITY_CONFIG_DIR || "").trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".gemini", "config");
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

/**
 * 解析 ANTIGRAVITY_LS_ADDRESS（格式 host:port），仅连接本机回环服务。
 */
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

/**
 * 向 Antigravity Language Server 发送只读 JSON POST 请求（直连本机，不经过任何系统代理）。
 */
function postLsJson(rpcPath, payloadObj, timeoutMs = 3000) {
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

/**
 * 读取 GetSidecarLogs 流式接口的第一帧日志，然后立即关闭连接（耗时约几十毫秒）。
 */
function fetchFirstSidecarLogFrame(sidecarId, timeoutMs = 3000) {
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
          // 读完首帧立刻断开流，避免一直挂着等后续日志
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

/**
 * 从调度器最新一次启动后的日志片段中解析已生效排期与下一次运行时间（UTC）。
 */
function parseSchedulerLogs(logsText, sidecarId) {
  const marker = `=== sidecar "${sidecarId}" started at `;
  const idx = logsText.lastIndexOf(marker);
  const tail = idx !== -1 ? logsText.slice(idx) : logsText;

  let lastStartedAt = "";
  let activeSchedule = "";
  let nextRunUtc = "";
  let willRunByUtc = "";

  for (const line of tail.split(/\r?\n/)) {
    const startMatch = line.match(/=== sidecar "[^"]+" started at ([^\s=]+) ===/);
    if (startMatch) {
      lastStartedAt = startMatch[1];
    }
    const schedMatch = line.match(/Scheduler started for schedule:\s*"([^"]+)"/);
    if (schedMatch) {
      activeSchedule = schedMatch[1];
    }
    const nextMatch = line.match(/\(at ([0-9-]+\s+[0-9:]+\s+UTC)\)/);
    if (nextMatch) {
      nextRunUtc = nextMatch[1];
    }
    const byMatch = line.match(/will run by ([0-9-]+\s+[0-9:]+\s+UTC)/);
    if (byMatch) {
      willRunByUtc = byMatch[1];
    }
  }

  return { lastStartedAt, activeSchedule, nextRunUtc, willRunByUtc };
}

/**
 * 查询定时整理任务在 Antigravity 中的真实运行状态（只读，绝不修改任何状态）。
 */
async function fetchLiveAutomationStatus() {
  try {
    const resp = await postLsJson("/exa.language_server_pb.LanguageServerService/GetSidecars", {});
    const list = Array.isArray(resp.sidecars) ? resp.sidecars : [];
    const entry = list.find((item) => item && item.sidecarId === CONSOLIDATOR_SIDECAR_ID);

    if (!entry) {
      return {
        available: true,
        discovered: false,
        enabled: false,
        status: "",
        lastError: "",
      };
    }

    const enabled = Boolean(entry.userConfig && entry.userConfig.enabled);
    const status = String(entry.status || "");
    const lastError = String(entry.lastError || "");
    const result = {
      available: true,
      discovered: true,
      enabled,
      status,
      lastError,
      lastStartedAt: "",
      activeSchedule: "",
      nextRunUtc: "",
      willRunByUtc: "",
    };

    if (enabled && status === "SIDECAR_STATUS_RUNNING") {
      try {
        const logs = await fetchFirstSidecarLogFrame(CONSOLIDATOR_SIDECAR_ID);
        Object.assign(result, parseSchedulerLogs(logs, CONSOLIDATOR_SIDECAR_ID));
      } catch {
        // 日志读取失败时仍保留 GetSidecars 的准确状态
      }
    }
    return result;
  } catch {
    return {
      available: false,
      discovered: false,
      enabled: false,
      status: "",
      lastError: "",
    };
  }
}

/**
 * 严格白名单解析记忆文件 key，防止任何路径穿越或访问 ~/.gemini/memories/ 之外的文件。
 */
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

function buildFileMeta(memoryRoot, key, label, kind) {
  const fullPath = key.startsWith("projects/")
    ? path.join(memoryRoot, "projects", key.slice("projects/".length))
    : path.join(memoryRoot, key);

  let size = 0;
  let updatedAt = "";
  if (fs.existsSync(fullPath)) {
    const stat = fs.statSync(fullPath);
    size = stat.size;
    updatedAt = stat.mtime.toISOString();
  }
  return { key, label, kind, size, updatedAt };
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
  const rawFiles = listFilesByExt(path.join(memoryRoot, "raw_memories"), ".md");

  const files = [
    buildFileMeta(memoryRoot, "memory_summary.md", "启动精简摘要（memory_summary.md）", "summary"),
    buildFileMeta(memoryRoot, "MEMORY.md", "全局长期记忆（MEMORY.md）", "global"),
  ];
  for (const name of projectFileNames) {
    files.push(buildFileMeta(memoryRoot, `projects/${name}`, `项目记忆：${name}`, "project"));
  }

  const liveStatus = await fetchLiveAutomationStatus();

  return {
    status: {
      memoryRoot,
      pendingCount: pendingFiles.length,
      processedCount: Object.keys(state.processed || {}).length,
      projectMemoryCount: projectFileNames.length,
      rawMemoryCount: rawFiles.length,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
      locked: fs.existsSync(path.join(memoryRoot, ".consolidate.lock")),
    },
    schedule: parseCurrentSchedule(configDir, memoryRoot),
    liveStatus,
    files,
  };
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

const app = new SidecarApp();

app.page("/", () => fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));

app.api(
  "/styles.css",
  () =>
    new Response(fs.readFileSync(path.join(__dirname, "styles.css"), "utf8"), {
      contentType: "text/css; charset=utf-8",
    }),
  "GET"
);

app.api(
  "/app.js",
  () =>
    new Response(fs.readFileSync(path.join(__dirname, "app.js"), "utf8"), {
      contentType: "application/javascript; charset=utf-8",
    }),
  "GET"
);

app.api("/api/overview", () => buildOverviewPayload(), "GET");
app.api("/api/live-status", () => fetchLiveAutomationStatus(), "GET");

app.api(
  "/api/schedule",
  (data) => {
    const memoryRoot = getMemoryRoot();
    const configDir = getConfigDir();
    ensureMemoryVaultInitialized(memoryRoot);

    const timeZone = String(data.timeZone || "").trim() || detectLocalTimezone();
    if (!/^[A-Za-z0-9_+\-/]+$/.test(timeZone)) {
      return new Response(JSON.stringify({ error: "时区格式无效，示例：Asia/Shanghai 或 UTC" }), {
        status: 400,
        contentType: "application/json",
      });
    }

    // 兼容旧版请求（仅传 mode）和新版请求（传 cadence）
    let cadence = String(data.cadence || "").trim().toLowerCase();
    if (!cadence) {
      cadence = String(data.mode || "quiet") === "custom" ? "custom" : "hourly";
    }

    let scheduleInfo;
    try {
      if (cadence === "custom") {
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
        const start = Number(data.quietStart);
        const end = Number(data.quietEnd);
        if (!Number.isInteger(start) || !Number.isInteger(end)) {
          throw new Error("夜间免打扰起止小时必须是 0-23 的整数");
        }
        scheduleInfo = resolveScheduleConfig({ cadence, quietHours: `${start}-${end}` });
      }
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 400,
        contentType: "application/json",
      });
    }

    let written;
    try {
      written = writeAutomationConfig(configDir, PLUGIN_ROOT, memoryRoot, scheduleInfo, timeZone, {
        model: data.model,
        idleMinutes: data.idleMinutes,
        maxSessions: data.maxSessions,
        reuseConversation: data.reuseConversation,
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 400,
        contentType: "application/json",
      });
    }

    return {
      ok: true,
      written,
      schedule: parseCurrentSchedule(configDir, memoryRoot),
    };
  },
  "POST"
);

app.api(
  "/api/memory-file",
  (data) => {
    const memoryRoot = getMemoryRoot();
    ensureMemoryVaultInitialized(memoryRoot);

    let resolved;
    try {
      resolved = resolveEditableMemoryPath(memoryRoot, data.key);
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 400,
        contentType: "application/json",
      });
    }

    if (!fs.existsSync(resolved.filePath)) {
      return new Response(JSON.stringify({ error: "目标记忆文件不存在" }), {
        status: 404,
        contentType: "application/json",
      });
    }

    const content = fs.readFileSync(resolved.filePath, "utf8");
    const stat = fs.statSync(resolved.filePath);
    return {
      key: resolved.key,
      path: resolved.filePath,
      content,
      charCount: content.length,
      updatedAt: stat.mtime.toISOString(),
    };
  },
  "GET"
);

app.api(
  "/api/memory-file",
  (data) => {
    const memoryRoot = getMemoryRoot();
    ensureMemoryVaultInitialized(memoryRoot);

    let resolved;
    try {
      resolved = resolveEditableMemoryPath(memoryRoot, data.key);
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 400,
        contentType: "application/json",
      });
    }

    if (typeof data.content !== "string") {
      return new Response(JSON.stringify({ error: "content 必须是字符串" }), {
        status: 400,
        contentType: "application/json",
      });
    }
    if (Buffer.byteLength(data.content, "utf8") > MAX_EDIT_BYTES) {
      return new Response(JSON.stringify({ error: "文件内容超过 512 KB 上限" }), {
        status: 400,
        contentType: "application/json",
      });
    }

    writeTextAtomic(resolved.filePath, data.content);
    const stat = fs.statSync(resolved.filePath);
    return {
      ok: true,
      key: resolved.key,
      charCount: data.content.length,
      updatedAt: stat.mtime.toISOString(),
    };
  },
  "POST"
);

app.run();
