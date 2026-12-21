/**
 * memory-anchor 跨平台一键部署脚本（Windows / macOS / Linux 通用）。
 *
 * 在任意一台安装了 Antigravity 和 Node.js 的电脑上执行即可完成：
 * 1. 将插件文件复制到全局插件目录 ~/.gemini/config/plugins/memory-anchor/（已在该目录时跳过自复制）。
 * 2. 初始化全局长期记忆目录 ~/.gemini/memories/（已有记忆文件绝不覆盖）。
 * 3. 自动识别本机真实用户目录和 IANA 时区，生成专属的定时整理任务配置
 *    ~/.gemini/config/sidecars/memory-anchor-consolidator/sidecar.json
 *    默认夜间 21:00 到次日 8:00 不自动运行（仅 8:00-20:00 每小时整点巡检），
 *    且遵循 Antigravity 安全规范，不修改 config.json。
 * 4. 在独立临时目录跑一遍端到端自检，确认启动钩子、结束钩子和密钥脱敏全部正常。
 *
 * 常用选项：
 *   --quiet-hours "21-8"        设置夜间免打扰时段（默认 21-8，即 21:00 到次日 8:00 不运行；传 off 表示全天运行）
 *   --active-hours "8-20"       直接设置允许自动运行的小时段（如 8-20、9-22）
 *   --cron "0 8-20 * * *"       直接自定义完整 5 段 cron 表达式（优先级最高）
 *   --tz "Asia/Shanghai"        指定 IANA 时区（默认自动检测本机时区）
 *   --setup-automation-only     仅初始化记忆库并更新定时任务（适用于已装好插件、只改定时配置的场景）
 *   --skip-automation           仅安装插件与初始化记忆库，不创建定时任务
 *   --skip-selftest             跳过部署后的临时自检
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  writeJsonAtomic,
  writeStdoutJson,
} from "./memory_core.mjs";

const PLUGIN_NAME = "memory-anchor";
const SIDECAR_ID = "memory-anchor-consolidator";

// 默认夜间免打扰时段：21:00 到次日 8:00 不自动运行（即 8:00-20:00 每小时整点巡检）
const DEFAULT_QUIET_HOURS = "21-8";

// 复制插件文件时跳过仓库管理文件，只保留插件运行与文档所需内容
const EXCLUDED_NAMES = new Set([".git", ".github", "node_modules", ".DS_Store", "Thumbs.db"]);

/**
 * 解析本脚本所在目录对应的插件根目录。
 */
function getSourcePluginRoot() {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), "..");
}

/**
 * 检测本机 IANA 时区，无法识别时回退为 UTC。
 */
function detectLocalTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.includes("/")) {
      return tz;
    }
  } catch {
    // 忽略检测异常
  }
  return "UTC";
}

/**
 * 把升序排列的小时数组（0-23）压缩为标准 cron 小时字段，例如 [8..20] -> "8-20"。
 */
function formatCronHours(hours) {
  if (hours.length === 0) {
    throw new Error("可用运行小时为空，请检查 --quiet-hours 或 --active-hours 参数");
  }
  if (hours.length === 24) {
    return "*";
  }

  const ranges = [];
  let rangeStart = hours[0];
  let rangeEnd = hours[0];

  for (let i = 1; i < hours.length; i += 1) {
    const current = hours[i];
    if (current === rangeEnd + 1) {
      rangeEnd = current;
    } else {
      ranges.push(rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}-${rangeEnd}`);
      rangeStart = current;
      rangeEnd = current;
    }
  }
  ranges.push(rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}-${rangeEnd}`);
  return ranges.join(",");
}

/**
 * 将免打扰时段（如 "21-8" 表示 21:00 到次日 8:00 休息）换算为 cron 的允许运行小时字段。
 * 传入 "off" 或 "none" 时返回 "*"（全天 24 小时运行）。
 */
function buildCronHoursFromQuietHours(quietHoursText) {
  const raw = String(quietHoursText || "").trim().toLowerCase();
  if (raw === "off" || raw === "none" || raw === "false") {
    return { cronHours: "*", summaryLabel: "全天每小时整点运行（无夜间免打扰）" };
  }

  const match = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!match) {
    throw new Error(`--quiet-hours 格式无效: "${quietHoursText}"，示例：21-8 或 23-8 或 off`);
  }

  let start = Number(match[1]);
  let end = Number(match[2]);
  if (start === 24) {
    start = 0;
  }
  if (end === 24) {
    end = 0;
  }
  if (start < 0 || start > 23 || end < 0 || end > 23) {
    throw new Error(`--quiet-hours 小时必须在 0-24 之间: "${quietHoursText}"`);
  }
  if (start === end) {
    throw new Error(
      `--quiet-hours 起止小时不能相同: "${quietHoursText}"（若需全天运行请使用 --quiet-hours off）`
    );
  }

  // 区间语义为左闭右开 [start, end)：例如 21-8 表示 21:00-07:59 休息，08:00 恢复运行
  const activeHours = [];
  for (let hour = 0; hour < 24; hour += 1) {
    let isQuiet = false;
    if (start < end) {
      isQuiet = hour >= start && hour < end;
    } else {
      isQuiet = hour >= start || hour < end;
    }
    if (!isQuiet) {
      activeHours.push(hour);
    }
  }

  const cronHours = formatCronHours(activeHours);
  const startLabel = String(start).padStart(2, "0") + ":00";
  const endLabel = String(end).padStart(2, "0") + ":00";
  return {
    cronHours,
    summaryLabel: `${startLabel}-${endLabel} 夜间休息（仅在小时段 ${cronHours} 整点运行）`,
  };
}

