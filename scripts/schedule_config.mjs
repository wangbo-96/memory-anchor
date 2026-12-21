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
export const DEFAULT_TRIGGER_MODE = "scheduled";
export const DEFAULT_QUIET_HOURS = "21-8";
export const DEFAULT_IDLE_MINUTES = 15;
export const DEFAULT_MAX_SESSIONS = 10;

// “每次对话后自动整理”模式的默认参数（均支持用户在界面或 CLI 中自由调整）
export const DEFAULT_AFTER_CHAT_MODEL = "flash_lite";
export const DEFAULT_DEBOUNCE_SECONDS = 120;
export const DEFAULT_TRIGGER_ON_IDLE = true;
export const DEFAULT_TRIGGER_ON_SWITCH = true;
export const DEFAULT_AUTO_ARCHIVE = true;
export const DEFAULT_RESPECT_QUIET_HOURS = false;

// 允许的模型预设档位（空字符串表示遵循 Antigravity 默认 flash 档）
const PRESET_MODELS = new Set(["", "default", "flash_lite", "flash", "pro"]);
const TRIGGER_MODES = new Set(["scheduled", "after_chat"]);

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
 * 校验触发模式（scheduled: 按时间表定期批量整理；after_chat: 每次对话后由常驻守护自动整理）。
 */
export function normalizeTriggerMode(rawMode) {
  const value = String(rawMode || DEFAULT_TRIGGER_MODE).trim().toLowerCase();
  if (!TRIGGER_MODES.has(value)) {
    throw new Error(`不支持的触发模式: "${rawMode}"，仅支持 scheduled 或 after_chat`);
  }
  return value;
}

/**
 * 校验整理策略参数（含定时模式与每次对话后模式的全部策略选项）。
 */
export function normalizeStrategyOptions(rawOptions = {}) {
  const triggerMode = normalizeTriggerMode(rawOptions.triggerMode);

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

  const debounceSeconds =
    rawOptions.debounceSeconds === undefined || rawOptions.debounceSeconds === ""
      ? DEFAULT_DEBOUNCE_SECONDS
      : Number(rawOptions.debounceSeconds);
  if (!Number.isInteger(debounceSeconds) || debounceSeconds < 15 || debounceSeconds > 3600) {
    throw new Error("对话停手等待时间必须是 15-3600 之间的整数（单位：秒）");
  }

  const triggerOnIdle =
    rawOptions.triggerOnIdle === undefined
      ? DEFAULT_TRIGGER_ON_IDLE
      : Boolean(rawOptions.triggerOnIdle);

  const triggerOnSwitch =
    rawOptions.triggerOnSwitch === undefined
      ? DEFAULT_TRIGGER_ON_SWITCH
      : Boolean(rawOptions.triggerOnSwitch);

  if (triggerMode === "after_chat" && !triggerOnIdle && !triggerOnSwitch) {
    throw new Error("每次对话后模式下，“停手一段时间后整理”和“切换新对话时整理”至少需要开启一项");
  }

  const reuseConversation = Boolean(rawOptions.reuseConversation);
  const autoArchive = reuseConversation
    ? false
    : rawOptions.autoArchive === undefined
      ? DEFAULT_AUTO_ARCHIVE
      : Boolean(rawOptions.autoArchive);

  const respectQuietHours =
    rawOptions.respectQuietHours === undefined
      ? DEFAULT_RESPECT_QUIET_HOURS
      : Boolean(rawOptions.respectQuietHours);

  // 对话后模式下，若未显式指定模型则默认使用轻快档 flash_lite，用户仍可随时自由切换
  const hasExplicitModel = rawOptions.model !== undefined && rawOptions.model !== null;
  let model = normalizeModelOption(hasExplicitModel ? rawOptions.model : "");
  if (triggerMode === "after_chat" && !hasExplicitModel) {
    model = DEFAULT_AFTER_CHAT_MODEL;
  }

  return {
    triggerMode,
    idleMinutes,
    maxSessions,
    reuseConversation,
    model,
    debounceSeconds,
    triggerOnIdle,
    triggerOnSwitch,
    autoArchive,
    respectQuietHours,
  };
}

/**
 * 将停手等待秒数格式化为通俗中文，例如 30 -> "30 秒"、120 -> "2 分钟"。
 */
