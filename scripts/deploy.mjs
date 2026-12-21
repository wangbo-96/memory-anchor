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
 *   --cadence "hourly"          设置运行频率（hourly / every_2h / every_4h / daily）
 *   --cron "0 8-20 * * *"       直接自定义完整 5 段 cron 表达式（优先级最高）
 *   --model "flash"             指定整理模型（default / flash_lite / flash / pro 或自定义模型名）
 *   --idle-minutes 15           会话闲置多少分钟后再整理（默认 15）
 *   --max-sessions 10           单次最多整理多少场会话（默认 10）
 *   --reuse-conversation        每次后台整理复用同一个整理会话（默认每次新开）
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
  writeStdoutJson,
} from "./memory_core.mjs";
import {
  CONSOLIDATOR_SIDECAR_ID,
  PLUGIN_NAME,
  detectLocalTimezone,
  resolveScheduleConfig,
  writeAutomationConfig,
} from "./schedule_config.mjs";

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
 * 在独立临时目录执行端到端自检，验证钩子与脱敏流程在当前机器上可用。
 */
function runSelfTest(installedPluginDir) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-anchor-selftest-"));
  try {
    const env = { ...process.env, ANTIGRAVITY_MEMORY_DIR: tempRoot };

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

    const gatePath = path.join(installedPluginDir, "scripts", "consolidation_gate.mjs");
    // 门卫有任务路径测试（--dry-run，不启动真实对话）
    const gateOpenRes = spawnSync(
      process.execPath,
      [gatePath, "--force", "--dry-run"],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (gateOpenRes.status !== 0) {
      throw new Error(`gate 放行自检失败: ${gateOpenRes.stderr || gateOpenRes.stdout}`);
    }
    const gateOpenJson = JSON.parse(gateOpenRes.stdout);
    if (gateOpenJson.action !== "launch" || gateOpenJson.eligibleCount !== 1) {
      throw new Error(`gate 放行返回异常: ${gateOpenRes.stdout}`);
    }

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

    // 门卫无任务拦截测试：队列清空后应直接跳过，不启动会话
    const gateSkipRes = spawnSync(
      process.execPath,
      [gatePath, "--force", "--dry-run"],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (gateSkipRes.status !== 0) {
      throw new Error(`gate 跳过自检失败: ${gateSkipRes.stderr || gateSkipRes.stdout}`);
    }
    const gateSkipJson = JSON.parse(gateSkipRes.stdout);
    if (gateSkipJson.action !== "skip" || gateSkipJson.eligibleCount !== 0) {
      throw new Error(`gate 跳过返回异常: ${gateSkipRes.stdout}`);
    }
    return { passed: true };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function parseDeployArgs(argv) {
  const options = {
    cron: "",
    cadence: "",
    quietHours: "",
    activeHours: "",
    model: "",
    idleMinutes: undefined,
    maxSessions: undefined,
    reuseConversation: false,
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
    } else if (arg === "--reuse-conversation") {
      options.reuseConversation = true;
    } else if (arg === "--cron" && argv[i + 1] !== undefined) {
      options.cron = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--cadence" && argv[i + 1] !== undefined) {
      options.cadence = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--quiet-hours" && argv[i + 1] !== undefined) {
      options.quietHours = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--active-hours" && argv[i + 1] !== undefined) {
      options.activeHours = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--model" && argv[i + 1] !== undefined) {
      options.model = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--idle-minutes" && argv[i + 1] !== undefined) {
      options.idleMinutes = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-sessions" && argv[i + 1] !== undefined) {
      options.maxSessions = Number(argv[i + 1]);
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
      timeZone,
      {
        model: options.model,
        idleMinutes: options.idleMinutes,
        maxSessions: options.maxSessions,
        reuseConversation: options.reuseConversation,
      }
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
            sidecarId: CONSOLIDATOR_SIDECAR_ID,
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