/**
 * 校验并规范化用户直接传入的允许运行小时段（如 "8-20"、"9-12,14-21" 或 "*"）。
 */
function normalizeActiveHours(activeHoursText) {
  const raw = String(activeHoursText || "").trim();
  if (raw === "*") {
    return { cronHours: "*", summaryLabel: "全天每小时整点运行" };
  }

  const parts = raw.split(",");
  const hourSet = new Set();
  for (const part of parts) {
    const piece = part.trim();
    const rangeMatch = piece.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 0 || start > 23 || end < 0 || end > 23 || start > end) {
        throw new Error(`--active-hours 范围无效: "${piece}"，应为 0-23 且起始不大于结束`);
      }
      for (let h = start; h <= end; h += 1) {
        hourSet.add(h);
      }
      continue;
    }

    const singleMatch = piece.match(/^(\d{1,2})$/);
    if (singleMatch) {
      const hour = Number(singleMatch[1]);
      if (hour < 0 || hour > 23) {
        throw new Error(`--active-hours 小时超出 0-23: "${piece}"`);
      }
      hourSet.add(hour);
      continue;
    }

    throw new Error(`--active-hours 格式无效: "${activeHoursText}"，示例：8-20 或 9-12,14-20`);
  }

  const sortedHours = Array.from(hourSet).sort((a, b) => a - b);
  const cronHours = formatCronHours(sortedHours);
  return {
    cronHours,
    summaryLabel: `仅在小时段 ${cronHours} 整点运行`,
  };
}

/**
 * 根据命令行选项计算最终 cron 表达式与人类可读说明。
 * 优先级：--cron > --active-hours > --quiet-hours（默认 21-8）。
 */
function resolveScheduleConfig(options) {
  if (options.cron) {
    return {
      cronExpr: options.cron,
      summaryLabel: `自定义 cron（${options.cron}）`,
    };
  }

  if (options.activeHours) {
    const resolved = normalizeActiveHours(options.activeHours);
    return {
      cronExpr: `0 ${resolved.cronHours} * * *`,
      summaryLabel: resolved.summaryLabel,
    };
  }

  const quietSpec = options.quietHours || DEFAULT_QUIET_HOURS;
  const resolved = buildCronHoursFromQuietHours(quietSpec);
  return {
    cronExpr: `0 ${resolved.cronHours} * * *`,
    summaryLabel: resolved.summaryLabel,
  };
}

/**
 * 递归复制插件目录到目标安装位置。
 */
