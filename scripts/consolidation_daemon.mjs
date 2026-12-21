/**
 * Memory Anchor 对话后自动整理常驻守护脚本（纯 Node.js 标准库，零第三方依赖）。
 *
 * 作为插件内置 Sidecar（memory-anchor/consolidator）在后台低开销常驻运行：
 * 1. 监听 ~/.gemini/memories/pending/ 队列目录（辅以 5 秒保底心跳，避免个别系统漏报 fs.watch 事件）。
 * 2. 平时无待整理对话时零模型消耗、不新建任何会话。
 * 3. 智能判断单场对话是否已经结束：
 *    - 同一场对话持续续聊时自动重置倒计时，避免每轮回复都重复整理；
 *    - 停手达到用户设定的等待时间（默认 120 秒），或用户新开/切换到其他对话时（可选，默认开启），
 *      再额外核实该对话不处于 RUN_STATE_RUNNING 后，立即调用用户选定的轻快模型（默认 flash_lite）精准整理该场对话。
 * 4. 若开启 --auto-archive，会在整理会话运行完毕且锁释放后自动归档隐藏，保持左侧对话列表清爽。
 *
 * 命令行选项：
 *   --debounce-seconds <N>   停手多少秒后自动整理（15-3600，默认 120）
 *   --model <name>           指定整理模型档位或模型 ID（默认 flash_lite）
 *   --max-sessions <N>       单次最多合并整理多少场已就绪会话（默认 10）
 *   --trigger-on-idle        开启停手超时自动整理（默认开启）
 *   --no-trigger-on-idle     关闭停手超时触发，仅按切换对话触发
 *   --trigger-on-switch      切到新对话时立即整理上一场（默认开启）
 *   --no-trigger-on-switch   关闭切对话立即触发，仅按停手等待时间触发
 *   --auto-archive           整理完成后自动归档后台整理会话（默认开启；与复用模式互斥）
 *   --no-auto-archive        保留后台整理会话，不自动归档
 *   --reuse-conversation     复用同一个整理会话（不自动归档）
 *   --quiet-hours <H1-H2>    可选夜间暂停时段（例如 21-8；未传或 off 表示全天响应）
 *   --tz <IANA>              用于判断夜间暂停时段的时区（默认本机时区）
 *   --once                   仅执行一轮扫描判定后退出（用于自动化测试）
 *   --dry-run                仅输出判定结果 JSON，不真正启动整理会话
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AFTER_CHAT_JOB_TITLE,
  CONSOLIDATION_TITLE_PREFIX,
  archiveConversation,
  buildAgentApiLaunchPlan,
  buildConsolidationPrompt,
  getConversationInfo,
  launchConsolidationConversation,
} from "./consolidation_runner.mjs";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  inspectTranscriptHasWork,
  isConsolidationLocked,
  scanEligiblePendingSessions,
  writeJsonAtomic,
} from "./memory_core.mjs";
import {
  DEFAULT_AFTER_CHAT_MODEL,
  DEFAULT_AUTO_ARCHIVE,
  DEFAULT_DEBOUNCE_SECONDS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_TRIGGER_ON_IDLE,
  DEFAULT_TRIGGER_ON_SWITCH,
  detectLocalTimezone,
  formatDebounceLabel,
  normalizeStrategyOptions,
} from "./schedule_config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

// 守护心跳间隔（5 秒）与文件变更合并防抖（400 毫秒）
const POLL_INTERVAL_MS = 5000;
const WATCH_SETTLE_MS = 400;
// 整理会话刚创建后至少等 15 秒再判定是否已结束，避免尚未进入 RUNNING 状态就被误判完成
const JOB_MIN_SETTLE_MS = 15 * 1000;
// 单个整理会话最长跟踪 12 分钟，防止异常挂起永久阻塞后续排队
const JOB_MAX_TRACK_MS = 12 * 60 * 1000;
// 刚拉起整理会话后的短窗口，忽略整理会话自身触发 SessionStart 写入的活跃会话标记
const SELF_START_GUARD_MS = 15 * 1000;
// 启动 agentapi 失败时的退避冷却时间，防止死循环刷错误日志
const FAILURE_COOLDOWN_MS = 60 * 1000;
// 切到新对话时，上一场至少已静默 3 秒再放行，规避同一时刻的竞态写入
const SWITCH_MIN_GAP_SEC = 3;

function parseQuietWindow(quietHoursText) {
  const raw = String(quietHoursText || "").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "none" || raw === "false") {
    return null;
  }
  const match = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!match) {
    return null;
  }
  let start = Number(match[1]);
  let end = Number(match[2]);
  if (start === 24) {
    start = 0;
  }
  if (end === 24) {
    end = 0;
  }
  if (start < 0 || start > 23 || end < 0 || end > 23 || start === end) {
    return null;
  }
  return { start, end };
}

function getCurrentHourInTimezone(timeZone) {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(new Date());
    const hourPart = parts.find((p) => p.type === "hour");
    const hour = Number(hourPart && hourPart.value);
    if (Number.isInteger(hour)) {
      return hour === 24 ? 0 : hour;
    }
  } catch {
    // 非法时区时退回系统本地小时
  }
  return new Date().getHours();
}

function isInQuietHours(quietWindow, timeZone) {
  if (!quietWindow) {
    return false;
  }
  const hour = getCurrentHourInTimezone(timeZone);
  if (quietWindow.start < quietWindow.end) {
    return hour >= quietWindow.start && hour < quietWindow.end;
  }
  return hour >= quietWindow.start || hour < quietWindow.end;
}

function parseDaemonArgs(argv) {
  const raw = {
    triggerMode: "after_chat",
    debounceSeconds: DEFAULT_DEBOUNCE_SECONDS,
    maxSessions: DEFAULT_MAX_SESSIONS,
    model: DEFAULT_AFTER_CHAT_MODEL,
    triggerOnIdle: DEFAULT_TRIGGER_ON_IDLE,
    triggerOnSwitch: DEFAULT_TRIGGER_ON_SWITCH,
    autoArchive: DEFAULT_AUTO_ARCHIVE,
    reuseConversation: false,
    quietHours: "",
    timeZone: detectLocalTimezone(),
    once: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--trigger-on-idle") {
      raw.triggerOnIdle = true;
    } else if (arg === "--no-trigger-on-idle") {
      raw.triggerOnIdle = false;
    } else if (arg === "--trigger-on-switch") {
      raw.triggerOnSwitch = true;
    } else if (arg === "--no-trigger-on-switch") {
      raw.triggerOnSwitch = false;
    } else if (arg === "--auto-archive") {
      raw.autoArchive = true;
    } else if (arg === "--no-auto-archive") {
      raw.autoArchive = false;
    } else if (arg === "--reuse-conversation") {
      raw.reuseConversation = true;
    } else if (arg === "--once") {
      raw.once = true;
    } else if (arg === "--dry-run") {
      raw.dryRun = true;
    } else if (arg === "--debounce-seconds" && argv[i + 1] !== undefined) {
      raw.debounceSeconds = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-sessions" && argv[i + 1] !== undefined) {
      raw.maxSessions = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--model" && argv[i + 1] !== undefined) {
      raw.model = String(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--model=")) {
      raw.model = arg.slice("--model=".length);
    } else if (arg === "--quiet-hours" && argv[i + 1] !== undefined) {
      raw.quietHours = String(argv[i + 1]);
      i += 1;
    } else if (arg === "--tz" && argv[i + 1] !== undefined) {
      raw.timeZone = String(argv[i + 1]).trim() || raw.timeZone;
      i += 1;
    }
  }

  const strategy = normalizeStrategyOptions(raw);
  return {
    ...strategy,
    quietWindow: parseQuietWindow(raw.quietHours),
    quietHoursText: raw.quietHours,
    timeZone: raw.timeZone,
    once: raw.once,
    dryRun: raw.dryRun,
  };
}

function logInfo(message) {
  const ts = new Date().toISOString();
  process.stdout.write(`[memory-anchor daemon ${ts}] ${message}\n`);
}

function logError(message) {
  const ts = new Date().toISOString();
  process.stderr.write(`[memory-anchor daemon ${ts}] ${message}\n`);
}

/**
 * 读取 SessionStart 钩子写下的最新活跃会话指针（供判断用户是否新开了对话）。
 */
