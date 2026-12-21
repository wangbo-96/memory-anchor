/**
 * Memory Anchor 零消耗待整理会话门卫脚本（定时批量模式，Windows / macOS / Linux 通用）。
 *
 * 由 Antigravity 定时调度器（"builtin": "schedule"）直接触发：
 * 1. 先纯本地检查是否存在尚未过期的整理锁，以及是否有真正达到闲置条件的待整理会话。
 * 2. 若没有待整理会话：打印简短日志后直接以退出码 0 结束——不唤醒模型、不建空会话、零额度消耗。
 * 3. 若有待整理会话：调用 agentapi 启动（或复用）整理会话，执行标准两步脱敏整理流程。
 *
 * 命令行选项：
 *   --idle-minutes <N>       仅整理至少闲置多少分钟的会话（默认 15）
 *   --max-sessions <N>       单次最多整理多少场会话（默认 10）
 *   --model <name>           指定整理模型档位或模型 ID（可选）
 *   --reuse-conversation     复用上一次整理会话（失败时自动回退为新建）
 *   --force                  忽略闲置时间限制（测试或手动触发用）
 *   --dry-run                只检查并打印将要执行的 agentapi 参数，不真正启动会话
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SCHEDULED_JOB_TITLE,
  buildAgentApiLaunchPlan,
  buildConsolidationPrompt,
  launchConsolidationConversation,
} from "./consolidation_runner.mjs";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  inspectTranscriptHasWork,
  isConsolidationLocked,
  scanEligiblePendingSessions,
} from "./memory_core.mjs";
import {
  DEFAULT_IDLE_MINUTES,
  DEFAULT_MAX_SESSIONS,
  normalizeStrategyOptions,
} from "./schedule_config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function parseGateArgs(argv) {
  const options = {
    triggerMode: "scheduled",
    idleMinutes: DEFAULT_IDLE_MINUTES,
    maxSessions: DEFAULT_MAX_SESSIONS,
    model: "",
    reuseConversation: false,
    force: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--reuse-conversation") {
      options.reuseConversation = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--idle-minutes" && argv[i + 1] !== undefined) {
      options.idleMinutes = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-sessions" && argv[i + 1] !== undefined) {
      options.maxSessions = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--model" && argv[i + 1] !== undefined) {
      options.model = String(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length);
    }
  }

  return options;
}

function main() {
  const rawOptions = parseGateArgs(process.argv.slice(2));
  const strategy = normalizeStrategyOptions(rawOptions);
  const memoryRoot = getMemoryRoot();
  ensureMemoryVaultInitialized(memoryRoot);

  // 1. 已有整理任务在跑时直接退出，避免并发重复拉起会话
  if (isConsolidationLocked(memoryRoot)) {
    process.stdout.write("[memory-anchor gate] 检测到活跃整理锁，本次跳过启动会话。\n");
    return;
  }

  // 2. 扫描达到闲置条件的待整理会话，并确认至少存在 1 场包含真实用户对话的内容
  const candidates = scanEligiblePendingSessions(memoryRoot, {
    idleMinutes: strategy.idleMinutes,
    force: rawOptions.force,
  });

  const actionable = [];
  for (const candidate of candidates) {
    const info = inspectTranscriptHasWork(candidate.transcriptPath);
    if (info.isSelfJob || !info.hasUserTurn) {
      // 顺手清理空对话或自引用排队项，防止以后每次白扫描
      try {
        fs.unlinkSync(candidate.pendingFile);
      } catch {
        // 忽略清理异常
      }
      continue;
    }
    actionable.push(candidate);
    if (actionable.length >= strategy.maxSessions) {
      break;
    }
  }

  if (actionable.length === 0) {
    if (rawOptions.dryRun) {
      process.stdout.write(
        `${JSON.stringify({ action: "skip", eligibleCount: 0, reason: "no_eligible_sessions" })}\n`
      );
    } else {
      process.stdout.write(
        `[memory-anchor gate] 当前没有满足条件（闲置满 ${strategy.idleMinutes} 分钟）的待整理会话，跳过启动。\n`
      );
    }
    return;
  }

  const promptText = buildConsolidationPrompt(PLUGIN_ROOT, memoryRoot, {
    idleMinutes: strategy.idleMinutes,
    maxSessions: strategy.maxSessions,
    trigger: "scheduled",
  });

  if (rawOptions.dryRun) {
    const plan = buildAgentApiLaunchPlan({
      memoryRoot,
      promptText,
      model: strategy.model,
      reuseConversation: strategy.reuseConversation,
      title: SCHEDULED_JOB_TITLE,
    });
    process.stdout.write(
      `${JSON.stringify({
        action: "launch",
        eligibleCount: actionable.length,
        reuseConversation: Boolean(plan.savedReuseId),
        agentApiArgs: plan.savedReuseId ? plan.sendArgs : plan.newConvArgs,
      })}\n`
    );
    return;
  }

  process.stdout.write(
    `[memory-anchor gate] 检测到 ${actionable.length} 场待整理会话，正在启动后台整理。\n`
  );

  const launchRes = launchConsolidationConversation({
    memoryRoot,
    promptText,
    model: strategy.model,
    reuseConversation: strategy.reuseConversation,
    title: SCHEDULED_JOB_TITLE,
    logPrefix: "[memory-anchor gate]",
  });

  if (launchRes.stdout) {
    process.stdout.write(launchRes.stdout);
  }
  if (!launchRes.ok) {
    if (launchRes.stderr) {
      process.stderr.write(launchRes.stderr);
    }
    if (launchRes.error) {
      process.stderr.write(`[memory-anchor gate] 启动 agentapi 失败: ${launchRes.error.message}\n`);
    }
    process.exit(launchRes.status || 1);
  }
}

main();
