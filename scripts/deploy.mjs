/**
 * memory-anchor 跨平台一键安装与无损更新脚本（Windows / macOS / Linux 通用）。
 *
 * 在任意一台安装了 Antigravity 和 Node.js 的电脑上执行即可完成安装或升级：
 * 1. 将插件文件复制到全局插件目录 ~/.gemini/config/plugins/memory-anchor/（已在该目录时跳过自复制）。
 * 2. 初始化全局长期记忆目录 ~/.gemini/memories/（已有记忆文件绝不覆盖）。
 * 3. 在插件内部生成或无损更新定时整理配置
 *    ~/.gemini/config/plugins/memory-anchor/sidecars/consolidator/sidecar.json
 *    （不再在全局 Automations 面板中多出独立任务，如存在旧版独立任务会自动无损迁移并清理）：
 *    - 首次安装：默认夜间 21:00 到次日 8:00 免打扰（8:00-20:00 每小时整点），自动检测本机时区；
 *    - 已有配置升级：自动保留本机原有的频率、免打扰时段、时区、模型与策略参数，仅平滑升级脚本结构；
 *    - 绝不修改 config.json，严格遵守 Antigravity 权限模型。
 * 4. 在独立临时目录跑一遍端到端自检，确认启动钩子、结束钩子、门卫脚本和密钥脱敏全部正常。
 *
 * 常用选项：
 *   --trigger-mode "after_chat" 设置触发模式（scheduled: 定时批量 / after_chat: 每次对话后自动整理）
 *   --trigger-on-idle           对话后模式下，开启停手超时自动整理（默认开启）
 *   --no-trigger-on-idle        对话后模式下，关闭停手超时触发，仅切对话时触发
 *   --debounce-seconds 120      对话后模式下，停手多少秒开始整理（15-3600，默认 120）
 *   --trigger-on-switch         对话后模式下，切到新对话时立刻整理上一场（默认开启）
 *   --no-trigger-on-switch      关闭切对话立即触发，仅按停手等待时间触发
 *   --auto-archive              对话后模式下，整理完成后自动归档后台会话（默认开启）
 *   --no-auto-archive           关闭自动归档，保留后台整理会话
 *   --respect-quiet-hours       对话后模式下，夜间免打扰时段内暂停自动整理
 *   --no-respect-quiet-hours    对话后模式下，全天响应刚结束的对话（默认）
 *   --quiet-hours "21-8"        设置夜间免打扰时段（默认 21-8；传 off 表示全天运行）
 *   --active-hours "8-20"       直接设置允许自动运行的小时段（如 8-20、9-22）
 *   --cadence "hourly"          设置运行频率（hourly / every_2h / every_4h / daily）
 *   --cron "0 8-20 * * *"       直接自定义完整 5 段 cron 表达式（优先级最高）
 *   --model "flash_lite"        指定整理模型（default / flash_lite / flash / pro 或自定义模型名）
 *   --idle-minutes 15           定时模式下，会话闲置多少分钟后再整理（默认 15）
 *   --max-sessions 10           单次最多整理多少场会话（默认 10）
 *   --reuse-conversation        开启复用同一个整理会话
 *   --no-reuse-conversation     关闭复用（恢复每次新建独立整理会话）
 *   --tz "Asia/Shanghai"        指定 IANA 时区（默认自动检测本机时区）
 *   --reset-defaults            忽略已有定时配置，重置为默认排期与策略
 *   --setup-automation-only     仅初始化记忆库并更新定时任务（适用于已装好插件、只改定时配置的场景）
 *   --skip-automation           仅安装插件与初始化记忆库，不改动定时任务
 *   --skip-selftest             跳过部署后的临时自检
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractConversationIdFromOutput,
} from "./consolidation_runner.mjs";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  makeProjectSlug,
  writeStdoutJson,
} from "./memory_core.mjs";
import {
  CONSOLIDATOR_SIDECAR_ID,
  DEFAULT_AFTER_CHAT_MODEL,
  DEFAULT_TRIGGER_MODE,
  PLUGIN_NAME,
  detectLocalTimezone,
  parseCurrentSchedule,
  resolveScheduleConfig,
  writeAutomationConfig,
} from "./schedule_config.mjs";

// 复制插件文件时跳过仓库管理文件，只保留插件运行与文档所需内容
const EXCLUDED_NAMES = new Set([".git", ".github", "node_modules", ".DS_Store", "Thumbs.db"]);

function getSourcePluginRoot() {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), "..");
}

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

function isSameDirectory(pathA, pathB) {
  const normA = path.resolve(pathA);
  const normB = path.resolve(pathB);
  if (process.platform === "win32") {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

/**
 * 合并“本机已有配置”与“本次命令行显式传入的参数”，实现双模式无损升级。
 */
