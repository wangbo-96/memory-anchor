/**
 * Memory Anchor 零消耗待整理会话门卫脚本（Windows / macOS / Linux 通用）。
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

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureMemoryVaultInitialized,
  getMemoryRoot,
  inspectTranscriptHasWork,
  isConsolidationLocked,
  scanEligiblePendingSessions,
  writeJsonAtomic,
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

/**
 * 拼装整理任务提示词（引用当前机器上真实的绝对路径）。
 */
function buildConsolidationPrompt(memoryRoot, strategy) {
  const helperScript = path.join(PLUGIN_ROOT, "scripts", "memory_helper.mjs");
  const skillFile = path.join(PLUGIN_ROOT, "skills", "memory-consolidation", "SKILL.md");
  const globalMemoryFile = path.join(memoryRoot, "MEMORY.md");
  const summaryFile = path.join(memoryRoot, "memory_summary.md");
  const helperArg = helperScript.includes(" ") ? `"${helperScript}"` : helperScript;

  return (
    `[MEMORY_CONSOLIDATION_JOB] 请阅读技能文件 ${skillFile}，` +
    `严格按照其中的两步整理流程（Phase 1 单会话脱敏提取 + Phase 2 跨会话合并去重并刷新摘要）整理待处理会话。` +
    `步骤：1）先执行命令 node ${helperArg} prepare --idle-minutes ${strategy.idleMinutes} --max-sessions ${strategy.maxSessions}；` +
    `2）如果输出 status 为 noop 或 locked，直接汇报状态并结束；` +
    `3）如果 status 为 ready，按手册逐个完成脱敏提取、更新 ${globalMemoryFile}、相关项目记忆文件及 ${summaryFile}；` +
    `4）最后务必执行 node ${helperArg} complete --all-staged 标记完成并释放锁（若中途失败无法继续则执行 release-lock）。`
  );
}

/**
 * 直接调用 agentapi（不经过 shell，避免参数转义与 Windows .bat 找不到可执行文件问题）。
 * 优先使用调度器注入的 ANTIGRAVITY_AGENTAPI_EXE，其次回退到本机可执行文件。
 */
function invokeAgentApi(agentApiArgs) {
  const exe = (process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (exe) {
    return spawnSync(exe, ["agentapi", ...agentApiArgs], {
      env: process.env,
      encoding: "utf8",
    });
  }

  // Windows 下若环境变量未注入 ANTIGRAVITY_AGENTAPI_EXE，从 agentapi.bat 解析真实 exe 路径
  if (process.platform === "win32") {
    const whereRes = spawnSync("where.exe", ["agentapi.bat"], { encoding: "utf8" });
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
        });
      }
    }
  }

  return spawnSync("agentapi", agentApiArgs, {
    env: process.env,
    encoding: "utf8",
  });
}

/**
 * 尝试从 agentapi new-conversation 的标准输出中提取新建会话的 ID（用于复用模式）。
 */
function extractConversationIdFromOutput(stdoutText) {
  const text = String(stdoutText || "").trim();
  if (!text) {
    return "";
  }
  try {
    const parsed = JSON.parse(text);
    const id =
      parsed.conversationId ||
      parsed.conversation_id ||
      (parsed.conversation && (parsed.conversation.id || parsed.conversation.conversationId));
    if (typeof id === "string" && id.trim()) {
      return id.trim();
    }
  } catch {
    // 非 JSON 输出时回退到 UUID 匹配
  }
  const uuidMatch = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : "";
}

function getReuseStatePath(memoryRoot) {
  return path.join(memoryRoot, ".reuse_conversation.json");
}

function loadSavedReuseConversationId(memoryRoot) {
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

  const promptText = buildConsolidationPrompt(memoryRoot, strategy);

  // 3. 构造 agentapi 参数（支持新建对话与复用上次整理对话）
  const newConvArgs = ["new-conversation"];
  if (strategy.model) {
    newConvArgs.push(`--model=${strategy.model}`);
  }
  newConvArgs.push("--title=Memory Anchor 自动整理", "--", promptText);

  const savedReuseId = strategy.reuseConversation ? loadSavedReuseConversationId(memoryRoot) : "";

  if (rawOptions.dryRun) {
    const plannedArgs = savedReuseId
      ? [
          "send-message",
          "--as-user",
          ...(strategy.model ? [`--model=${strategy.model}`] : []),
          savedReuseId,
          promptText,
        ]
      : newConvArgs;
    process.stdout.write(
      `${JSON.stringify({
        action: "launch",
        eligibleCount: actionable.length,
        reuseConversation: Boolean(savedReuseId),
        agentApiArgs: plannedArgs,
      })}\n`
    );
    return;
  }

  process.stdout.write(
    `[memory-anchor gate] 检测到 ${actionable.length} 场待整理会话，正在启动后台整理。\n`
  );

  // 若开启复用且已有历史整理会话 ID，先尝试向旧会话续发；失败时自动回退为新建会话
  if (savedReuseId) {
    const sendArgs = ["send-message", "--as-user"];
    if (strategy.model) {
      sendArgs.push(`--model=${strategy.model}`);
    }
    sendArgs.push(savedReuseId, promptText);

    const sendRes = invokeAgentApi(sendArgs);
    if (sendRes.status === 0) {
      if (sendRes.stdout) {
        process.stdout.write(sendRes.stdout);
      }
      return;
    }
    process.stderr.write(
      `[memory-anchor gate] 复用旧整理会话失败，自动回退为新建会话: ${sendRes.stderr || sendRes.error?.message || ""}\n`
    );
  }

  const launchRes = invokeAgentApi(newConvArgs);
  if (launchRes.stdout) {
    process.stdout.write(launchRes.stdout);
  }
  if (launchRes.status !== 0) {
    if (launchRes.stderr) {
      process.stderr.write(launchRes.stderr);
    }
    if (launchRes.error) {
      process.stderr.write(`[memory-anchor gate] 启动 agentapi 失败: ${launchRes.error.message}\n`);
    }
    process.exit(launchRes.status || 1);
  }

  if (strategy.reuseConversation) {
    const newId = extractConversationIdFromOutput(launchRes.stdout);
    if (newId) {
      writeJsonAtomic(getReuseStatePath(memoryRoot), {
        conversationId: newId,
        updatedAtIso: new Date().toISOString(),
      });
    }
  }
}

main();
