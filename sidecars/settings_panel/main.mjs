/**
 * Memory Anchor 可视化设置与记忆管理侧边栏后端（零第三方依赖）。
 *
 * 运行在 Antigravity 内置的 sidecar_sdk 之上（仅监听 127.0.0.1 回环地址，POST 请求由 SDK 校验令牌）：
 * 1. GET  /api/overview     ：读取当前记忆库统计、定时免打扰排期与可编辑记忆文件列表。
 * 2. POST /api/schedule     ：校验并保存新的夜间免打扰时段或自定义 cron 到定时任务 sidecar.json。
 * 3. GET  /api/memory-file  ：按严格白名单读取 memory_summary.md / MEMORY.md / projects/*.md。
 * 4. POST /api/memory-file  ：按严格白名单原子保存用户编辑后的记忆文件。
 */

import fs from "node:fs";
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
 * 严格白名单解析记忆文件 key，防止任何路径穿越或访问 ~/.gemini/memories/ 之外的文件。
 * 仅允许：memory_summary.md、MEMORY.md、projects/<合法文件名>.md。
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

  // 二次校验最终绝对路径一定位于 memoryRoot 目录之内
  const normalizedRoot = path.resolve(memoryRoot) + path.sep;
  const normalizedTarget = path.resolve(targetPath);
  if (!normalizedTarget.startsWith(normalizedRoot)) {
    throw new Error("目标路径越界，已拒绝访问");
  }
  return { key, filePath: normalizedTarget };
}

/**
 * 读取记忆库统计与可编辑文件列表。
 */
function buildOverviewPayload() {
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
    schedule: parseCurrentSchedule(configDir),
    files,
  };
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

/**
 * 原子写入 UTF-8 文本文件。
 */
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
  () => new Response(fs.readFileSync(path.join(__dirname, "styles.css"), "utf8"), { contentType: "text/css; charset=utf-8" }),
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

app.api(
  "/api/schedule",
  (data) => {
    const memoryRoot = getMemoryRoot();
    const configDir = getConfigDir();
    ensureMemoryVaultInitialized(memoryRoot);

    const mode = String(data.mode || "quiet");
    const timeZone = String(data.timeZone || "").trim() || detectLocalTimezone();
    if (!/^[A-Za-z0-9_+\-/]+$/.test(timeZone)) {
      return new Response(JSON.stringify({ error: "时区格式无效，示例：Asia/Shanghai 或 UTC" }), {
        status: 400,
        contentType: "application/json",
      });
    }

    let scheduleInfo;
    try {
      if (mode === "custom") {
        scheduleInfo = resolveScheduleConfig({ cron: String(data.cronExpr || "").trim() });
      } else if (!data.quietEnabled) {
        scheduleInfo = resolveScheduleConfig({ quietHours: "off" });
      } else {
        const start = Number(data.quietStart);
        const end = Number(data.quietEnd);
        if (!Number.isInteger(start) || !Number.isInteger(end)) {
          throw new Error("夜间免打扰起止小时必须是 0-23 的整数");
        }
        scheduleInfo = resolveScheduleConfig({ quietHours: `${start}-${end}` });
      }
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 400,
        contentType: "application/json",
      });
    }

    const written = writeAutomationConfig(configDir, PLUGIN_ROOT, memoryRoot, scheduleInfo, timeZone);
    return {
      ok: true,
      written,
      schedule: parseCurrentSchedule(configDir),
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
