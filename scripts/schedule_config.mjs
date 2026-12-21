/**
 * memory-anchor 定时整理排期与配置共用模块（纯 Node.js 标准库，零依赖）。
 *
 * 供命令行部署脚本（deploy.mjs）和图形化设置侧边栏（settings_panel/main.mjs）共用，
 * 保证两处对夜间免打扰换算、cron 校验与 sidecar.json 读写的行为完全一致。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "./memory_core.mjs";

export const PLUGIN_NAME = "memory-anchor";
export const CONSOLIDATOR_SIDECAR_ID = "memory-anchor-consolidator";
export const DEFAULT_QUIET_HOURS = "21-8";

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
 * 返回定时整理任务 sidecar.json 的标准路径。
 */
export function getConsolidatorSidecarPath(configDir) {
  const baseDir = configDir || path.join(os.homedir(), ".gemini", "config");
  return path.join(baseDir, "sidecars", CONSOLIDATOR_SIDECAR_ID, "sidecar.json");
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
 * 将免打扰时段（如 "21-8" 表示 21:00 到次日 8:00 休息）换算为 cron 的允许运行小时字段。
 * 传入 "off" 或 "none" 时返回 "*"（全天 24 小时运行）。
 */
export function buildCronHoursFromQuietHours(quietHoursText) {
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
 * 简单校验 5 段标准 cron 表达式（不含前缀时区），防止界面保存非法 cron 导致调度器报错。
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
 * 根据选项计算最终 cron 表达式与人类可读说明。
 * 优先级：cron > activeHours > quietHours（默认 21-8）。
 */
export function resolveScheduleConfig(options) {
  if (options.cron) {
    const trimmed = String(options.cron).trim();
    const withoutPrefix = trimmed.replace(/^(?:CRON_TZ|TZ)=\S+\s+/, "");
    validateCronExpression(withoutPrefix);
    return {
      cronExpr: trimmed,
      summaryLabel: `自定义 cron（${withoutPrefix}）`,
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
 * 从现有定时任务配置解析出界面展示所需的免打扰/时区/cron 信息。
 */
export function parseCurrentSchedule(configDir) {
  const sidecarPath = getConsolidatorSidecarPath(configDir);
  const fallbackTz = detectLocalTimezone();

  if (!fs.existsSync(sidecarPath)) {
    return {
      exists: false,
      sidecarPath,
      timeZone: fallbackTz,
      cronExpr: "0 8-20 * * *",
      fullSchedule: `CRON_TZ=${fallbackTz} 0 8-20 * * *`,
      mode: "quiet",
      quietEnabled: true,
      quietStart: 21,
      quietEnd: 8,
      activeHours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    };
  }

  const raw = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  const fullSchedule = Array.isArray(raw.args) && raw.args[0] ? String(raw.args[0]).trim() : "";

  let timeZone = fallbackTz;
  let cronExpr = fullSchedule;
  const tzMatch = fullSchedule.match(/^(?:CRON_TZ|TZ)=(\S+)\s+(.+)$/);
  if (tzMatch) {
    timeZone = tzMatch[1];
    cronExpr = tzMatch[2].trim();
  }

  // 解析标准每小时整点表达式（0 <hourSpec> * * *），反推出当前免打扰起止小时
  let mode = "custom";
  let quietEnabled = false;
  let quietStart = 21;
  let quietEnd = 8;
  let activeHours = [];

  const fields = cronExpr.split(/\s+/);
  if (fields.length === 5 && fields[0] === "0" && fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
    const hourField = fields[1];
    if (hourField === "*") {
      mode = "quiet";
      quietEnabled = false;
      activeHours = Array.from({ length: 24 }, (_, idx) => idx);
    } else {
      try {
        const normalized = normalizeActiveHours(hourField);
        const parts = normalized.cronHours.split(",");
        const activeSet = new Set();
        for (const p of parts) {
          const m = p.match(/^(\d+)-(\d+)$/);
          if (m) {
            for (let h = Number(m[1]); h <= Number(m[2]); h += 1) {
              activeSet.add(h);
            }
          } else {
            activeSet.add(Number(p));
          }
        }
        activeHours = Array.from(activeSet).sort((a, b) => a - b);

        // 检查非运行小时是不是一个连续区间（包括跨午夜），是的话直接映射回免打扰起止小时
        const quietList = [];
        for (let h = 0; h < 24; h += 1) {
          if (!activeSet.has(h)) {
            quietList.push(h);
          }
        }
        const contiguous = detectContiguousQuietWindow(quietList);
        if (contiguous) {
          mode = "quiet";
          quietEnabled = true;
          quietStart = contiguous.start;
          quietEnd = contiguous.end;
        }
      } catch {
        mode = "custom";
      }
    }
  }

  return {
    exists: true,
    sidecarPath,
    timeZone,
    cronExpr,
    fullSchedule,
    mode,
    quietEnabled,
    quietStart,
    quietEnd,
    activeHours,
  };
}

/**
 * 判断一组休息小时（0-23）在 24 小时圆环上是否恰好构成一段连续区间 [start, end)。
 */
function detectContiguousQuietWindow(quietHours) {
  if (quietHours.length === 0 || quietHours.length === 24) {
    return null;
  }
  const quietSet = new Set(quietHours);
  let starts = [];
  let ends = [];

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
 * 按本机真实绝对路径生成或更新定时自动整理配置（sidecar.json）。
 * 绝不触碰 config.json，严格遵守 Antigravity 权限模型。
 */
export function writeAutomationConfig(configDir, installedPluginDir, memoryRoot, scheduleInfo, timeZone) {
  const sidecarPath = getConsolidatorSidecarPath(configDir);

  const helperScript = path.join(installedPluginDir, "scripts", "memory_helper.mjs");
  const skillFile = path.join(installedPluginDir, "skills", "memory-consolidation", "SKILL.md");
  const globalMemoryFile = path.join(memoryRoot, "MEMORY.md");
  const summaryFile = path.join(memoryRoot, "memory_summary.md");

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
    description: `仿 Codex 长期记忆整理：按 ${timeZone} 时区执行，${scheduleInfo.summaryLabel}（cron: ${cronExpr}），仅整理闲置超过 15 分钟的新对话，无新对话时直接跳过；可在 Memory Anchor 侧边栏设置页随时修改。`,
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