function readActiveSessionPointer(memoryRoot) {
  const filePath = path.join(memoryRoot, ".active_session.json");
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed.conversationId === "string" && parsed.conversationId.trim()) {
      return {
        conversationId: parsed.conversationId.trim(),
        startedAtMs: Number(parsed.startedAtMs || 0),
      };
    }
  } catch {
    // 忽略损坏指针
  }
  return null;
}

function writeDaemonStatus(memoryRoot, payload) {
  try {
    writeJsonAtomic(path.join(memoryRoot, ".daemon_status.json"), payload);
  } catch {
    // 状态文件写入失败不影响主流程
  }
}

async function runDaemon() {
  const config = parseDaemonArgs(process.argv.slice(2));
  const memoryRoot = getMemoryRoot();
  ensureMemoryVaultInitialized(memoryRoot);

  const startedAtIso = new Date().toISOString();
  const knownJobIds = new Set();
  let activeJob = null;
  let lastLaunchAtMs = 0;
  let lastTriggeredAtIso = "";
  let retryCooldownUntilMs = 0;
  let tickInFlight = false;
  let pendingRescan = false;
  let watchTimer = null;
  let pollTimer = null;
  let watchers = [];
  let shuttingDown = false;

  const modelLabel = config.model || "默认（flash）";
  const debounceLabel = formatDebounceLabel(config.debounceSeconds);

  function persistStatus(extra = {}) {
    if (config.dryRun) {
      return;
    }
    writeDaemonStatus(memoryRoot, {
      running: !shuttingDown,
      pid: process.pid,
      startedAtIso,
      updatedAtIso: new Date().toISOString(),
      mode: "after_chat",
      model: config.model,
      debounceSeconds: config.debounceSeconds,
      triggerOnIdle: config.triggerOnIdle,
      triggerOnSwitch: config.triggerOnSwitch,
      autoArchive: config.autoArchive,
      reuseConversation: config.reuseConversation,
      quietHours: config.quietHoursText || "",
      timeZone: config.timeZone,
      activeJobId: activeJob ? activeJob.conversationId : "",
      lastTriggeredAtIso,
      waitingSessions: extra.waitingSessions || [],
      pausedByQuietHours: Boolean(extra.pausedByQuietHours),
    });
  }

  /**
   * 检查正在后台运行的整理会话是否已结束；结束后按配置自动归档。
   */
  async function checkActiveJobStatus() {
    if (!activeJob) {
      return false;
    }

    const nowMs = Date.now();
    const ageMs = nowMs - activeJob.startedAtMs;

    // 刚启动的前 15 秒给语言服务器和模型一点缓冲，避免尚未进入 RUNNING 就误判结束
    if (ageMs < JOB_MIN_SETTLE_MS) {
      return true;
    }

    const locked = isConsolidationLocked(memoryRoot);
    let finished = false;
    let finishReason = "";

    if (ageMs >= JOB_MAX_TRACK_MS) {
      finished = true;
      finishReason = "超过最大跟踪时长";
    } else if (!locked) {
      if (activeJob.conversationId) {
        const info = await getConversationInfo(activeJob.conversationId);
        const runState = String((info && info.state && info.state.runState) || "");
        if (!info || (runState && runState !== "RUN_STATE_RUNNING")) {
          finished = true;
          finishReason = runState || "已空闲";
        }
      } else {
        finished = true;
        finishReason = "锁已释放";
      }
    }

    if (!finished) {
      return true;
    }

    const finishedJob = activeJob;
    activeJob = null;

    if (config.autoArchive && !config.reuseConversation && finishedJob.conversationId) {
      const archived = await archiveConversation(finishedJob.conversationId, {
        excludeIds: finishedJob.targetIds,
        requireConsolidationTitle: true,
      });
      const shortId = finishedJob.conversationId.slice(0, 8);
      if (archived) {
        logInfo(`后台整理会话 ${shortId} 已结束（${finishReason}），并已自动归档隐藏。`);
      } else {
        logInfo(`后台整理会话 ${shortId} 已结束（${finishReason}），自动归档跳过或未通过安全校验。`);
      }
    } else if (finishedJob.conversationId) {
      logInfo(`后台整理会话 ${finishedJob.conversationId.slice(0, 8)} 已结束（${finishReason}）。`);
    }

    return false;
  }

  /**
   * 过滤出真正由用户开启的最新活跃会话（排除后台整理任务自身触发的 SessionStart）。
   */
  async function resolveValidUserActiveSession() {
    const pointer = readActiveSessionPointer(memoryRoot);
    if (!pointer) {
      return null;
    }
    if (knownJobIds.has(pointer.conversationId)) {
      return null;
    }
    if (lastLaunchAtMs > 0 && Math.abs(pointer.startedAtMs - lastLaunchAtMs) < SELF_START_GUARD_MS) {
      // 处于刚发起整理会话的短窗口内，再通过标题二次核验，避免把整理会话错当成用户新对话
      const info = await getConversationInfo(pointer.conversationId);
      const title = String((info && info.annotations && info.annotations.title) || "");
      if (!info || title.startsWith(CONSOLIDATION_TITLE_PREFIX)) {
        if (title.startsWith(CONSOLIDATION_TITLE_PREFIX)) {
          knownJobIds.add(pointer.conversationId);
        }
        return null;
      }
    }
    return pointer;
  }

  /**
   * 执行单次扫描与触发判定。
   */
  async function evaluateQueue() {
    const stillRunningJob = await checkActiveJobStatus();
    if (stillRunningJob) {
      persistStatus();
      return { action: "busy", reason: "active_job_running" };
    }

    const nowMs = Date.now();
    const nowSec = nowMs / 1000;

    if (isInQuietHours(config.quietWindow, config.timeZone)) {
      persistStatus({ pausedByQuietHours: true });
      return { action: "skip", reason: "quiet_hours" };
    }

    if (isConsolidationLocked(memoryRoot)) {
      persistStatus();
      return { action: "skip", reason: "locked" };
    }

    if (nowMs < retryCooldownUntilMs) {
      persistStatus();
      return { action: "skip", reason: "retry_cooldown" };
    }

    // 扫描全部有新变化的待整理会话（防抖判定交由下方精准控制）
    const rawCandidates = scanEligiblePendingSessions(memoryRoot, {
      idleMinutes: 0,
      force: true,
    });

    const validCandidates = [];
    for (const candidate of rawCandidates) {
      const info = inspectTranscriptHasWork(candidate.transcriptPath);
      if (info.isSelfJob || !info.hasUserTurn) {
        try {
          fs.unlinkSync(candidate.pendingFile);
        } catch {
          // 忽略清理异常
        }
        continue;
      }
      validCandidates.push(candidate);
    }

    if (validCandidates.length === 0) {
      persistStatus({ waitingSessions: [] });
      return { action: "skip", eligibleCount: 0, reason: "no_pending_sessions" };
    }

    // 找出队列中最新活跃的一场普通对话（若有另一场更新的普通对话，说明旧对话已被切走）
    let newestPending = validCandidates[0];
    for (const item of validCandidates) {
      if (item.updatedAt > newestPending.updatedAt) {
        newestPending = item;
      }
    }

    const userActivePointer = config.triggerOnSwitch ? await resolveValidUserActiveSession() : null;

    const readyCandidates = [];
    const waitingSessions = [];

    for (const candidate of validCandidates) {
      const convId = String(candidate.meta.conversationId || "").trim();
      const elapsedSec = Math.max(0, Math.floor(nowSec - candidate.updatedAt));
      let triggerReason = "";

      if (config.triggerOnIdle && elapsedSec >= config.debounceSeconds) {
        triggerReason = `停手已满 ${debounceLabel}`;
      } else if (config.triggerOnSwitch) {
        const switchedToOtherPending =
          newestPending &&
          String(newestPending.meta.conversationId || "").trim() !== convId &&
          newestPending.updatedAt > candidate.updatedAt + 1;
        const switchedToNewSession =
          userActivePointer &&
          userActivePointer.conversationId !== convId &&
          userActivePointer.startedAtMs / 1000 > candidate.updatedAt &&
          elapsedSec >= SWITCH_MIN_GAP_SEC;

        if (switchedToOtherPending || switchedToNewSession) {
          triggerReason = "检测到已切换到新对话";
        }
      }

      if (!triggerReason) {
        waitingSessions.push({
          conversationId: convId,
          remainingSeconds: config.triggerOnIdle
            ? Math.max(1, config.debounceSeconds - elapsedSec)
            : null,
          waitingForSwitch: !config.triggerOnIdle,
        });
        continue;
      }

      // 触发前最后核实一次原对话实时运行态：若用户开了多窗口且这场仍在运行中，则暂缓整理
      if (!config.dryRun) {
        const convInfo = await getConversationInfo(convId);
        const runState = String((convInfo && convInfo.state && convInfo.state.runState) || "");
        if (runState === "RUN_STATE_RUNNING") {
          waitingSessions.push({
            conversationId: convId,
            remainingSeconds: config.triggerOnIdle ? config.debounceSeconds : null,
            waitingForSwitch: !config.triggerOnIdle,
            running: true,
          });
          continue;
        }
      }

      readyCandidates.push({ candidate, convId, triggerReason });
      if (readyCandidates.length >= config.maxSessions) {
        break;
      }
    }

    if (readyCandidates.length === 0) {
      persistStatus({ waitingSessions });
      return {
        action: "wait",
        waitingCount: waitingSessions.length,
        waitingSessions,
        reason: "debouncing",
      };
    }

    const targetIds = readyCandidates.map((item) => item.convId);
    const promptText = buildConsolidationPrompt(PLUGIN_ROOT, memoryRoot, {
      conversationIds: targetIds,
      maxSessions: config.maxSessions,
      trigger: "after_chat",
    });

    if (config.dryRun) {
      const plan = buildAgentApiLaunchPlan({
        memoryRoot,
        promptText,
        model: config.model,
        reuseConversation: config.reuseConversation,
        title: AFTER_CHAT_JOB_TITLE,
      });
      return {
        action: "launch",
        eligibleCount: targetIds.length,
        conversationIds: targetIds,
        reasons: readyCandidates.map((item) => item.triggerReason),
        model: config.model,
        autoArchive: config.autoArchive,
        reuseConversation: Boolean(plan.savedReuseId),
        agentApiArgs: plan.savedReuseId ? plan.sendArgs : plan.newConvArgs,
      };
    }

    const reasonSummary = readyCandidates
      .map((item) => `${item.convId.slice(0, 8)}（${item.triggerReason}）`)
      .join("、");
    logInfo(`准备用模型 ${modelLabel} 整理 ${targetIds.length} 场对话：${reasonSummary}`);

    lastLaunchAtMs = Date.now();
    const launchRes = launchConsolidationConversation({
      memoryRoot,
      promptText,
      model: config.model,
      reuseConversation: config.reuseConversation,
      title: AFTER_CHAT_JOB_TITLE,
      excludeIds: targetIds,
      logPrefix: "[memory-anchor daemon]",
    });

    if (!launchRes.ok) {
      retryCooldownUntilMs = Date.now() + FAILURE_COOLDOWN_MS;
      logError(
        `启动轻快模型整理失败，将在 60 秒后重试: ${launchRes.stderr || launchRes.error?.message || "未知错误"}`
      );
      persistStatus({ waitingSessions });
      return { action: "error", reason: "launch_failed" };
    }

    lastTriggeredAtIso = new Date().toISOString();
    if (launchRes.conversationId) {
      knownJobIds.add(launchRes.conversationId);
      // 防止常驻进程长时间运行后 Set 无限增长
      if (knownJobIds.size > 200) {
        const firstKey = knownJobIds.values().next().value;
        knownJobIds.delete(firstKey);
      }
    }

    activeJob = {
      conversationId: launchRes.conversationId,
      startedAtMs: Date.now(),
      targetIds,
    };

    const jobTag = launchRes.conversationId ? launchRes.conversationId.slice(0, 8) : "已提交";
    logInfo(
      `已启动后台整理会话 ${jobTag}（模型：${modelLabel}${launchRes.reused ? "，复用会话" : ""}）。`
    );
    persistStatus({ waitingSessions });
    return {
      action: "launched",
      jobConversationId: launchRes.conversationId,
      targetIds,
    };
  }

  async function safeTick() {
    if (shuttingDown) {
      return null;
    }
    if (tickInFlight) {
      pendingRescan = true;
      return null;
    }
    tickInFlight = true;
    try {
      return await evaluateQueue();
    } catch (error) {
      logError(`巡检队列异常: ${error.message}`);
      return null;
    } finally {
      tickInFlight = false;
      if (pendingRescan && !shuttingDown && !config.once) {
        pendingRescan = false;
        setTimeout(safeTick, 200);
      }
    }
  }

  function scheduleWatchTick() {
    if (shuttingDown) {
      return;
    }
    if (watchTimer) {
      clearTimeout(watchTimer);
    }
    watchTimer = setTimeout(() => {
      watchTimer = null;
      safeTick();
    }, WATCH_SETTLE_MS);
  }

  // 单次模式（测试 / dry-run）：跑完一轮即打印结果并退出
  if (config.once || config.dryRun) {
    const result = await evaluateQueue();
    if (config.dryRun) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
    return;
  }

  const idleDesc = config.triggerOnIdle ? `开启（${debounceLabel}）` : "关闭";
  const switchDesc = config.triggerOnSwitch ? "开启" : "关闭";
  const cleanupDesc = config.reuseConversation
    ? "复用同一整理会话"
    : config.autoArchive
      ? "完成后自动归档"
      : "新建并保留";
  const quietDesc = config.quietWindow ? `，夜间暂停=${config.quietHoursText}` : "";
  logInfo(
    `对话后自动整理守护已启动：模型=${modelLabel}，停手触发=${idleDesc}，切对话立即整理=${switchDesc}，后台会话=${cleanupDesc}${quietDesc}`
  );
  persistStatus({ waitingSessions: [] });

  // 监听 pending/ 目录和记忆根目录（捕获 .active_session.json 变化）
  const watchTargets = [path.join(memoryRoot, "pending"), memoryRoot];
  for (const targetDir of watchTargets) {
    try {
      const watcher = fs.watch(targetDir, { persistent: true }, () => {
        scheduleWatchTick();
      });
      watcher.on("error", () => {
        // 某些文件系统下 watch 偶发异常时由 5 秒保底心跳接管
      });
      watchers.push(watcher);
    } catch {
      // 忽略 watch 初始化失败，保底心跳依然工作
    }
  }

  pollTimer = setInterval(() => {
    safeTick();
  }, POLL_INTERVAL_MS);

  // 启动后立刻检查一次是否有之前积压的待整理会话
  await safeTick();

  function shutdown(signalName) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo(`收到退出信号（${signalName}），Shutting down cleanly.`);
    if (watchTimer) {
      clearTimeout(watchTimer);
    }
    if (pollTimer) {
      clearInterval(pollTimer);
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // 忽略关闭异常
      }
    }
    persistStatus({ waitingSessions: [] });
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

runDaemon().catch((error) => {
  logError(`守护进程启动失败: ${error.message}`);
  process.exit(1);
});