export function formatDebounceLabel(debounceSeconds) {
  const sec = Number(debounceSeconds) || DEFAULT_DEBOUNCE_SECONDS;
  if (sec < 60) {
    return `${sec} 秒`;
  }
  if (sec % 60 === 0) {
    return `${sec / 60} 分钟`;
  }
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins} 分 ${rem} 秒`;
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
    triggerMode: DEFAULT_TRIGGER_MODE,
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
    debounceSeconds: DEFAULT_DEBOUNCE_SECONDS,
    triggerOnIdle: DEFAULT_TRIGGER_ON_IDLE,
    triggerOnSwitch: DEFAULT_TRIGGER_ON_SWITCH,
    autoArchive: DEFAULT_AUTO_ARCHIVE,
    respectQuietHours: DEFAULT_RESPECT_QUIET_HOURS,
  };

  if (!fs.existsSync(sidecarPath)) {
    return defaults;
  }

  const raw = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];

  // 读取辅助 UI 元数据（保留两套模式切换时的各自偏好，sidecar.json 始终为当前运行参数的权威来源）
  let savedMeta = null;
  const uiMetaPath = getScheduleUiMetaPath(memoryRoot);
  if (fs.existsSync(uiMetaPath)) {
    try {
      const parsedMeta = JSON.parse(fs.readFileSync(uiMetaPath, "utf8"));
      if (parsedMeta && typeof parsedMeta === "object") {
        savedMeta = parsedMeta;
      }
    } catch {
      savedMeta = null;
    }
  }

  const isAfterChatDaemon =
    String(raw.command || "").trim() === "node" &&
    args.some((item) => item.includes("consolidation_daemon.mjs"));

  if (isAfterChatDaemon) {
    let timeZone = (savedMeta && savedMeta.timeZone) || fallbackTz;
    let model = "";
    let debounceSeconds = DEFAULT_DEBOUNCE_SECONDS;
    let maxSessions = DEFAULT_MAX_SESSIONS;
    let triggerOnIdle = DEFAULT_TRIGGER_ON_IDLE;
    let triggerOnSwitch = DEFAULT_TRIGGER_ON_SWITCH;
    let autoArchive = false;
    let respectQuietHours = false;
    let quietStart = Number.isInteger(savedMeta && savedMeta.quietStart) ? savedMeta.quietStart : 21;
    let quietEnd = Number.isInteger(savedMeta && savedMeta.quietEnd) ? savedMeta.quietEnd : 8;
    const reuseConversation = args.includes("--reuse-conversation");

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--trigger-on-idle") {
        triggerOnIdle = true;
      } else if (arg === "--no-trigger-on-idle") {
        triggerOnIdle = false;
      } else if (arg === "--trigger-on-switch") {
        triggerOnSwitch = true;
      } else if (arg === "--no-trigger-on-switch") {
        triggerOnSwitch = false;
      } else if (arg === "--auto-archive") {
        autoArchive = true;
      } else if (arg === "--no-auto-archive") {
        autoArchive = false;
      } else if (arg.startsWith("--model=")) {
        model = arg.slice("--model=".length).trim();
      } else if (arg === "--model" && args[i + 1] !== undefined) {
        model = args[i + 1].trim();
        i += 1;
      } else if (arg === "--debounce-seconds" && args[i + 1] !== undefined) {
        const parsed = Number(args[i + 1]);
        if (Number.isInteger(parsed)) {
          debounceSeconds = parsed;
        }
        i += 1;
      } else if (arg === "--max-sessions" && args[i + 1] !== undefined) {
        const parsed = Number(args[i + 1]);
        if (Number.isInteger(parsed)) {
          maxSessions = parsed;
        }
        i += 1;
      } else if (arg === "--tz" && args[i + 1] !== undefined) {
        timeZone = args[i + 1].trim() || timeZone;
        i += 1;
      } else if (arg === "--quiet-hours" && args[i + 1] !== undefined) {
        const qText = args[i + 1].trim();
        i += 1;
        if (qText && qText.toLowerCase() !== "off") {
          try {
            const qInfo = computeActiveHourList(qText);
            respectQuietHours = qInfo.quietEnabled;
            quietStart = qInfo.quietStart;
            quietEnd = qInfo.quietEnd;
          } catch {
            // 忽略异常时段字符串
          }
        }
      }
    }

    if (reuseConversation) {
      autoArchive = false;
    }

    // 还原切回定时模式时使用的历史定时排期偏好
    const savedCronExpr =
      savedMeta && typeof savedMeta.cronExpr === "string" && savedMeta.cronExpr.trim()
        ? savedMeta.cronExpr.trim()
        : "0 8-20 * * *";
    const savedFields = savedCronExpr.split(/\s+/);
    const activeHours = savedFields.length === 5 ? expandCronHourField(savedFields[1]) : defaults.activeHours;

    return {
      exists: true,
      sidecarPath,
      triggerMode: "after_chat",
      timeZone,
      cronExpr: savedCronExpr,
      fullSchedule: (savedMeta && savedMeta.fullSchedule) || `CRON_TZ=${timeZone} ${savedCronExpr}`,
      cadence: (savedMeta && savedMeta.cadence) || "hourly",
      mode: (savedMeta && savedMeta.cadence) === "custom" ? "custom" : "quiet",
      quietEnabled:
        savedMeta && typeof savedMeta.quietEnabled === "boolean" ? savedMeta.quietEnabled : true,
      quietStart,
      quietEnd,
      dailyHour: Number.isInteger(savedMeta && savedMeta.dailyHour) ? savedMeta.dailyHour : 20,
      dailyMinute: Number.isInteger(savedMeta && savedMeta.dailyMinute) ? savedMeta.dailyMinute : 0,
      activeHours,
      model,
      idleMinutes: Number.isInteger(savedMeta && savedMeta.idleMinutes)
        ? savedMeta.idleMinutes
        : DEFAULT_IDLE_MINUTES,
      maxSessions,
      reuseConversation,
      debounceSeconds,
      triggerOnIdle,
      triggerOnSwitch,
      autoArchive,
      respectQuietHours,
    };
  }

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
    triggerMode: "scheduled",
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
    debounceSeconds: Number.isInteger(savedMeta && savedMeta.debounceSeconds)
      ? savedMeta.debounceSeconds
      : DEFAULT_DEBOUNCE_SECONDS,
    triggerOnIdle:
      savedMeta && typeof savedMeta.triggerOnIdle === "boolean"
        ? savedMeta.triggerOnIdle
        : DEFAULT_TRIGGER_ON_IDLE,
    triggerOnSwitch:
      savedMeta && typeof savedMeta.triggerOnSwitch === "boolean"
        ? savedMeta.triggerOnSwitch
        : DEFAULT_TRIGGER_ON_SWITCH,
    autoArchive:
      savedMeta && typeof savedMeta.autoArchive === "boolean"
        ? savedMeta.autoArchive
        : DEFAULT_AUTO_ARCHIVE,
    respectQuietHours:
      savedMeta && typeof savedMeta.respectQuietHours === "boolean"
        ? savedMeta.respectQuietHours
        : DEFAULT_RESPECT_QUIET_HOURS,
  };
}

/**
 * 将后台整理配置写入插件内置目录（plugins/memory-anchor/sidecars/consolidator/sidecar.json）：
 * - scheduled 模式：使用 builtin: "schedule" 按 cron 定时触发 consolidation_gate.mjs；
 * - after_chat 模式：使用 command: "node" 常驻运行 consolidation_daemon.mjs，监听对话结束并按防抖延迟自动调用轻快模型整理。
 * 若检测到旧版独立 Automations 目录则自动清理；绝不触碰 config.json。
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
  const daemonScript = path.join(installedPluginDir, "scripts", "consolidation_daemon.mjs");
  const helperScript = path.join(installedPluginDir, "scripts", "memory_helper.mjs");
  const skillFile = path.join(installedPluginDir, "skills", "memory-consolidation", "SKILL.md");

  const helperArg = helperScript.includes(" ") ? `"${helperScript}"` : helperScript;
  const cronExpr = scheduleInfo.cronExpr;
  const scheduleString =
    cronExpr.startsWith("CRON_TZ=") || cronExpr.startsWith("TZ=")
      ? cronExpr
      : `CRON_TZ=${timeZone} ${cronExpr}`;

  const sharedPermissions = {
    access_grants: [
      `command(node ${helperArg})`,
      `read_file(${memoryRoot})`,
      `write_file(${memoryRoot})`,
      `read_file(${skillFile})`,
    ],
  };

  let sidecarConfig;
  let summaryLabel = scheduleInfo.summaryLabel;

  if (strategy.triggerMode === "after_chat") {
    const args = [
      daemonScript,
      "--debounce-seconds",
      String(strategy.debounceSeconds),
      "--max-sessions",
      String(strategy.maxSessions),
      "--tz",
      timeZone,
    ];
    if (strategy.model) {
      args.push("--model", strategy.model);
    }
    args.push(strategy.triggerOnIdle ? "--trigger-on-idle" : "--no-trigger-on-idle");
    args.push(strategy.triggerOnSwitch ? "--trigger-on-switch" : "--no-trigger-on-switch");
    if (strategy.reuseConversation) {
      args.push("--reuse-conversation");
    } else if (strategy.autoArchive) {
      args.push("--auto-archive");
    } else {
      args.push("--no-auto-archive");
    }

    let quietDesc = "";
    if (strategy.respectQuietHours && scheduleInfo.uiMeta) {
      const qStart = Number.isInteger(scheduleInfo.uiMeta.quietStart)
        ? scheduleInfo.uiMeta.quietStart
        : 21;
      const qEnd = Number.isInteger(scheduleInfo.uiMeta.quietEnd)
        ? scheduleInfo.uiMeta.quietEnd
        : 8;
      if (qStart !== qEnd) {
        args.push("--quiet-hours", `${qStart}-${qEnd}`);
        const sLabel = String(qStart).padStart(2, "0") + ":00";
        const eLabel = String(qEnd).padStart(2, "0") + ":00";
        quietDesc = `，${sLabel}-${eLabel} 夜间暂停`;
      }
    }

    const debounceLabel = formatDebounceLabel(strategy.debounceSeconds);
    let triggerDesc = "";
    if (strategy.triggerOnIdle && strategy.triggerOnSwitch) {
      triggerDesc = `停手 ${debounceLabel}（或切换新对话时立即触发）`;
    } else if (strategy.triggerOnIdle) {
      triggerDesc = `停手 ${debounceLabel}后触发`;
    } else {
      triggerDesc = "切换新对话时立即触发";
    }
    const cleanupLabel = strategy.reuseConversation
      ? "复用同一整理会话"
      : strategy.autoArchive
        ? "整理完成后自动归档后台会话"
        : "每次新建独立整理会话";
    const modelDesc = strategy.model ? `模型 ${strategy.model}` : "默认模型（flash）";
    summaryLabel = `每次对话后自动整理：${triggerDesc}，${modelDesc}，${cleanupLabel}${quietDesc}`;

    sidecarConfig = {
      command: "node",
      args,
      restart_policy: "always",
      display_name: "长期记忆自动整理（Memory Anchor）",
      description: `仿 Codex 长期记忆实时整理：${summaryLabel}；平时本地零模型消耗待命，仅在对话结束后自动唤醒整理。`,
      agent_permissions: sharedPermissions,
    };
  } else {
    // 定时模式：通过零消耗门卫脚本先本地检测是否有待整理会话，没有直接退出，有才调用 agentapi 启动整理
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
    sidecarConfig = {
      builtin: "schedule",
      args,
      restart_policy: "always",
      display_name: "长期记忆自动整理（Memory Anchor）",
      description: `仿 Codex 长期记忆整理：按 ${timeZone} 时区执行，${scheduleInfo.summaryLabel}，${modelDesc}；先本地零消耗检测待整理会话，仅在存在闲置满 ${strategy.idleMinutes} 分钟的新会话时才启动整理（单批上限 ${strategy.maxSessions} 场）。`,
      agent_permissions: sharedPermissions,
    };
  }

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

  // 同步记录两套模式的 UI 还原提示，切换模式时互不丢失各自的历史参数
  writeJsonAtomic(getScheduleUiMetaPath(memoryRoot), {
    triggerMode: strategy.triggerMode,
    timeZone,
    cronExpr: cronExpr.replace(/^(?:CRON_TZ|TZ)=\S+\s+/, ""),
    fullSchedule: scheduleString,
    idleMinutes: strategy.idleMinutes,
    debounceSeconds: strategy.debounceSeconds,
    triggerOnIdle: strategy.triggerOnIdle,
    triggerOnSwitch: strategy.triggerOnSwitch,
    autoArchive: strategy.autoArchive,
    respectQuietHours: strategy.respectQuietHours,
    ...(scheduleInfo.uiMeta || {}),
  });

  return {
    sidecarPath,
    triggerMode: strategy.triggerMode,
    scheduleString,
    summaryLabel,
    strategy,
    removedLegacyStandalone,
  };
}
