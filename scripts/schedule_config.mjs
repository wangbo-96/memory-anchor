/**
 * memory-anchor 定时整理排期、模型与策略共用模块（纯 Node.js 标准库，零依赖）。
 *
 * 供命令行部署脚本（deploy.mjs）和图形化设置侧边栏（settings_panel/main.mjs）共用，
 * 保证两处对频率、夜间免打扰、模型档位、整理参数与 sidecar.json 读写的行为完全一致。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMemoryRoot, writeJsonAtomic } from "./memory_core.mjs";

export const PLUGIN_NAME = "memory-anchor";
// 合并进插件内部后的 sidecar ID（不再占用全局 Automations 独立列表）
export const CONSOLIDATOR_SIDECAR_ID = `${PLUGIN_NAME}/consolidator`;
export const LEGACY_STANDALONE_SIDECAR_ID = "memory-anchor-consolidator";
export const DEFAULT_QUIET_HOURS = "21-8";
export const DEFAULT_IDLE_MINUTES = 15;
export const DEFAULT_MAX_SESSIONS = 10;

// 允许的模型预设档位（空字符串表示遵循 Antigravity 默认 flash 档）
const PRESET_MODELS = new Set(["", "default", "flash_lite", "flash", "pro"]);

/**
 * 检测本机 IANA 时区，无法识别时回退为 UTC。
 */
export function detectLocalTimezone() {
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
 * 返回插件内置定时整理任务 sidecar.json 的标准路径。
 */
export function getConsolidatorSidecarPath(configDir, installedPluginDir) {
  if (installedPluginDir) {
    return path.join(installedPluginDir, "sidecars", "consolidator", "sidecar.json");
  }
  const baseDir = configDir || path.join(os.homedir(), ".gemini", "config");
  return path.join(baseDir, "plugins", PLUGIN_NAME, "sidecars", "consolidator", "sidecar.json");
}

/**
 * 返回旧版独立 Automations 目录路径（用于从旧版本无损迁移并自动清理）。
 */
export function getLegacyStandaloneSidecarDir(configDir) {
  const baseDir = configDir || path.join(os.homedir(), ".gemini", "config");
  return path.join(baseDir, "sidecars", LEGACY_STANDALONE_SIDECAR_ID);
}

/**
 * 返回侧边栏 UI 辅助提示文件路径（仅保存频率/免打扰 UI 偏好，sidecar.json 始终为唯一权威配置）。
 */
function getScheduleUiMetaPath(memoryRoot) {
  const root = memoryRoot || getMemoryRoot();
  return path.join(root, ".schedule_ui.json");
}

/**
 * 把升序排列的小时数组（0-23）压缩为标准 cron 小时字段，例如 [8..20] -> "8-20"。
 */
export function formatCronHours(hours) {
  if (!Array.isArray(hours) || hours.length === 0) {
    throw new Error("可用运行小时为空，请检查免打扰或运行时段参数");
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
 * 根据免打扰起止小时 [start, end) 返回允许运行的小时数组（0-23）。
 */
function computeActiveHourList(quietHoursText) {
  const raw = String(quietHoursText || "").trim().toLowerCase();
  if (raw === "off" || raw === "none" || raw === "false") {
    return {
      quietEnabled: false,
      quietStart: 21,
      quietEnd: 8,
      activeHours: Array.from({ length: 24 }, (_, idx) => idx),
    };
  }

  const match = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!match) {
    throw new Error(`免打扰时段格式无效: "${quietHoursText}"，示例：21-8 或 23-8 或 off`);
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
    throw new Error(`免打扰小时必须在 0-24 之间: "${quietHoursText}"`);
  }
  if (start === end) {
    throw new Error(`免打扰起止小时不能相同: "${quietHoursText}"（若需全天运行请关闭免打扰或传 off）`);
  }

  const activeHours = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const isQuiet = start < end ? hour >= start && hour < end : hour >= start || hour < end;
    if (!isQuiet) {
      activeHours.push(hour);
    }
  }

  return {
    quietEnabled: true,
    quietStart: start,
    quietEnd: end,
    activeHours,
  };
}

/**
 * 将免打扰时段换算为每小时整点 cron 小时字段。
 */
export function buildCronHoursFromQuietHours(quietHoursText) {
  const info = computeActiveHourList(quietHoursText);
  if (!info.quietEnabled) {
    return { cronHours: "*", summaryLabel: "全天每小时整点运行（无夜间免打扰）" };
  }

  const cronHours = formatCronHours(info.activeHours);
  const startLabel = String(info.quietStart).padStart(2, "0") + ":00";
  const endLabel = String(info.quietEnd).padStart(2, "0") + ":00";
  return {
    cronHours,
    summaryLabel: `${startLabel}-${endLabel} 夜间休息（仅在小时段 ${cronHours} 整点运行）`,
  };
}

/**
 * 校验并规范化用户直接传入的允许运行小时段（如 "8-20"、"9-12,14-21" 或 "*"）。
 */
export function normalizeActiveHours(activeHoursText) {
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
        throw new Error(`运行时段范围无效: "${piece}"，应为 0-23 且起始不大于结束`);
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
        throw new Error(`运行时段小时超出 0-23: "${piece}"`);
      }
      hourSet.add(hour);
      continue;
    }

    throw new Error(`运行时段格式无效: "${activeHoursText}"，示例：8-20 或 9-12,14-20`);
  }

  const sortedHours = Array.from(hourSet).sort((a, b) => a - b);
  const cronHours = formatCronHours(sortedHours);
  return {
    cronHours,
    summaryLabel: `仅在小时段 ${cronHours} 整点运行`,
  };
}