function copyPluginTree(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      copyPluginTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * 判断两个路径是否指向同一目录（兼容 Windows 大小写不敏感）。
 */
function isSameDirectory(pathA, pathB) {
  const normA = path.resolve(pathA);
  const normB = path.resolve(pathB);
  if (process.platform === "win32") {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

/**
 * 按本机真实绝对路径生成定时自动整理配置（sidecar.json）。
 */
function writeAutomationConfig(configDir, installedPluginDir, memoryRoot, scheduleInfo, timeZone) {
  const sidecarDir = path.join(configDir, "sidecars", SIDECAR_ID);
  const sidecarPath = path.join(sidecarDir, "sidecar.json");

  const helperScript = path.join(installedPluginDir, "scripts", "memory_helper.mjs");
  const skillFile = path.join(installedPluginDir, "skills", "memory-consolidation", "SKILL.md");
  const globalMemoryFile = path.join(memoryRoot, "MEMORY.md");
  const summaryFile = path.join(memoryRoot, "memory_summary.md");

  // 如果路径包含空格则自动加双引号，避免不同终端下参数被截断
  const helperArg = helperScript.includes(" ") ? `"${helperScript}"` : helperScript;
  const cronExpr = scheduleInfo.cronExpr;
  const scheduleString =
    cronExpr.startsWith("CRON_TZ=") || cronExpr.startsWith("TZ=")
      ? cronExpr
      : `CRON_TZ=${timeZone} ${cronExpr}`;

  const promptText =
    `[MEMORY_CONSOLIDATION_JOB] 请阅读技能文件 ${skillFile}，` +
    `严格按照其中的两步整理流程（Phase 1 单会话脱敏提取 + Phase 2 跨会话合并去重并刷新摘要）整理待处理会话。` +
    `步骤：1）先执行命令 node ${helperArg} prepare --idle-minutes 15 --max-sessions 10；` +
    `2）如果输出 status 为 noop 或 locked，直接汇报状态并结束；` +
    `3）如果 status 为 ready，按手册逐个完成脱敏提取、更新 ${globalMemoryFile}、相关项目记忆文件及 ${summaryFile}；` +
    `4）最后务必执行 node ${helperArg} complete --all-staged 标记完成并释放锁（若中途失败无法继续则执行 release-lock）。`;

  const sidecarConfig = {
    builtin: "schedule",
    args: [scheduleString, "agentapi", "new-conversation", "--", promptText],
    restart_policy: "always",
    display_name: "长期记忆自动整理（Memory Anchor）",
    description: `仿 Codex 长期记忆整理：按 ${timeZone} 时区执行，${scheduleInfo.summaryLabel}（cron: ${cronExpr}），仅整理闲置超过 15 分钟的新对话，无新对话时直接跳过；可随时手动调整运行时段。`,
    agent_permissions: {
      access_grants: [
        `command(node ${helperArg})`,
        `read_file(${memoryRoot})`,
        `write_file(${memoryRoot})`,
        `read_file(${skillFile})`,
      ],
    },
  };

  writeJsonAtomic(sidecarPath, sidecarConfig);
  return { sidecarPath, scheduleString, summaryLabel: scheduleInfo.summaryLabel };
}

/**
 * 在独立临时目录执行端到端自检，验证钩子与脱敏流程在当前机器上可用。
 */
function runSelfTest(installedPluginDir) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-anchor-selftest-"));
  try {
    const env = { ...process.env, ANTIGRAVITY_MEMORY_DIR: tempRoot };

    // 1. 测试 SessionStart 钩子（自动初始化 + 返回 injectSteps）
    const startInput = JSON.stringify({
      conversationId: "selftest-conv-1",
      workspacePaths: [installedPluginDir],
      cwd: installedPluginDir,
    });
    const startRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_start_hook.mjs")],
      { cwd: installedPluginDir, env, input: startInput, encoding: "utf8" }
    );
    if (startRes.status !== 0) {
      throw new Error(`SessionStart 自检失败: ${startRes.stderr || startRes.stdout}`);
    }
    const startJson = JSON.parse(startRes.stdout);
    if (!startJson.injectSteps || startJson.injectSteps.length === 0) {
      throw new Error("SessionStart 未返回预期的 injectSteps");
    }

    // 2. 构造含模拟凭据的测试日志，验证 Stop 钩子与脱敏导出
    const fakeTranscript = path.join(tempRoot, "fake_transcript.jsonl");
    const fakeLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-01-01T00:00:00Z",
        content:
          "<USER_REQUEST>\n测试记住偏好 pnpm，测试脱敏 sk-proj-1234567890abcdefghijklmnop 和 password=supersecret123\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-01-01T00:00:02Z",
        content: "已记录偏好。",
      }),
    ];
    fs.writeFileSync(fakeTranscript, `${fakeLines.join("\n")}\n`, "utf8");

    const stopInput = JSON.stringify({
      conversationId: "selftest-conv-1",
      transcriptPath: fakeTranscript,
      workspacePaths: [installedPluginDir],
      cwd: installedPluginDir,
      lastUserInput: "谢谢",
      terminationReason: "NO_TOOL_CALL",
    });
    const stopRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_stop_hook.mjs")],
      { cwd: installedPluginDir, env, input: stopInput, encoding: "utf8" }
    );
    if (stopRes.status !== 0) {
      throw new Error(`Stop 钩子自检失败: ${stopRes.stderr || stopRes.stdout}`);
    }
    const stopJson = JSON.parse(stopRes.stdout);
    if (stopJson.decision !== "allow") {
      throw new Error("Stop 钩子未返回 allow");
    }

    // 3. 验证 prepare 脱敏导出与 complete 解锁
    const helperPath = path.join(installedPluginDir, "scripts", "memory_helper.mjs");
    const prepRes = spawnSync(process.execPath, [helperPath, "prepare", "--force"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
    if (prepRes.status !== 0) {
      throw new Error(`prepare 自检失败: ${prepRes.stderr || prepRes.stdout}`);
    }
    const prepJson = JSON.parse(prepRes.stdout);
    if (prepJson.status !== "ready" || prepJson.count !== 1) {
      throw new Error(`prepare 返回异常: ${prepRes.stdout}`);
    }
    const stagedText = fs.readFileSync(prepJson.staged[0].stagingFile, "utf8");
    if (
      stagedText.includes("sk-proj-1234567890abcdefghijklmnop") ||
      stagedText.includes("supersecret123") ||
      !stagedText.includes("[REDACTED_SECRET]")
    ) {
      throw new Error("敏感凭据脱敏检查未通过");
    }

    const compRes = spawnSync(process.execPath, [helperPath, "complete", "--all-staged"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
    if (compRes.status !== 0) {
      throw new Error(`complete 自检失败: ${compRes.stderr || compRes.stdout}`);
    }
    return { passed: true };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function parseDeployArgs(argv) {
  const options = {
    cron: "",
    quietHours: "",
    activeHours: "",
    tz: "",
    setupAutomationOnly: false,
    skipAutomation: false,
    skipSelfTest: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--setup-automation-only") {
      options.setupAutomationOnly = true;
    } else if (arg === "--skip-automation") {
      options.skipAutomation = true;
    } else if (arg === "--skip-selftest") {
      options.skipSelfTest = true;
    } else if (arg === "--cron" && argv[i + 1] !== undefined) {
      options.cron = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--quiet-hours" && argv[i + 1] !== undefined) {
      options.quietHours = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--active-hours" && argv[i + 1] !== undefined) {
      options.activeHours = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--tz" && argv[i + 1] !== undefined) {
      options.tz = String(argv[i + 1]);
      i += 1;
    }
  }
  return options;
}

function main() {
  const options = parseDeployArgs(process.argv.slice(2));
  const sourcePluginRoot = getSourcePluginRoot();
  const configDir = path.join(os.homedir(), ".gemini", "config");
  const installedPluginDir = path.join(configDir, "plugins", PLUGIN_NAME);
  const memoryRoot = getMemoryRoot();

  let pluginInstalled = false;
  if (!options.setupAutomationOnly) {
    if (!isSameDirectory(sourcePluginRoot, installedPluginDir)) {
      copyPluginTree(sourcePluginRoot, installedPluginDir);
      pluginInstalled = true;
    }
  }

  ensureMemoryVaultInitialized(memoryRoot);

  let automationResult = null;
  if (!options.skipAutomation) {
    const timeZone = options.tz || detectLocalTimezone();
    const scheduleInfo = resolveScheduleConfig(options);
    automationResult = writeAutomationConfig(
      configDir,
      installedPluginDir,
      memoryRoot,
      scheduleInfo,
      timeZone
    );
  }

  let selfTest = { passed: false, skipped: true };
  if (!options.skipSelfTest) {
    const targetForTest = fs.existsSync(installedPluginDir) ? installedPluginDir : sourcePluginRoot;
    selfTest = { ...runSelfTest(targetForTest), skipped: false };
  }

  writeStdoutJson(
    {
      status: "ok",
      platform: process.platform,
      nodeVersion: process.version,
      pluginName: PLUGIN_NAME,
      pluginDir: installedPluginDir,
      pluginCopied: pluginInstalled,
      memoryRoot,
      automation: automationResult
        ? {
            sidecarId: SIDECAR_ID,
            sidecarPath: automationResult.sidecarPath,
            schedule: automationResult.scheduleString,
            scheduleSummary: automationResult.summaryLabel,
            note: "首次创建定时任务默认处于停用（DISABLED）状态，请在 Antigravity 中点击启用卡片或前往 Automations 面板手动启用；若此前已启用，更新配置后会自动按新排期重载。",
          }
        : null,
      selfTest,
    },
    true
  );
}

main();
