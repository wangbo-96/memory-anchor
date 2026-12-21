/**
 * Memory Anchor 可视化设置与记忆管理侧边栏后端（零第三方依赖）。
 *
 * 运行在 Antigravity 内置的 sidecar_sdk 之上（仅监听 127.0.0.1 回环地址，POST 请求由 SDK 校验令牌）：
 * 1. GET  /api/overview      ：读取记忆库统计、定时与策略设置、Automations 实时运行状态及可编辑文件列表。
 * 2. GET  /api/live-status   ：单独查询 Automations 定时任务的实时运行状态与下一次排期时间（只读）。
 * 3. POST /api/schedule      ：校验并保存频率、夜间免打扰、模型、闲置时间、批量上限与会话复用设置。
 * 4. GET  /api/memory-file   ：按严格白名单读取 memory_summary.md / MEMORY.md / projects/*.md。
 * 5. POST /api/memory-file   ：按严格白名单原子保存用户编辑后的记忆文件。
 * 6. GET  /api/check-update  ：检查 GitHub 远程仓库最新版本并与本地 plugin.json 对比。
 * 7. POST /api/apply-update  ：从受信任的远程仓库拉取最新版并执行无损升级（保留记忆与自定义设置）。
 */

import { spawnSync } from "node:child_process";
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

/**
 * 从 GitHub 仓库地址解析 owner 与 repo 名称。
 */
function parseGithubOwnerRepo(repoUrl) {
  const match = String(repoUrl || "").match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!match) {
    return null;
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * 对比两个语义化版本号（如 "1.4.0" 与 "1.5.0"），返回 -1 / 0 / 1。
 */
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

/**
 * 检查 GitHub 仓库 main 分支的最新 plugin.json 版本号。
 * 支持通过环境变量 MEMORY_ANCHOR_UPDATE_MANIFEST_URL 在自动化测试中指向本地模拟服务。
 */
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
    // 附带时间戳参数绕过 raw.githubusercontent.com 短时 CDN 缓存，保证检查结果实时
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

  // 顺手获取最新提交摘要（可选，失败或触发接口限流时静默忽略）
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

/**
 * 从受信任的本地 plugin.json 仓库地址拉取最新版并运行无损升级脚本。
 */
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

  const gitCheck = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (gitCheck.status !== 0) {
    throw new Error("本机未检测到 git 命令，请先安装 Git 或在 Antigravity 对话里手动更新");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-anchor-update-"));
  try {
    const cloneRes = spawnSync(
      "git",
      ["clone", "--depth", "1", "--branch", "main", cloneUrl, tempDir],
      { encoding: "utf8", timeout: 45000 }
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
      throw new Error(`插件名称不匹配（期望 ${local.name}，实际 ${fetchedManifest.name}），已取消更新`);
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
    });
    if (deployRes.status !== 0) {
      throw new Error(`执行无损更新脚本失败: ${(deployRes.stderr || deployRes.stdout || "").trim()}`);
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
  }

  return {
    lastStartedAt,
    activeSchedule,
    nextRunUtc,
    willRunByUtc,
    recentLogs: recentLogs.slice(-12),
  };
}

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
        // 日志读取失败时保留 GetSidecars 的状态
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

  const localManifest = readLocalPluginManifest();
  const liveStatus = await fetchLiveAutomationStatus();

  return {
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
      rawMemoryCount: rawFiles.length,
      lastConsolidatedAt: state.lastConsolidatedAt || "",
      locked: fs.existsSync(path.join(memoryRoot, ".consolidate.lock")),
    },
    schedule: parseCurrentSchedule(configDir, memoryRoot, PLUGIN_ROOT),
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
app.api("/api/check-update", () => checkForUpdate(), "GET");

app.api(
  "/api/apply-update",
  () => {
    try {
      return applyLosslessUpdate();
    } catch (error) {
      return new Response(JSON.stringify({ ok: false, error: error.message }), {
        status: 500,
        contentType: "application/json",
      });
    }
  },
  "POST"
);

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
      schedule: parseCurrentSchedule(configDir, memoryRoot, PLUGIN_ROOT),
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