function mergeScheduleAndStrategy(options, existing) {
  const keepExisting = existing.exists && !options.resetDefaults;
  const hasScheduleOverride = Boolean(
    options.cron || options.cadence || options.quietHours || options.activeHours
  );
  const hasModeOverride = Boolean(options.triggerMode);

  const triggerMode = options.triggerMode
    ? options.triggerMode
    : keepExisting
      ? existing.triggerMode || DEFAULT_TRIGGER_MODE
      : DEFAULT_TRIGGER_MODE;

  let scheduleInput;
  if (hasScheduleOverride || !keepExisting) {
    scheduleInput = {
      cron: options.cron,
      cadence: options.cadence,
      quietHours: options.quietHours,
      activeHours: options.activeHours,
    };
  } else if (existing.cadence === "custom") {
    scheduleInput = { cron: existing.cronExpr };
  } else if (existing.cadence === "daily") {
    scheduleInput = {
      cadence: "daily",
      dailyHour: existing.dailyHour,
      dailyMinute: existing.dailyMinute,
    };
  } else {
    scheduleInput = {
      cadence: existing.cadence || "hourly",
      quietHours: existing.quietEnabled ? `${existing.quietStart}-${existing.quietEnd}` : "off",
    };
  }

  const timeZone = options.tz || (keepExisting ? existing.timeZone : "") || detectLocalTimezone();

  // 首次切换或初始化到 after_chat 且未指定模型时，自动使用轻快默认模型 flash_lite
  let modelValue;
  if (options.modelProvided) {
    modelValue = options.model;
  } else if (keepExisting && existing.model) {
    modelValue = existing.model;
  } else if (triggerMode === "after_chat") {
    modelValue = DEFAULT_AFTER_CHAT_MODEL;
  } else {
    modelValue = "";
  }

  const strategyInput = {
    triggerMode,
    model: modelValue,
    idleMinutes:
      options.idleMinutes !== undefined
        ? options.idleMinutes
        : keepExisting
          ? existing.idleMinutes
          : undefined,
    maxSessions:
      options.maxSessions !== undefined
        ? options.maxSessions
        : keepExisting
          ? existing.maxSessions
          : undefined,
    reuseConversation:
      options.reuseConversation !== undefined
        ? options.reuseConversation
        : keepExisting
          ? existing.reuseConversation
          : false,
    debounceSeconds:
      options.debounceSeconds !== undefined
        ? options.debounceSeconds
        : keepExisting
          ? existing.debounceSeconds
          : undefined,
    triggerOnIdle:
      options.triggerOnIdle !== undefined
        ? options.triggerOnIdle
        : keepExisting
          ? existing.triggerOnIdle
          : undefined,
    triggerOnSwitch:
      options.triggerOnSwitch !== undefined
        ? options.triggerOnSwitch
        : keepExisting
          ? existing.triggerOnSwitch
          : undefined,
    autoArchive:
      options.autoArchive !== undefined
        ? options.autoArchive
        : keepExisting
          ? existing.autoArchive
          : undefined,
    respectQuietHours:
      options.respectQuietHours !== undefined
        ? options.respectQuietHours
        : keepExisting
          ? existing.respectQuietHours
          : undefined,
  };

  return {
    scheduleInfo: resolveScheduleConfig(scheduleInput),
    timeZone,
    strategyInput,
    preservedExistingConfig: keepExisting && !hasScheduleOverride && !hasModeOverride,
  };
}