/**
 * 校验 5 段标准 cron 表达式（不含前缀时区）。
 */
export function validateCronExpression(cronText) {
  const cleaned = String(cronText || "").trim();
  if (!cleaned) {
    throw new Error("cron 表达式不能为空");
  }
  const fields = cleaned.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron 表达式必须是 5 段（分 时 日 月 周），当前为 ${fields.length} 段`);
  }
  for (const field of fields) {
    if (!/^[0-9*,/-]+$/.test(field)) {
      throw new Error(`cron 字段包含不支持的字符: "${field}"`);
    }
  }
  return fields.join(" ");
}

/**
 * 校验模型参数，返回标准化后的模型值（空字符串代表使用默认档位）。
 */
export function normalizeModelOption(rawModel) {
  const value = String(rawModel || "").trim();
  if (!value || value === "default") {
    return "";
  }
  if (PRESET_MODELS.has(value)) {
    return value;
  }
  if (!/^[A-Za-z0-9._\-:]+$/.test(value)) {
    throw new Error(`模型名称包含非法字符: "${value}"`);
  }
  return value;
}

/**
 * 校验整理策略参数（闲置分钟数、单批会话上限、是否复用对话）。
 */
export function normalizeStrategyOptions(rawOptions) {
  const idleMinutes =
    rawOptions.idleMinutes === undefined || rawOptions.idleMinutes === ""
      ? DEFAULT_IDLE_MINUTES
      : Number(rawOptions.idleMinutes);
  if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > 1440) {
    throw new Error("闲置等待时间必须是 0-1440 之间的整数（单位：分钟）");
  }

  const maxSessions =
    rawOptions.maxSessions === undefined || rawOptions.maxSessions === ""
      ? DEFAULT_MAX_SESSIONS
      : Number(rawOptions.maxSessions);
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 50) {
    throw new Error("单次最多整理会话数必须是 1-50 之间的整数");
  }

  const reuseConversation = Boolean(rawOptions.reuseConversation);
  const model = normalizeModelOption(rawOptions.model);
  return { idleMinutes, maxSessions, reuseConversation, model };
}

/**
 * 根据选项计算最终 cron 表达式、人类可读说明与 UI 还原元数据。
 * 支持频率：hourly（默认）、every_2h、every_4h、daily、custom；
 * CLI 直接传 --cron 或 --active-hours 时同样兼容。
 */
export function resolveScheduleConfig(options) {
  if (options.cron) {
    const trimmed = String(options.cron).trim();
    const withoutPrefix = trimmed.replace(/^(?:CRON_TZ|TZ)=\S+\s+/, "");
    validateCronExpression(withoutPrefix);
    return {
      cronExpr: trimmed,
      summaryLabel: `自定义 cron（${withoutPrefix}）`,
      uiMeta: { cadence: "custom" },
    };
  }

  if (options.activeHours) {
    const resolved = normalizeActiveHours(options.activeHours);
    return {
      cronExpr: `0 ${resolved.cronHours} * * *`,
      summaryLabel: resolved.summaryLabel,
      uiMeta: { cadence: "hourly" },
    };
  }

  const cadence = String(options.cadence || "hourly").trim().toLowerCase();

  if (cadence === "daily") {
    const dailyHour = options.dailyHour === undefined ? 20 : Number(options.dailyHour);
    const dailyMinute = options.dailyMinute === undefined ? 0 : Number(options.dailyMinute);
    if (!Number.isInteger(dailyHour) || dailyHour < 0 || dailyHour > 23) {
      throw new Error("每日运行小时必须是 0-23 的整数");
    }
    if (!Number.isInteger(dailyMinute) || dailyMinute < 0 || dailyMinute > 59) {
      throw new Error("每日运行分钟必须是 0-59 的整数");
    }
    const hh = String(dailyHour).padStart(2, "0");
    const mm = String(dailyMinute).padStart(2, "0");
    return {
      cronExpr: `${dailyMinute} ${dailyHour} * * *`,
      summaryLabel: `每天 ${hh}:${mm} 运行一次`,
      uiMeta: { cadence: "daily", dailyHour, dailyMinute },
    };
  }

  const quietSpec = options.quietHours || DEFAULT_QUIET_HOURS;
  const quietInfo = computeActiveHourList(quietSpec);

  let step = 1;
  let stepLabel = "每小时";
  if (cadence === "every_2h") {
    step = 2;
    stepLabel = "每 2 小时";
  } else if (cadence === "every_4h") {
    step = 4;
    stepLabel = "每 4 小时";
  } else if (cadence !== "hourly") {
    throw new Error(`不支持的运行频率: "${cadence}"`);
  }

  let cronHours = "*";
  if (!quietInfo.quietEnabled) {
    cronHours = step === 1 ? "*" : `*/${step}`;
  } else {
    const steppedHours = [];
    for (let i = 0; i < quietInfo.activeHours.length; i += step) {
      steppedHours.push(quietInfo.activeHours[i]);
    }
    cronHours = step === 1 ? formatCronHours(steppedHours) : steppedHours.join(",");
  }

  const startLabel = String(quietInfo.quietStart).padStart(2, "0") + ":00";
  const endLabel = String(quietInfo.quietEnd).padStart(2, "0") + ":00";
  const summaryLabel = quietInfo.quietEnabled
    ? `${startLabel}-${endLabel} 夜间休息，白天${stepLabel}整点运行（小时段 ${cronHours}）`
    : `全天${stepLabel}整点运行（无夜间免打扰）`;

  return {
    cronExpr: `0 ${cronHours} * * *`,
    summaryLabel,
    uiMeta: {
      cadence,
      quietEnabled: quietInfo.quietEnabled,
      quietStart: quietInfo.quietStart,
      quietEnd: quietInfo.quietEnd,
    },
  };
}

/**
 * 解析 cron 小时字段为 0-23 的运行小时数组，便于界面绘制 24 小时预览条。
 */
function expandCronHourField(hourField) {
  const raw = String(hourField || "").trim();
  if (raw === "*") {
    return Array.from({ length: 24 }, (_, idx) => idx);
  }
  const stepAllMatch = raw.match(/^\*\/(\d+)$/);
  if (stepAllMatch) {
    const step = Number(stepAllMatch[1]);
    if (step > 0) {
      const list = [];
      for (let h = 0; h < 24; h += step) {
        list.push(h);
      }
      return list;
    }
  }

  const set = new Set();
  for (const piece of raw.split(",")) {
    const trimmed = piece.trim();
    const rangeStep = trimmed.match(/^(\d{1,2})-(\d{1,2})(?:\/(\d+))?$/);
    if (rangeStep) {
      const s = Number(rangeStep[1]);
      const e = Number(rangeStep[2]);
      const st = rangeStep[3] ? Number(rangeStep[3]) : 1;
      if (s >= 0 && e <= 23 && s <= e && st > 0) {
        for (let h = s; h <= e; h += st) {
          set.add(h);
        }
      }
      continue;
    }
    if (/^\d{1,2}$/.test(trimmed)) {
      const h = Number(trimmed);
      if (h >= 0 && h <= 23) {
        set.add(h);
      }
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * 判断一组休息小时（0-23）在 24 小时圆环上是否恰好构成一段连续区间 [start, end)。
 */
function detectContiguousQuietWindow(quietHours) {
  if (quietHours.length === 0 || quietHours.length === 24) {
    return null;
  }
  const quietSet = new Set(quietHours);
  const starts = [];
  const ends = [];

  for (let h = 0; h < 24; h += 1) {
    const prev = (h + 23) % 24;
    if (quietSet.has(h) && !quietSet.has(prev)) {
      starts.push(h);
    }
    if (!quietSet.has(h) && quietSet.has(prev)) {
      ends.push(h);
    }
  }

  if (starts.length === 1 && ends.length === 1) {
    return { start: starts[0], end: ends[0] };
  }
  return null;
}

/**
 * 从现有定时任务 sidecar.json 解析出完整设置（优先读插件内置路径，兼容读取旧版独立路径以便无损迁移）。
 */
export function parseCurrentSchedule(configDir, memoryRoot, installedPluginDir) {
  const primarySidecarPath = getConsolidatorSidecarPath(configDir, installedPluginDir);
  const legacySidecarPath = path.join(getLegacyStandaloneSidecarDir(configDir), "sidecar.json");
  const sidecarPath = fs.existsSync(primarySidecarPath)
    ? primarySidecarPath
    : fs.existsSync(legacySidecarPath)
      ? legacySidecarPath
      : primarySidecarPath;
  const fallbackTz = detectLocalTimezone();

  const defaults = {
    exists: false,
    sidecarPath,
    timeZone: fallbackTz,
    cronExpr: "0 8-20 * * *",
    fullSchedule: `CRON_TZ=${fallbackTz} 0 8-20 * * *`,
    cadence: "hourly",
    mode: "quiet",
    quietEnabled: true,
    quietStart: 21,
    quietEnd: 8,
    dailyHour: 20,
    dailyMinute: 0,
    activeHours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    model: "",
    idleMinutes: DEFAULT_IDLE_MINUTES,
    maxSessions: DEFAULT_MAX_SESSIONS,
    reuseConversation: false,
  };

  if (!fs.existsSync(sidecarPath)) {
    return defaults;
  }

  const raw = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const fullSchedule = args[0] ? args[0].trim() : "";

  let timeZone = fallbackTz;
  let cronExpr = fullSchedule;
  const tzMatch = fullSchedule.match(/^(?:CRON_TZ|TZ)=(\S+)\s+(.+)$/);
  if (tzMatch) {
    timeZone = tzMatch[1];
    cronExpr = tzMatch[2].trim();
  }

  // 解析 reuseConversation、model、idleMinutes 与 maxSessions（同时兼容门卫脚本 args 与旧版 prompt）
  const reuseConversation = args.includes("--reuse-conversation");
  let model = "";
  let idleMinutes = DEFAULT_IDLE_MINUTES;
  let maxSessions = DEFAULT_MAX_SESSIONS;

  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "--") {
      break;
    }
    if (args[i].startsWith("--model=")) {
      model = args[i].slice("--model=".length).trim();
    } else if (args[i] === "--model" && args[i + 1] && args[i + 1] !== "--") {
      model = args[i + 1].trim();
      i += 1;
    } else if (args[i] === "--idle-minutes" && args[i + 1] !== undefined) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed)) {
        idleMinutes = parsed;
      }
      i += 1;
    } else if (args[i] === "--max-sessions" && args[i + 1] !== undefined) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed)) {
        maxSessions = parsed;
      }
      i += 1;
    }
  }

  // 兼容旧版直接内联提示词的 sidecar.json
  const lastArg = args.length > 0 ? args[args.length - 1] : "";
  if (lastArg.includes("[MEMORY_CONSOLIDATION_JOB]")) {
    const idleMatch = lastArg.match(/--idle-minutes\s+(\d+)/);
    const maxMatch = lastArg.match(/--max-sessions\s+(\d+)/);
    if (idleMatch) {
      idleMinutes = Number(idleMatch[1]);
    }
    if (maxMatch) {
      maxSessions = Number(maxMatch[1]);
    }
  }

  // 若辅助 UI 元数据与当前 sidecar.json 的排期一致，直接还原精确频率选择
  const fields = cronExpr.split(/\s+/);
  const activeHours = fields.length === 5 ? expandCronHourField(fields[1]) : [];

  let cadence = "custom";
  let quietEnabled = true;
  let quietStart = 21;
  let quietEnd = 8;
  let dailyHour = 20;
  let dailyMinute = 0;

  let matchedUiMeta = false;
  const uiMetaPath = getScheduleUiMetaPath(memoryRoot);
  if (fs.existsSync(uiMetaPath)) {
    try {
      const savedMeta = JSON.parse(fs.readFileSync(uiMetaPath, "utf8"));
      if (savedMeta && savedMeta.fullSchedule === fullSchedule && savedMeta.cadence) {
        cadence = savedMeta.cadence;
        if (typeof savedMeta.quietEnabled === "boolean") {
          quietEnabled = savedMeta.quietEnabled;
        }
        if (Number.isInteger(savedMeta.quietStart)) {
          quietStart = savedMeta.quietStart;
        }
        if (Number.isInteger(savedMeta.quietEnd)) {
          quietEnd = savedMeta.quietEnd;
        }
        if (Number.isInteger(savedMeta.dailyHour)) {
          dailyHour = savedMeta.dailyHour;
        }
        if (Number.isInteger(savedMeta.dailyMinute)) {
          dailyMinute = savedMeta.dailyMinute;
        }
        matchedUiMeta = true;
      }
    } catch {
      // 忽略损坏的辅助提示文件，回退到直接解析 cron
    }
  }

  if (!matchedUiMeta && fields.length === 5 && fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
    if (/^\d{1,2}$/.test(fields[0]) && /^\d{1,2}$/.test(fields[1])) {
      cadence = "daily";
      dailyMinute = Number(fields[0]);
      dailyHour = Number(fields[1]);
    } else if (fields[0] === "0") {
      if (fields[1] === "*") {
        cadence = "hourly";
        quietEnabled = false;
      } else if (fields[1] === "*/2") {
        cadence = "every_2h";
        quietEnabled = false;
      } else if (fields[1] === "*/4") {
        cadence = "every_4h";
        quietEnabled = false;
      } else {
        const activeSet = new Set(activeHours);
        const quietList = [];
        for (let h = 0; h < 24; h += 1) {
          if (!activeSet.has(h)) {
            quietList.push(h);
          }
        }
        const contiguous = detectContiguousQuietWindow(quietList);
        if (contiguous) {
          cadence = "hourly";
          quietEnabled = true;
          quietStart = contiguous.start;
          quietEnd = contiguous.end;
        }
      }
    }
  }

  return {
    exists: true,
    sidecarPath,
    timeZone,
    cronExpr,
    fullSchedule,
    cadence,
    mode: cadence === "custom" ? "custom" : "quiet",
    quietEnabled,
    quietStart,
    quietEnd,
    dailyHour,
    dailyMinute,
    activeHours,
    model,
    idleMinutes,
    maxSessions,
    reuseConversation,
  };
}

/**
 * 将定时整理任务配置写入插件内置目录（plugins/memory-anchor/sidecars/consolidator/sidecar.json），
 * 若检测到旧版独立 Automations 目录则自动清理，避免重复任务且不再占用 Automations 列表。
 * 绝不触碰 config.json，严格遵守 Antigravity 权限模型。
 */
export function writeAutomationConfig(
  configDir,
  installedPluginDir,
  memoryRoot,
  scheduleInfo,
  timeZone,
  strategyRaw = {}
) {
  const sidecarPath = getConsolidatorSidecarPath(configDir, installedPluginDir);
  const strategy = normalizeStrategyOptions(strategyRaw);

  const gateScript = path.join(installedPluginDir, "scripts", "consolidation_gate.mjs");
  const helperScript = path.join(installedPluginDir, "scripts", "memory_helper.mjs");
  const skillFile = path.join(installedPluginDir, "skills", "memory-consolidation", "SKILL.md");

  const helperArg = helperScript.includes(" ") ? `"${helperScript}"` : helperScript;
  const cronExpr = scheduleInfo.cronExpr;
  const scheduleString =
    cronExpr.startsWith("CRON_TZ=") || cronExpr.startsWith("TZ=")
      ? cronExpr
      : `CRON_TZ=${timeZone} ${cronExpr}`;

  // 通过零消耗门卫脚本先本地检测是否有待整理会话：没有直接退出，有才调用 agentapi 启动整理
  const args = [
    scheduleString,
    "node",
    gateScript,
    "--idle-minutes",
    String(strategy.idleMinutes),
    "--max-sessions",
    String(strategy.maxSessions),
  ];
  if (strategy.model) {
    args.push("--model", strategy.model);
  }
  if (strategy.reuseConversation) {
    args.push("--reuse-conversation");
  }

  const modelDesc = strategy.model ? `模型 ${strategy.model}` : "默认模型（flash）";
  const sidecarConfig = {
    builtin: "schedule",
    args,
    restart_policy: "always",
    display_name: "长期记忆自动整理（Memory Anchor）",
    description: `仿 Codex 长期记忆整理：按 ${timeZone} 时区执行，${scheduleInfo.summaryLabel}，${modelDesc}；先本地零消耗检测待整理会话，仅在存在闲置满 ${strategy.idleMinutes} 分钟的新会话时才启动整理（单批上限 ${strategy.maxSessions} 场）。`,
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

  // 自动清理旧版独立 Automations 目录，避免重复运行并在 Automations 面板中彻底隐藏
  let removedLegacyStandalone = false;
  const legacyDir = getLegacyStandaloneSidecarDir(configDir);
  if (fs.existsSync(legacyDir)) {
    try {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      removedLegacyStandalone = true;
    } catch {
      // 忽略清理异常
    }
  }

  // 同步记录 UI 还原提示，确保界面再次打开时准确回显频率和免打扰起止点
  if (scheduleInfo.uiMeta) {
    writeJsonAtomic(getScheduleUiMetaPath(memoryRoot), {
      fullSchedule: scheduleString,
      ...scheduleInfo.uiMeta,
    });
  }

  return {
    sidecarPath,
    scheduleString,
    summaryLabel: scheduleInfo.summaryLabel,
    strategy,
    removedLegacyStandalone,
  };
}