/**
 * 在独立临时目录执行端到端自检，验证钩子、门卫脚本与脱敏流程在当前机器上可用。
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
    const gateOpenRes = spawnSync(process.execPath, [gatePath, "--force", "--dry-run"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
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

    const gateSkipRes = spawnSync(process.execPath, [gatePath, "--force", "--dry-run"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
    if (gateSkipRes.status !== 0) {
      throw new Error(`gate 跳过自检失败: ${gateSkipRes.stderr || gateSkipRes.stdout}`);
    }
    const gateSkipJson = JSON.parse(gateSkipRes.stdout);
    if (gateSkipJson.action !== "skip" || gateSkipJson.eligibleCount !== 0) {
      throw new Error(`gate 跳过返回异常: ${gateSkipRes.stdout}`);
    }

    // 模拟“每次对话后自动整理”守护：先新开对话 selftest-after-1 -> 结束一轮 -> 停手防抖等待 -> 仅切对话模式不超时 -> 切新对话立即放行
    const daemonPath = path.join(installedPluginDir, "scripts", "consolidation_daemon.mjs");
    const afterStartInput = JSON.stringify({
      conversationId: "selftest-after-1",
      workspacePaths: [installedPluginDir],
      cwd: installedPluginDir,
    });
    const afterStartRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_start_hook.mjs")],
      { cwd: installedPluginDir, env, input: afterStartInput, encoding: "utf8" }
    );
    if (afterStartRes.status !== 0) {
      throw new Error(`after_chat SessionStart 自检失败: ${afterStartRes.stderr || afterStartRes.stdout}`);
    }
    const fakeAfterTranscript = path.join(tempRoot, "fake_after_chat.jsonl");
    fs.writeFileSync(fakeAfterTranscript, `${fakeLines.join("\n")}\n`, "utf8");
    const afterStopInput = JSON.stringify({
      conversationId: "selftest-after-1",
      transcriptPath: fakeAfterTranscript,
      workspacePaths: [installedPluginDir],
      cwd: installedPluginDir,
      lastUserInput: "测试对话后自动整理",
      terminationReason: "NO_TOOL_CALL",
    });
    const afterStopRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_stop_hook.mjs")],
      { cwd: installedPluginDir, env, input: afterStopInput, encoding: "utf8" }
    );
    if (afterStopRes.status !== 0) {
      throw new Error(`after_chat Stop 自检失败: ${afterStopRes.stderr || afterStopRes.stdout}`);
    }

    const daemonWaitRes = spawnSync(
      process.execPath,
      [daemonPath, "--once", "--dry-run", "--debounce-seconds", "120", "--model", "flash_lite"],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (daemonWaitRes.status !== 0) {
      throw new Error(`daemon 防抖自检失败: ${daemonWaitRes.stderr || daemonWaitRes.stdout}`);
    }
    const daemonWaitJson = JSON.parse(daemonWaitRes.stdout);
    if (daemonWaitJson.action !== "wait" || daemonWaitJson.waitingCount !== 1) {
      throw new Error(`daemon 防抖返回异常: ${daemonWaitRes.stdout}`);
    }

    // 把上一场活跃时间回调 200 秒，先验证关闭“停手触发”时不会按超时触发，再模拟切新对话验证“切对话立即触发”
    const afterPendingFile = path.join(tempRoot, "pending", "selftest-after-1.json");
    const afterPendingMeta = JSON.parse(fs.readFileSync(afterPendingFile, "utf8"));
    afterPendingMeta.updatedAt = Date.now() / 1000 - 200;
    fs.writeFileSync(afterPendingFile, `${JSON.stringify(afterPendingMeta, null, 2)}\n`, "utf8");

    const switchOnlyWaitRes = spawnSync(
      process.execPath,
      [
        daemonPath,
        "--once",
        "--dry-run",
        "--no-trigger-on-idle",
        "--trigger-on-switch",
        "--debounce-seconds",
        "120",
        "--model",
        "flash_lite",
      ],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (switchOnlyWaitRes.status !== 0) {
      throw new Error(`daemon 仅切对话模式等待自检失败: ${switchOnlyWaitRes.stderr || switchOnlyWaitRes.stdout}`);
    }
    const switchOnlyWaitJson = JSON.parse(switchOnlyWaitRes.stdout);
    if (
      switchOnlyWaitJson.action !== "wait" ||
      !Array.isArray(switchOnlyWaitJson.waitingSessions) ||
      !switchOnlyWaitJson.waitingSessions[0] ||
      !switchOnlyWaitJson.waitingSessions[0].waitingForSwitch
    ) {
      throw new Error(`daemon 仅切对话模式误按超时触发: ${switchOnlyWaitRes.stdout}`);
    }

    const switchStartInput = JSON.stringify({
      conversationId: "selftest-after-2",
      workspacePaths: [installedPluginDir],
      cwd: installedPluginDir,
    });
    const switchStartRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_start_hook.mjs")],
      { cwd: installedPluginDir, env, input: switchStartInput, encoding: "utf8" }
    );
    if (switchStartRes.status !== 0) {
      throw new Error(`切对话 SessionStart 自检失败: ${switchStartRes.stderr || switchStartRes.stdout}`);
    }

    const daemonLaunchRes = spawnSync(
      process.execPath,
      [
        daemonPath,
        "--once",
        "--dry-run",
        "--no-trigger-on-idle",
        "--debounce-seconds",
        "120",
        "--trigger-on-switch",
        "--model",
        "flash_lite",
      ],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (daemonLaunchRes.status !== 0) {
      throw new Error(`daemon 切对话触发自检失败: ${daemonLaunchRes.stderr || daemonLaunchRes.stdout}`);
    }
    const daemonLaunchJson = JSON.parse(daemonLaunchRes.stdout);
    if (
      daemonLaunchJson.action !== "launch" ||
      !Array.isArray(daemonLaunchJson.conversationIds) ||
      daemonLaunchJson.conversationIds[0] !== "selftest-after-1" ||
      daemonLaunchJson.model !== "flash_lite"
    ) {
      throw new Error(`daemon 切对话触发返回异常: ${daemonLaunchRes.stdout}`);
    }

    const targetedPrepRes = spawnSync(
      process.execPath,
      [helperPath, "prepare", "--conversation-ids", "selftest-after-1", "--trigger", "after_chat"],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (targetedPrepRes.status !== 0) {
      throw new Error(`精准 prepare 自检失败: ${targetedPrepRes.stderr || targetedPrepRes.stdout}`);
    }
    const targetedPrepJson = JSON.parse(targetedPrepRes.stdout);
    if (targetedPrepJson.status !== "ready" || targetedPrepJson.count !== 1) {
      throw new Error(`精准 prepare 返回异常: ${targetedPrepRes.stdout}`);
    }

    const targetedCompRes = spawnSync(process.execPath, [helperPath, "complete", "--all-staged"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
    if (targetedCompRes.status !== 0) {
      throw new Error(`精准 complete 自检失败: ${targetedCompRes.stderr || targetedCompRes.stdout}`);
    }
    const historyText = fs.readFileSync(path.join(tempRoot, "history.jsonl"), "utf8");
    if (!historyText.includes('"trigger":"after_chat"')) {
      throw new Error("history.jsonl 未记录 after_chat 触发来源");
    }

    // 校验 agentapi 回执单解析：不能误抓 prompt 中的用户对话编号，必须精准提取新建后台整理会话 ID
    const userConvId = "3dafe49b-a946-495b-8bc8-2a10b3d1c43a";
    const jobConvId = "b48907f5-e528-45d4-b7cf-42c6dce41eb1";
    const sampleResponseJson = JSON.stringify({
      response: {
        newConversation: {
          prompt: `[MEMORY_CONSOLIDATION_JOB] prepare --conversation-ids ${userConvId} --trigger after_chat`,
          conversationId: jobConvId,
        },
      },
    });
    if (extractConversationIdFromOutput(sampleResponseJson, [userConvId]) !== jobConvId) {
      throw new Error("extractConversationIdFromOutput 未能正确提取 response.newConversation.conversationId");
    }
    const missingIdJson = JSON.stringify({
      response: {
        newConversation: {
          prompt: `[MEMORY_CONSOLIDATION_JOB] prepare --conversation-ids ${userConvId} --trigger after_chat`,
        },
      },
    });
    if (extractConversationIdFromOutput(missingIdJson, [userConvId]) !== "") {
      throw new Error("extractConversationIdFromOutput 在缺少 ID 字段时误抓了 prompt 中的用户对话 ID");
    }
    const plainTextOutput = `target=${userConvId} created=${jobConvId}`;
    if (extractConversationIdFromOutput(plainTextOutput, [userConvId]) !== jobConvId) {
      throw new Error("extractConversationIdFromOutput 纯文本回退未正确跳过被排除的目标对话 ID");
    }

    // 校验防膨胀能力 1：按工作区精准注入项目速览 + 其他项目单行轻量索引（不混入长字典与其他项目正文）
    const currentSlug = makeProjectSlug(installedPluginDir);
    const currentProjPath = path.join(tempRoot, "projects", `${currentSlug}.md`);
    fs.writeFileSync(
      currentProjPath,
      [
        `# 项目记忆：当前自检项目（${currentSlug}）`,
        "",
        "## 项目速览（启动自动注入）",
        "- 核心红线：SELFTEST_CURRENT_BRIEF_TOKEN",
        "",
        "## 当前状态黑板",
        "- 当前版本：v2.2.0",
        "",
        "## 长期避坑字典",
        "- 深层细节：SELFTEST_DEEP_DICT_TOKEN",
        "",
      ].join("\n"),
      "utf8"
    );
    const otherProjPath = path.join(tempRoot, "projects", "other-proj-12345678.md");
    fs.writeFileSync(
      otherProjPath,
      [
        "# 项目记忆：兄弟测试项目（other-proj-12345678）",
        "",
        "## 项目速览（启动自动注入）",
        "- 其他项目正文：SELFTEST_OTHER_BODY_TOKEN",
        "",
      ].join("\n"),
      "utf8"
    );

    const scopedStartRes = spawnSync(
      process.execPath,
      [path.join(installedPluginDir, "scripts", "session_start_hook.mjs")],
      { cwd: installedPluginDir, env, input: startInput, encoding: "utf8" }
    );
    if (scopedStartRes.status !== 0) {
      throw new Error(`按工作区注入自检失败: ${scopedStartRes.stderr || scopedStartRes.stdout}`);
    }
    const scopedInjected =
      JSON.parse(scopedStartRes.stdout).injectSteps?.[0]?.systemMessage?.systemMessage || "";
    if (
      !scopedInjected.includes("SELFTEST_CURRENT_BRIEF_TOKEN") ||
      scopedInjected.includes("SELFTEST_DEEP_DICT_TOKEN") ||
      !scopedInjected.includes("兄弟测试项目 (other-proj-12345678.md)") ||
      scopedInjected.includes("SELFTEST_OTHER_BODY_TOKEN")
    ) {
      throw new Error(`按工作区精准注入内容不符合预期: ${scopedInjected}`);
    }

    // 校验防膨胀能力 2：记忆文件超字数预算时自动亮黄牌告警
    fs.writeFileSync(path.join(tempRoot, "MEMORY.md"), `# 超长测试\n\n${"甲".repeat(3800)}\n`, "utf8");
    const budgetStatusRes = spawnSync(process.execPath, [helperPath, "status"], {
      cwd: installedPluginDir,
      env,
      encoding: "utf8",
    });
    if (budgetStatusRes.status !== 0) {
      throw new Error(`字数预算 status 自检失败: ${budgetStatusRes.stderr || budgetStatusRes.stdout}`);
    }
    const budgetStatusJson = JSON.parse(budgetStatusRes.stdout);
    if (
      !budgetStatusJson.budgets ||
      !Array.isArray(budgetStatusJson.budgets.overBudgetFiles) ||
      !budgetStatusJson.budgets.overBudgetFiles.includes("MEMORY.md") ||
      !budgetStatusJson.budgets.budgetWarning
    ) {
      throw new Error(`字数超预算未正确触发告警: ${budgetStatusRes.stdout}`);
    }

    // 校验防膨胀能力 3：过期 raw_memories 自动按月装订 + state.json 滚动修剪
    const rawDir = path.join(tempRoot, "raw_memories");
    const oldRawPath = path.join(rawDir, "2025-05-10_deadbeef.md");
    const recentRawPath = path.join(rawDir, "2026-12-23_cafebabe.md");
    fs.writeFileSync(oldRawPath, "归档提炼校验：ARCHIVED_RAW_ENTRY_TOKEN\n", "utf8");
    const oldDate = new Date("2025-05-10T12:00:00Z");
    fs.utimesSync(oldRawPath, oldDate, oldDate);
    fs.writeFileSync(recentRawPath, "近期提炼校验：RECENT_RAW_ENTRY_TOKEN\n", "utf8");

    const statePath = path.join(tempRoot, "state.json");
    const stateObj = JSON.parse(fs.readFileSync(statePath, "utf8"));
    for (let i = 0; i < 15; i += 1) {
      const fakeDate = new Date(Date.UTC(2025, 0, i + 1)).toISOString();
      stateObj.processed[`old-conv-${i}`] = {
        processedAt: fakeDate,
        transcriptSize: 100,
        transcriptMtimeMs: 1000,
        rawMemoryFile: i === 0 ? "2025-05-10_deadbeef.md" : "",
      };
    }
    fs.writeFileSync(statePath, `${JSON.stringify(stateObj, null, 2)}\n`, "utf8");

    const maintainRes = spawnSync(
      process.execPath,
      [helperPath, "maintain", "--active-days", "30", "--min-keep", "1", "--max-state", "10"],
      { cwd: installedPluginDir, env, encoding: "utf8" }
    );
    if (maintainRes.status !== 0) {
      throw new Error(`maintain 自检失败: ${maintainRes.stderr || maintainRes.stdout}`);
    }
    const maintainJson = JSON.parse(maintainRes.stdout);
    if (
      maintainJson.archivedRawCount !== 1 ||
      fs.existsSync(oldRawPath) ||
      !fs.existsSync(path.join(rawDir, "archive-2025-05.md")) ||
      maintainJson.remainingProcessedCount !== 10
    ) {
      throw new Error(`maintain 装订或状态修剪结果异常: ${maintainRes.stdout}`);
    }

    // 额外校验 MCP App 服务端能正常完成初始化握手、暴露左侧 global 入口、读取打包 HTML 并从月度归档精准读回单场笔记
    const mcpServerPath = path.join(installedPluginDir, "scripts", "mcp_app_server.mjs");
    const mcpLines = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "selftest", version: "1.0.0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://memory-anchor/app.html" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "get_raw_memory", arguments: { file: "2025-05-10_deadbeef.md" } },
      }),
    ].join("\n") + "\n";

    const mcpRes = spawnSync(process.execPath, [mcpServerPath], {
      cwd: installedPluginDir,
      env,
      input: mcpLines,
      encoding: "utf8",
      timeout: 10000,
    });
    if (mcpRes.status !== 0) {
      throw new Error(`MCP App 服务端自检失败: ${mcpRes.stderr || mcpRes.stdout}`);
    }
    const mcpResponses = String(mcpRes.stdout || "")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    const toolsResp = mcpResponses.find((r) => r.id === 2);
    const openTool =
      toolsResp &&
      toolsResp.result &&
      Array.isArray(toolsResp.result.tools) &&
      toolsResp.result.tools.find((t) => t.name === "open_memory_anchor");
    const entrypoints =
      openTool &&
      openTool._meta &&
      openTool._meta["com.google.antigravity/ui"] &&
      openTool._meta["com.google.antigravity/ui"].entrypoints;
    if (!Array.isArray(entrypoints) || !entrypoints.some((e) => e.type === "global")) {
      throw new Error("MCP App 未声明左侧栏 global 入口");
    }
    const resReadResp = mcpResponses.find((r) => r.id === 3);
    const htmlItem =
      resReadResp &&
      resReadResp.result &&
      Array.isArray(resReadResp.result.contents) &&
      resReadResp.result.contents[0];
    if (!htmlItem || htmlItem.mimeType !== "text/html;profile=mcp-app" || !htmlItem.text) {
      throw new Error("MCP App HTML 资源读取异常");
    }
    const archivedReadResp = mcpResponses.find((r) => r.id === 4);
    const archivedPayload = archivedReadResp?.result?.structuredContent;
    if (
      !archivedPayload ||
      !archivedPayload.archived ||
      archivedPayload.archiveFile !== "archive-2025-05.md" ||
      !String(archivedPayload.content || "").includes("ARCHIVED_RAW_ENTRY_TOKEN")
    ) {
      throw new Error("MCP App 未能从月度合订本精准提取单场原始提炼笔记");
    }

    return { passed: true };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function parseDeployArgs(argv) {
  const options = {
    triggerMode: "",
    debounceSeconds: undefined,
    triggerOnIdle: undefined,
    triggerOnSwitch: undefined,
    autoArchive: undefined,
    respectQuietHours: undefined,
    cron: "",
    cadence: "",
    quietHours: "",
    activeHours: "",
    model: "",
    modelProvided: false,
    idleMinutes: undefined,
    maxSessions: undefined,
    reuseConversation: undefined,
    tz: "",
    resetDefaults: false,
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
    } else if (arg === "--reset-defaults") {
      options.resetDefaults = true;
    } else if (arg === "--reuse-conversation") {
      options.reuseConversation = true;
    } else if (arg === "--no-reuse-conversation") {
      options.reuseConversation = false;
    } else if (arg === "--trigger-on-idle") {
      options.triggerOnIdle = true;
    } else if (arg === "--no-trigger-on-idle") {
      options.triggerOnIdle = false;
    } else if (arg === "--trigger-on-switch") {
      options.triggerOnSwitch = true;
    } else if (arg === "--no-trigger-on-switch") {
      options.triggerOnSwitch = false;
    } else if (arg === "--auto-archive") {
      options.autoArchive = true;
    } else if (arg === "--no-auto-archive") {
      options.autoArchive = false;
    } else if (arg === "--respect-quiet-hours") {
      options.respectQuietHours = true;
    } else if (arg === "--no-respect-quiet-hours") {
      options.respectQuietHours = false;
    } else if (arg === "--trigger-mode" && argv[i + 1] !== undefined) {
      options.triggerMode = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--debounce-seconds" && argv[i + 1] !== undefined) {
      options.debounceSeconds = Number(argv[i + 1]);
      i += 1;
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
      options.modelProvided = true;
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
  const customConfigDir = (process.env.ANTIGRAVITY_CONFIG_DIR || "").trim();
  const configDir = customConfigDir
    ? path.resolve(customConfigDir)
    : path.join(os.homedir(), ".gemini", "config");
  const installedPluginDir = path.join(configDir, "plugins", PLUGIN_NAME);
  const memoryRoot = getMemoryRoot();

  let pluginInstalled = false;
  let removedLegacySettingsSidecar = false;
  if (!options.setupAutomationOnly) {
    if (!isSameDirectory(sourcePluginRoot, installedPluginDir)) {
      copyPluginTree(sourcePluginRoot, installedPluginDir);
      pluginInstalled = true;
    }
    // v2.0.0 起可视化管理页升级为官方 MCP App（支持左侧常驻入口 + 右侧辅助栏），清理旧版 settings_panel Sidecar 避免入口重复。
    // Windows 下若旧版 settings_panel 进程正以该目录作为 cwd 运行，直接 rmdir 会触发 EPERM；
    // 先逐个删掉目录内文件（尤其是 sidecar.json，删掉后宿主立即停止发现并回收旧进程），再尽力移除空目录。
    const legacySettingsDir = path.join(installedPluginDir, "sidecars", "settings_panel");
    if (fs.existsSync(legacySettingsDir)) {
      for (const entry of fs.readdirSync(legacySettingsDir, { withFileTypes: true })) {
        const entryPath = path.join(legacySettingsDir, entry.name);
        try {
          fs.rmSync(entryPath, { recursive: true, force: true });
        } catch {
          // 忽略单个仍被占用的文件
        }
      }
      try {
        fs.rmSync(legacySettingsDir, { recursive: true, force: true });
      } catch {
        // Windows 下目录句柄待旧进程退出后即可释放，sidecar.json 已删除不影响升级结果
      }
      removedLegacySettingsSidecar = !fs.existsSync(path.join(legacySettingsDir, "sidecar.json"));
    }
  }

  ensureMemoryVaultInitialized(memoryRoot);

  let automationResult = null;
  let preservedExistingConfig = false;
  if (!options.skipAutomation) {
    const existing = parseCurrentSchedule(configDir, memoryRoot, installedPluginDir);
    const merged = mergeScheduleAndStrategy(options, existing);
    preservedExistingConfig = merged.preservedExistingConfig;
    automationResult = writeAutomationConfig(
      configDir,
      installedPluginDir,
      memoryRoot,
      merged.scheduleInfo,
      merged.timeZone,
      merged.strategyInput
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
      removedLegacySettingsSidecar,
      memoryRoot,
      preservedExistingConfig,
      automation: automationResult
        ? {
            sidecarId: CONSOLIDATOR_SIDECAR_ID,
            sidecarPath: automationResult.sidecarPath,
            triggerMode: automationResult.triggerMode,
            schedule: automationResult.scheduleString,
            scheduleSummary: automationResult.summaryLabel,
            strategy: automationResult.strategy,
            removedLegacyStandalone: automationResult.removedLegacyStandalone,
            note: "后台整理已内置于 memory-anchor 插件中（支持“每次对话后自动整理”与“按时间表定期批量整理”随时切换，不占用 Automations 列表）；启停随插件本身控制。",
          }
        : null,
      selfTest,
    },
    true
  );
}

main();
