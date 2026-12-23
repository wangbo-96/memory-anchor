/**
 * Memory Anchor MCP App 前端逻辑。
 *
 * 使用官方 @modelcontextprotocol/ext-apps SDK 与本地 memory-anchor MCP 服务端通信，
 * 打包为单文件自包含 HTML（mcp_app/app.html），适配左侧全局全宽视图与右侧辅助栏。
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { renderMarkdown } from "./markdown.js";

const $ = (id) => document.getElementById(id);
const DEFAULT_TIER_VALUES = new Set(["", "flash_lite", "flash", "pro"]);
const PRESET_DEBOUNCE_VALUES = new Set(["30", "60", "120", "300", "600"]);
const DEFAULT_AFTER_CHAT_MODEL = "flash_lite";

const mcpApp = new App({ name: "Memory Anchor", version: "2.2.0" }, {});

const state = {
  triggerMode: "scheduled",
  cadence: "hourly",
  currentFileKey: "memory_summary.md",
  memoryViewMode: "preview",
  dirty: false,
  reloadTimer: null,
  autoSaveTimer: null,
  autoSaveInFlight: false,
  autoSaveQueued: false,
  rawCache: new Map(),
  knownModelValues: new Set(DEFAULT_TIER_VALUES),
  modelsLoaded: false,
  savedModel: "",
  modelTouched: false,
  initialOverviewApplied: false,
};

const AUTO_SAVE_CLICK_DELAY_MS = 280;
const AUTO_SAVE_TYPING_DELAY_MS = 650;
const AUTO_SAVE_IDLE_HINT = "所有修改会自动保存，后台约 10 秒内自动生效，无需手动点击保存。";

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== "object") {
    return;
  }
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme === "dark" ? "dark" : "light";
  }
  if (ctx.styles && ctx.styles.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

/**
 * 调用本插件 MCP 服务端上的 app-only 工具，统一解包 structuredContent 与错误状态。
 */
async function callTool(name, args = {}) {
  const result = await mcpApp.callServerTool({ name, arguments: args });
  const structured =
    result && result.structuredContent && typeof result.structuredContent === "object"
      ? result.structuredContent
      : null;

  if (result && result.isError) {
    const errText =
      (structured && structured.error) ||
      (result.content && result.content[0] && result.content[0].text) ||
      `调用 ${name} 失败`;
    throw new Error(String(errText));
  }

  if (structured) {
    return structured;
  }
  const text = result && result.content && result.content[0] && result.content[0].text;
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function pad2(num) {
  return String(num).padStart(2, "0");
}

function padHour(hour) {
  return `${pad2(hour)}:00`;
}

function formatLocalTime(isoOrUtcText) {
  if (!isoOrUtcText) {
    return "";
  }
  let normalized = String(isoOrUtcText).trim();
  const utcMatch = normalized.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+UTC$/);
  if (utcMatch) {
    normalized = `${utcMatch[1]}T${utcMatch[2]}Z`;
  }
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return isoOrUtcText;
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
    date.getMinutes()
  )}`;
}

function showMsg(el, text, level) {
  el.textContent = text || "";
  el.className = level ? `inline-msg ${level}` : "inline-msg";
}

function initTimeSelects() {
  for (let h = 0; h < 24; h += 1) {
    const label = padHour(h);
    for (const id of ["quiet-start", "quiet-end", "daily-hour", "after-quiet-start", "after-quiet-end"]) {
      const opt = document.createElement("option");
      opt.value = String(h);
      opt.textContent = label;
      $(id).appendChild(opt);
    }
  }

  const minSel = $("daily-minute");
  for (let m = 0; m < 60; m += 5) {
    const opt = document.createElement("option");
    opt.value = String(m);
    opt.textContent = `${pad2(m)} 分`;
    minSel.appendChild(opt);
  }
}

function formatDebounceText(seconds) {
  const sec = Number(seconds) || 120;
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

function getSelectedDebounceSeconds() {
  const sel = $("select-debounce").value;
  if (sel === "__custom__") {
    return Number($("input-custom-debounce").value);
  }
  return Number(sel);
}

function applyDebounceToUi(seconds) {
  const sec = Number.isInteger(Number(seconds)) ? Number(seconds) : 120;
  const valStr = String(sec);
  if (PRESET_DEBOUNCE_VALUES.has(valStr)) {
    $("select-debounce").value = valStr;
    $("custom-debounce-field").classList.add("hidden");
  } else {
    $("select-debounce").value = "__custom__";
    $("custom-debounce-field").classList.remove("hidden");
  }
  $("input-custom-debounce").value = valStr;
}

function updateSessionCleanupOptions(triggerMode) {
  const select = $("select-session-cleanup");
  const prev = select.value;
  const autoOpt = select.querySelector('option[value="auto_archive"]');
  if (autoOpt) {
    autoOpt.disabled = triggerMode !== "after_chat";
    autoOpt.hidden = triggerMode !== "after_chat";
  }
  if (triggerMode !== "after_chat" && prev === "auto_archive") {
    select.value = "keep_new";
  }
}

function renderAfterChatPreview() {
  const triggerOnIdle = $("switch-trigger-on-idle").checked;
  const triggerOnSwitch = $("switch-trigger-on-switch").checked;
  $("idle-debounce-controls").classList.toggle("hidden", !triggerOnIdle);

  const debounceSec = getSelectedDebounceSeconds();
  const debounceText =
    Number.isInteger(debounceSec) && debounceSec >= 15 && debounceSec <= 3600
      ? formatDebounceText(debounceSec)
      : "请填写 15-3600 秒";
  const respectQuiet = $("switch-respect-quiet").checked;
  $("after-chat-quiet-controls").classList.toggle("hidden", !respectQuiet);

  const model = getSelectedModel() || DEFAULT_AFTER_CHAT_MODEL;
  const cleanup = $("select-session-cleanup").value;
  const cleanupText =
    cleanup === "reuse"
      ? "复用同一个整理对话"
      : cleanup === "auto_archive"
        ? "整理完后自动归档隐藏后台会话"
        : "新建独立整理对话并保留";
  const quietText = respectQuiet
    ? `；${padHour(Number($("after-quiet-start").value))} - ${padHour(
        Number($("after-quiet-end").value)
      )} 夜间暂缓触发`
    : "";

  let triggerPrefix = "";
  if (triggerOnIdle && triggerOnSwitch) {
    triggerPrefix = `对话停手满 ${debounceText}（或新开/切换到其他对话时立即），自动使用 ${model} 整理本次对话`;
  } else if (triggerOnIdle) {
    triggerPrefix = `对话停手满 ${debounceText}后，自动使用 ${model} 整理本次对话`;
  } else {
    triggerPrefix = `新开或切换到其他对话时，立即使用 ${model} 整理上一场对话`;
  }

  $("after-chat-preview").textContent = `${triggerPrefix}，${cleanupText}${quietText}。`;
}

function setTriggerModeUi(nextMode, options = {}) {
  const normalized = nextMode === "after_chat" ? "after_chat" : "scheduled";
  const changed = state.triggerMode !== normalized;
  state.triggerMode = normalized;

  for (const card of document.querySelectorAll(".mode-card")) {
    card.classList.toggle("active", card.dataset.triggerMode === normalized);
  }

  const isAfterChat = normalized === "after_chat";
  $("mode-panel-after-chat").classList.toggle("hidden", !isAfterChat);
  $("mode-panel-scheduled").classList.toggle("hidden", isAfterChat);
  $("field-idle-minutes").classList.toggle("hidden", isAfterChat);
  updateSessionCleanupOptions(normalized);

  // 从界面手动切到“每次对话后自动整理”且模型还是空默认时，自动给出推荐的轻快默认档 flash_lite，用户可随时再切换
  if (isAfterChat && options.fromUserClick) {
    const currentModel = getSelectedModel();
    if (!currentModel && !state.modelTouched) {
      applyModelToUi(DEFAULT_AFTER_CHAT_MODEL);
    }
    if (changed && $("select-session-cleanup").value === "keep_new") {
      $("select-session-cleanup").value = "auto_archive";
    }
  }

  if (isAfterChat) {
    renderAfterChatPreview();
  } else {
    renderSchedulePreview();
  }

  if (options.fromUserClick) {
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  }
}

function compressHours(hours) {
  if (hours.length === 0) {
    return "无";
  }
  if (hours.length === 24) {
    return "*";
  }
  const ranges = [];
  let s = hours[0];
  let e = hours[0];
  for (let i = 1; i < hours.length; i += 1) {
    if (hours[i] === e + 1) {
      e = hours[i];
    } else {
      ranges.push(s === e ? `${s}` : `${s}-${e}`);
      s = hours[i];
      e = hours[i];
    }
  }
  ranges.push(s === e ? `${s}` : `${s}-${e}`);
  return ranges.join(",");
}

function parseCronHourPreview(cronText) {
  const set = new Set();
  const fields = String(cronText || "").trim().split(/\s+/);
  if (fields.length !== 5) {
    return set;
  }
  const hourField = fields[1];
  if (hourField === "*") {
    for (let h = 0; h < 24; h += 1) {
      set.add(h);
    }
    return set;
  }
  const stepAll = hourField.match(/^\*\/(\d+)$/);
  if (stepAll && Number(stepAll[1]) > 0) {
    const step = Number(stepAll[1]);
    for (let h = 0; h < 24; h += step) {
      set.add(h);
    }
    return set;
  }
  for (const piece of hourField.split(",")) {
    const m = piece.trim().match(/^(\d{1,2})-(\d{1,2})(?:\/(\d+))?$/);
    if (m) {
      const st = m[3] ? Number(m[3]) : 1;
      for (let h = Number(m[1]); h <= Number(m[2]) && h < 24; h += st) {
        set.add(h);
      }
    } else if (/^\d{1,2}$/.test(piece.trim())) {
      const h = Number(piece.trim());
      if (h >= 0 && h < 24) {
        set.add(h);
      }
    }
  }
  return set;
}

function computePreview() {
  const tz = $("input-tz").value.trim() || "Asia/Shanghai";

  if (state.cadence === "custom") {
    const cron = $("input-cron").value.trim() || "0 8-20 * * *";
    return {
      activeSet: parseCronHourPreview(cron),
      previewText: `CRON_TZ=${tz} ${cron}`,
    };
  }

  if (state.cadence === "daily") {
    const h = Number($("daily-hour").value);
    const m = Number($("daily-minute").value);
    return {
      activeSet: new Set([h]),
      previewText: `CRON_TZ=${tz} ${m} ${h} * * *（每天 ${pad2(h)}:${pad2(m)} 运行一次）`,
    };
  }

  const step = state.cadence === "every_4h" ? 4 : state.cadence === "every_2h" ? 2 : 1;
  const stepLabel = step === 4 ? "每 4 小时" : step === 2 ? "每 2 小时" : "每小时";
  const quietEnabled = $("quiet-enabled").checked;

  if (!quietEnabled) {
    const active = [];
    for (let h = 0; h < 24; h += step) {
      active.push(h);
    }
    const hourExpr = step === 1 ? "*" : `*/${step}`;
    return {
      activeSet: new Set(active),
      previewText: `CRON_TZ=${tz} 0 ${hourExpr} * * *（全天${stepLabel}整点运行）`,
    };
  }

  const start = Number($("quiet-start").value);
  const end = Number($("quiet-end").value);
  const activeAll = [];
  for (let h = 0; h < 24; h += 1) {
    const isQuiet = start < end ? h >= start && h < end : h >= start || h < end;
    if (!isQuiet) {
      activeAll.push(h);
    }
  }
  const stepped = [];
  for (let i = 0; i < activeAll.length; i += step) {
    stepped.push(activeAll[i]);
  }
  const hourExpr = step === 1 ? compressHours(stepped) : stepped.join(",");
  return {
    activeSet: new Set(stepped),
    previewText: `CRON_TZ=${tz} 0 ${hourExpr} * * *（${padHour(start)} - ${padHour(
      end
    )} 休息，白天${stepLabel}运行）`,
  };
}

function setCadenceUi(nextCadence, options = {}) {
  state.cadence = nextCadence;
  for (const btn of document.querySelectorAll(".seg-btn")) {
    btn.classList.toggle("active", btn.dataset.cadence === nextCadence);
  }

  const isIntervalMode =
    nextCadence === "hourly" || nextCadence === "every_2h" || nextCadence === "every_4h";
  $("section-quiet").classList.toggle("hidden", !isIntervalMode);
  $("section-daily").classList.toggle("hidden", nextCadence !== "daily");
  $("section-custom").classList.toggle("hidden", nextCadence !== "custom");
  renderSchedulePreview();

  if (options.fromUserClick) {
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  }
}

function renderSchedulePreview() {
  const quietEnabled = $("quiet-enabled").checked;
  $("quiet-controls").classList.toggle("disabled", !quietEnabled);

  const { activeSet, previewText } = computePreview();
  const strip = $("hour-strip");
  strip.innerHTML = "";
  for (let h = 0; h < 24; h += 1) {
    const cell = document.createElement("div");
    cell.className = activeSet.has(h) ? "hour-cell active" : "hour-cell";
    cell.textContent = pad2(h);
    cell.title = activeSet.has(h) ? `${padHour(h)} 会运行` : `${padHour(h)} 休息不跑`;
    strip.appendChild(cell);
  }
  $("schedule-preview").textContent = previewText;
}

function renderLiveStatus(live) {
  const dot = $("live-dot");
  const title = $("live-title");
  const sub = $("live-sub");
  const logsBox = $("live-logs-box");
  const logsPre = $("live-logs-pre");

  if (live && Array.isArray(live.recentLogs) && live.recentLogs.length > 0) {
    logsPre.textContent = live.recentLogs.join("\n");
    logsBox.classList.remove("hidden");
  } else {
    logsPre.textContent = "";
    logsBox.classList.add("hidden");
  }

  const isAfterChatLive = Boolean(live && live.triggerMode === "after_chat");
  const modeTitlePrefix = isAfterChatLive ? "对话后自动整理" : "内置定时整理";

  if (!live || !live.available) {
    dot.className = "status-dot";
    title.textContent = `${modeTitlePrefix}状态：暂无法读取运行日志`;
    sub.textContent = "仍可正常修改并保存设置，保存后在 Antigravity 桌面端会自动生效。";
    return;
  }

  if (!live.discovered) {
    dot.className = "status-dot disabled";
    title.textContent = `${modeTitlePrefix}：尚未初始化`;
    sub.textContent = "在下方调整任意一项设置后，会自动在插件内部生成配置并启动。";
    return;
  }

  if (!live.enabled) {
    dot.className = "status-dot disabled";
    title.textContent = `${modeTitlePrefix}：未运行或待启用`;
    sub.textContent =
      "请在 Plugins > Installed > memory-anchor 页面确认开启插件并批准权限即可启动。";
    return;
  }

  if (live.status === "SIDECAR_STATUS_ERRORED") {
    dot.className = "status-dot error";
    title.textContent = `${modeTitlePrefix}：已启用但运行异常`;
    sub.textContent = live.lastError || "请展开下方日志或检查参数配置。";
    return;
  }

  if (live.status === "SIDECAR_STATUS_RUNNING") {
    dot.className = "status-dot running";
    title.textContent = `${modeTitlePrefix}：运行中`;
    const parts = [];
    if (isAfterChatLive) {
      const ds = live.daemonStatus || null;
      if (ds) {
        parts.push(`模型：${ds.model || DEFAULT_AFTER_CHAT_MODEL}`);
        if (ds.triggerOnIdle !== false) {
          parts.push(`停手等待：${formatDebounceText(ds.debounceSeconds)}`);
        } else {
          parts.push("仅切对话触发");
        }
        if (ds.activeJobId) {
          parts.push(`正在后台整理（${String(ds.activeJobId).slice(0, 8)}）`);
        } else if (ds.pausedByQuietHours) {
          parts.push("当前处于夜间暂停时段");
        } else if (Array.isArray(ds.waitingSessions) && ds.waitingSessions.length > 0) {
          const first = ds.waitingSessions[0];
          if (first.running) {
            parts.push(`有 ${ds.waitingSessions.length} 场对话正在进行中`);
          } else if (first.waitingForSwitch || first.remainingSeconds == null) {
            parts.push(`有 ${ds.waitingSessions.length} 场对话待整理（切换新对话时触发）`);
          } else {
            parts.push(
              `待整理倒计时 ${ds.waitingSessions.length} 场（约 ${first.remainingSeconds} 秒后触发）`
            );
          }
        } else {
          parts.push("本地零消耗待命中");
        }
      } else {
        parts.push("常驻守护待命中（对话结束后自动使用轻快模型整理）");
      }
    } else {
      if (live.nextRunUtc) {
        const localNext = formatLocalTime(live.nextRunUtc);
        const localBy = live.willRunByUtc ? formatLocalTime(live.willRunByUtc) : "";
        parts.push(
          localBy ? `下次巡检：${localNext}（约 ${localBy} 前触发）` : `下次巡检：${localNext}`
        );
      }
      if (live.activeSchedule) {
        parts.push(`当前生效：${live.activeSchedule}`);
      }
    }
    sub.textContent = parts.join(" · ") || "后台服务运行正常。";
    return;
  }

  dot.className = "status-dot running";
  title.textContent = `${modeTitlePrefix}：已启用（${live.status || "启动中"}）`;
  sub.textContent = live.lastError || "正在初始化后台服务...";
}

function removeTempModelOptions() {
  const select = $("select-model");
  for (const opt of Array.from(select.querySelectorAll('option[data-temp="1"]'))) {
    opt.remove();
  }
}

function applyModelToUi(modelValue) {
  const val = String(modelValue || "").trim();
  const select = $("select-model");
  removeTempModelOptions();

  if (state.knownModelValues.has(val)) {
    select.value = val;
    $("custom-model-field").classList.add("hidden");
    $("input-custom-model").value = "";
    if (state.triggerMode === "after_chat") {
      renderAfterChatPreview();
    }
    return;
  }

  if (!state.modelsLoaded && val) {
    const tempOpt = document.createElement("option");
    tempOpt.value = val;
    tempOpt.dataset.temp = "1";
    tempOpt.textContent = `${val}（读取账号模型列表中...）`;
    select.insertBefore(tempOpt, select.firstChild);
    select.value = val;
    $("custom-model-field").classList.add("hidden");
    $("input-custom-model").value = "";
    if (state.triggerMode === "after_chat") {
      renderAfterChatPreview();
    }
    return;
  }

  select.value = "__custom__";
  $("custom-model-field").classList.remove("hidden");
  $("input-custom-model").value = val;
  if (state.triggerMode === "after_chat") {
    renderAfterChatPreview();
  }
}

function getSelectedModel() {
  const selected = $("select-model").value;
  if (selected === "__custom__") {
    return $("input-custom-model").value.trim();
  }
  return selected;
}

function renderModelSelectOptions(modelsPayload, preferredModel) {
  const select = $("select-model");
  const known = new Set();
  select.innerHTML = "";

  const tierGroup = document.createElement("optgroup");
  tierGroup.label = "自动档位（由 Antigravity 后台分配）";
  const tiers =
    Array.isArray(modelsPayload.tiers) && modelsPayload.tiers.length > 0
      ? modelsPayload.tiers
      : [
          { id: "", label: "系统默认（自动分配 flash 均衡档）" },
          { id: "flash_lite", label: "自动轻快档（flash_lite，最省额度）" },
          { id: "flash", label: "自动均衡档（flash，速度与质量均衡）" },
          { id: "pro", label: "自动强力档（pro，更细致、耗额较高）" },
        ];
  for (const tier of tiers) {
    const id = String(tier.id ?? "");
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = String(tier.label || id);
    tierGroup.appendChild(opt);
    known.add(id);
  }
  select.appendChild(tierGroup);

  const groupMap = new Map();
  const models = Array.isArray(modelsPayload.models) ? modelsPayload.models : [];
  for (const item of models) {
    const id = String(item.id || "").trim();
    if (!id) {
      continue;
    }
    const groupName = String(item.group || "当前账号可用模型");
    if (!groupMap.has(groupName)) {
      const grp = document.createElement("optgroup");
      grp.label = groupName;
      groupMap.set(groupName, grp);
      select.appendChild(grp);
    }
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = String(item.label || id);
    groupMap.get(groupName).appendChild(opt);
    known.add(id);
  }

  const otherGroup = document.createElement("optgroup");
  otherGroup.label = "其他";
  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "手动输入自定义模型 ID...";
  otherGroup.appendChild(customOpt);
  select.appendChild(otherGroup);

  state.knownModelValues = known;
  state.modelsLoaded = true;
  applyModelToUi(preferredModel);
}

async function loadAvailableModels(forceRefresh = false) {
  const hint = $("model-source-hint");
  const refreshBtn = $("btn-refresh-models");
  const currentChoice = state.modelTouched ? getSelectedModel() : state.savedModel;

  refreshBtn.disabled = true;
  if (forceRefresh) {
    hint.textContent = "正在重新拉取当前账号可用模型...";
  }

  try {
    const data = await callTool("get_models", { refresh: Boolean(forceRefresh) });
    const keepEmptyCustom =
      state.modelTouched &&
      $("select-model").value === "__custom__" &&
      !$("input-custom-model").value.trim();
    const targetModel = state.modelTouched ? getSelectedModel() : state.savedModel || currentChoice;
    renderModelSelectOptions(data, targetModel);
    if (keepEmptyCustom) {
      $("select-model").value = "__custom__";
      $("custom-model-field").classList.remove("hidden");
    }
    hint.textContent = data.note || "模型列表已更新";
  } catch (error) {
    state.modelsLoaded = true;
    const targetModel = state.modelTouched ? getSelectedModel() : state.savedModel;
    applyModelToUi(targetModel);
    hint.textContent = `暂无法读取账号模型列表（${error.message}），仍可使用自动档位或自定义模型 ID`;
  } finally {
    refreshBtn.disabled = false;
  }
}

function applyOverviewToUi(overview) {
  if (!overview || typeof overview !== "object" || !overview.status) {
    return;
  }
  state.initialOverviewApplied = true;

  if (overview.plugin && overview.plugin.version) {
    $("version-badge").textContent = `v${overview.plugin.version}`;
  }
  renderLiveStatus(overview.liveStatus);

  const st = overview.status;
  $("stat-pending").textContent = String(st.pendingCount);
  $("stat-processed").textContent = String(st.processedCount);
  $("stat-projects").textContent = String(st.projectMemoryCount);
  $("stat-last").textContent = formatLocalTime(st.lastConsolidatedAt) || "尚未整理";

  const sc = overview.schedule || {};
  const triggerMode = sc.triggerMode === "after_chat" ? "after_chat" : "scheduled";

  $("input-tz").value = sc.timeZone || "Asia/Shanghai";
  $("input-cron").value = sc.cronExpr || "0 8-20 * * *";
  $("quiet-enabled").checked = Boolean(sc.quietEnabled);
  $("quiet-start").value = String(sc.quietStart ?? 21);
  $("quiet-end").value = String(sc.quietEnd ?? 8);
  $("after-quiet-start").value = String(sc.quietStart ?? 21);
  $("after-quiet-end").value = String(sc.quietEnd ?? 8);
  $("daily-hour").value = String(sc.dailyHour ?? 20);

  const minVal = String(sc.dailyMinute ?? 0);
  const minSel = $("daily-minute");
  if (!Array.from(minSel.options).some((o) => o.value === minVal)) {
    const extra = document.createElement("option");
    extra.value = minVal;
    extra.textContent = `${pad2(minVal)} 分`;
    minSel.appendChild(extra);
  }
  minSel.value = minVal;

  applyDebounceToUi(sc.debounceSeconds ?? 120);
  $("switch-trigger-on-idle").checked = sc.triggerOnIdle !== false;
  $("switch-trigger-on-switch").checked = sc.triggerOnSwitch !== false;
  $("switch-respect-quiet").checked = Boolean(sc.respectQuietHours);

  state.savedModel = String(sc.model || "").trim();
  state.modelTouched = false;
  applyModelToUi(state.savedModel);

  $("input-idle-minutes").value = String(sc.idleMinutes ?? 15);
  $("input-max-sessions").value = String(sc.maxSessions ?? 10);

  const cleanupMode = sc.reuseConversation
    ? "reuse"
    : triggerMode === "after_chat" && sc.autoArchive !== false
      ? "auto_archive"
      : "keep_new";
  updateSessionCleanupOptions(triggerMode);
  $("select-session-cleanup").value = cleanupMode;

  setCadenceUi(sc.cadence || "hourly");
  setTriggerModeUi(triggerMode, { fromUserClick: false });

  const select = $("memory-select");
  const prevKey = select.value || state.currentFileKey;
  select.innerHTML = "";
  const files = Array.isArray(overview.files) ? overview.files : [];
  for (const file of files) {
    const opt = document.createElement("option");
    opt.value = file.key;
    opt.textContent = file.label;
    select.appendChild(opt);
  }
  const stillExists = files.some((f) => f.key === prevKey);
  state.currentFileKey = stillExists ? prevKey : "memory_summary.md";
  select.value = state.currentFileKey;
}

async function refreshLiveStatusOnly() {
  try {
    const live = await callTool("get_live_status");
    renderLiveStatus(live);
  } catch {
    // 忽略静默刷新异常
  }
}

async function loadOverview(alsoLoadFile = false) {
  try {
    const data = await callTool("get_overview");
    applyOverviewToUi(data);
    if (alsoLoadFile) {
      await loadMemoryFile(state.currentFileKey);
    }
  } catch (error) {
    showMsg($("schedule-msg"), `读取状态失败：${error.message}`, "err");
  }
}

/**
 * 预约一次防抖自动保存：合并短时间内的连续操作，避免后台服务反复热重载。
 */
function scheduleAutoSave(delayMs = AUTO_SAVE_CLICK_DELAY_MS) {
  if (!state.initialOverviewApplied) {
    return;
  }
  if (state.autoSaveTimer) {
    clearTimeout(state.autoSaveTimer);
  }
  showMsg($("schedule-msg"), "正在自动保存...", "");
  state.autoSaveTimer = setTimeout(() => {
    state.autoSaveTimer = null;
    saveSchedule();
  }, Math.max(0, delayMs));
}

function flushPendingAutoSave() {
  if (!state.autoSaveTimer) {
    return;
  }
  clearTimeout(state.autoSaveTimer);
  state.autoSaveTimer = null;
  saveSchedule();
}

async function saveSchedule() {
  const msg = $("schedule-msg");

  // 若上一笔自动保存还在途中，排队等它结束后再按最新表单值保存一次，杜绝并发乱序覆盖
  if (state.autoSaveInFlight) {
    state.autoSaveQueued = true;
    return;
  }

  const isAfterChat = state.triggerMode === "after_chat";
  const isInterval =
    state.cadence === "hourly" || state.cadence === "every_2h" || state.cadence === "every_4h";
  const quietEnabled = $("quiet-enabled").checked;
  const respectQuietHours = $("switch-respect-quiet").checked;
  const quietStart = Number(isAfterChat ? $("after-quiet-start").value : $("quiet-start").value);
  const quietEnd = Number(isAfterChat ? $("after-quiet-end").value : $("quiet-end").value);
  const rawDebounceSeconds = getSelectedDebounceSeconds();
  const triggerOnIdle = $("switch-trigger-on-idle").checked;
  const triggerOnSwitch = $("switch-trigger-on-switch").checked;
  const idleMinutes = Number($("input-idle-minutes").value);
  const maxSessions = Number($("input-max-sessions").value);
  const timeZone = $("input-tz").value.trim();
  const cronExpr = $("input-cron").value.trim();
  const model = getSelectedModel();

  const debounceSeconds =
    Number.isInteger(rawDebounceSeconds) && rawDebounceSeconds >= 15 && rawDebounceSeconds <= 3600
      ? rawDebounceSeconds
      : 120;

  if (isAfterChat) {
    if (!triggerOnIdle && !triggerOnSwitch) {
      showMsg(msg, "暂未保存：“停手自动整理”和“切换对话整理”至少需要开启一项", "warn");
      return;
    }
    if (
      triggerOnIdle &&
      (!Number.isInteger(rawDebounceSeconds) || rawDebounceSeconds < 15 || rawDebounceSeconds > 3600)
    ) {
      showMsg(msg, "暂未保存：对话停手等待时间需为 15-3600 之间的整数（秒）", "warn");
      return;
    }
    if (respectQuietHours && quietStart === quietEnd) {
      showMsg(msg, "暂未保存：夜间暂停的起止整点不能相同（全天响应请关闭开关）", "warn");
      return;
    }
  } else {
    if (isInterval && quietEnabled && quietStart === quietEnd) {
      showMsg(msg, "暂未保存：开始休息和恢复运行不能选同一个整点（全天运行请关闭开关）", "warn");
      return;
    }
    if (state.cadence === "custom" && cronExpr.split(/\s+/).filter(Boolean).length !== 5) {
      showMsg(msg, "暂未保存：自定义 Cron 需为 5 段（分 时 日 月 周），填完整后会自动保存", "warn");
      return;
    }
    if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > 1440) {
      showMsg(msg, "暂未保存：闲置等待时间需为 0-1440 之间的整数（分钟）", "warn");
      return;
    }
  }

  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 50) {
    showMsg(msg, "暂未保存：单次最多整理会话数需为 1-50 之间的整数", "warn");
    return;
  }

  if (!timeZone || !/^[A-Za-z0-9_+\-/]+$/.test(timeZone)) {
    showMsg(msg, "暂未保存：时区格式无效（示例：Asia/Shanghai），改好后会自动保存", "warn");
    return;
  }

  if ($("select-model").value === "__custom__" && !model) {
    showMsg(msg, "请输入自定义模型 ID，输入完成后自动保存生效", "warn");
    return;
  }

  const cleanupChoice = $("select-session-cleanup").value;
  const reuseConversation = cleanupChoice === "reuse";
  const autoArchive = isAfterChat && cleanupChoice === "auto_archive";

  state.autoSaveInFlight = true;
  state.autoSaveQueued = false;
  showMsg(msg, "正在自动保存...", "");
  try {
    const data = await callTool("save_schedule", {
      triggerMode: state.triggerMode,
      debounceSeconds,
      triggerOnIdle,
      triggerOnSwitch,
      autoArchive,
      respectQuietHours,
      cadence: state.cadence,
      quietEnabled,
      quietStart,
      quietEnd,
      dailyHour: Number($("daily-hour").value),
      dailyMinute: Number($("daily-minute").value),
      cronExpr,
      timeZone,
      model,
      idleMinutes,
      maxSessions,
      reuseConversation,
    });
    if (data && data.schedule && data.schedule.cronExpr && state.cadence !== "custom") {
      $("input-cron").value = data.schedule.cronExpr;
    }
    state.savedModel = String((data && data.schedule && data.schedule.model) || "").trim();
    state.modelTouched = false;
    if (isAfterChat) {
      renderAfterChatPreview();
    } else {
      renderSchedulePreview();
    }
    const now = new Date();
    const hhmmss = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    showMsg(msg, `已自动保存（${hhmmss}），后台服务约 10 秒内自动生效。`, "ok");

    if (state.reloadTimer) {
      clearTimeout(state.reloadTimer);
    }
    state.reloadTimer = setTimeout(refreshLiveStatusOnly, 11500);
  } catch (error) {
    showMsg(msg, `自动保存失败：${error.message}`, "err");
  } finally {
    state.autoSaveInFlight = false;
    if (state.autoSaveQueued) {
      state.autoSaveQueued = false;
      saveSchedule();
    }
  }
}

function updateDirtyUi() {
  const badge = $("dirty-badge");
  if (badge) {
    badge.classList.toggle("hidden", !state.dirty);
  }
}

function syncMemoryPreview() {
  const preview = $("memory-preview");
  if (!preview) {
    return;
  }
  preview.innerHTML = renderMarkdown($("memory-editor").value);
}

function setMemoryViewMode(nextMode, options = {}) {
  const normalized =
    nextMode === "edit" || nextMode === "split" ? nextMode : "preview";
  state.memoryViewMode = normalized;

  for (const btn of document.querySelectorAll(".mode-tab")) {
    const active = btn.dataset.viewMode === normalized;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  }

  const workspace = $("memory-workspace");
  workspace.classList.remove("mode-preview", "mode-edit", "mode-split");
  workspace.classList.add(`mode-${normalized}`);

  const hint = $("view-mode-hint");
  if (normalized === "preview") {
    hint.textContent = "当前为 Markdown 渲染视图";
    syncMemoryPreview();
  } else if (normalized === "split") {
    hint.textContent = "左侧编辑源码，右侧实时渲染预览";
    syncMemoryPreview();
  } else {
    hint.textContent = "当前为纯文本源码编辑模式";
  }

  if (options.focusEditor && normalized !== "preview") {
    $("memory-editor").focus();
  }
}

async function openExternalLink(url) {
  if (!url) {
    return;
  }
  try {
    await mcpApp.openLink({ url });
    return;
  } catch {
    // 宿主不支持 openLink 时退回到浏览器默认打开行为
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function handleMarkdownLinkClick(ev) {
  const anchor = ev.target && ev.target.closest ? ev.target.closest('a[data-md-link="1"]') : null;
  if (!anchor) {
    return;
  }
  const href = anchor.getAttribute("href");
  if (!href || !/^https?:\/\//i.test(href)) {
    return;
  }
  ev.preventDefault();
  openExternalLink(href);
}

async function loadMemoryFile(key) {
  const msg = $("editor-msg");
  showMsg(msg, "读取中...", "");
  try {
    const data = await callTool("get_memory_file", { key });
    state.currentFileKey = data.key;
    state.dirty = false;
    $("memory-editor").value = data.content;
    $("file-path-label").textContent = data.path;
    updateCharCount();
    updateDirtyUi();
    if (state.memoryViewMode !== "edit") {
      syncMemoryPreview();
    }
    showMsg(msg, "", "");
  } catch (error) {
    showMsg(msg, `读取失败：${error.message}`, "err");
  }
}

function updateCharCount() {
  const length = $("memory-editor").value.trim().length;
  const label = $("file-chars-label");
  const isSummary = state.currentFileKey === "memory_summary.md";
  const budget = isSummary ? 1800 : 3500;

  if (length > budget) {
    const tip = isSummary
      ? "建议全局摘要保持在 1800 字以内，无需写入项目目录"
      : "已超建议预算，下次后台整理时将自动去重瘦身";
    label.textContent = `${length} / ${budget} 字（${tip}）`;
    label.style.color = "var(--ma-warn)";
  } else {
    label.textContent = `${length} / ${budget} 字`;
    label.style.color = "";
  }
}

async function saveMemoryFile() {
  const btn = $("btn-save-file");
  const msg = $("editor-msg");
  btn.disabled = true;
  showMsg(msg, "正在保存...", "");
  try {
    const data = await callTool("save_memory_file", {
      key: state.currentFileKey,
      content: $("memory-editor").value,
    });
    state.dirty = false;
    updateDirtyUi();
    showMsg(msg, `已保存（${data.charCount} 字）`, "ok");
  } catch (error) {
    showMsg(msg, `保存失败：${error.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

function switchTab(target) {
  for (const b of document.querySelectorAll(".tab")) {
    const active = b.dataset.tab === target;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  }
  $("panel-schedule").classList.toggle("active", target === "schedule");
  $("panel-history").classList.toggle("active", target === "history");
  $("panel-memories").classList.toggle("active", target === "memories");

  if (target === "history") {
    loadHistory();
  } else if (target === "memories" && !state.dirty) {
    loadMemoryFile(state.currentFileKey);
  }
}

function formatBatchTime(isoText) {
  if (!isoText) {
    return "未知时间";
  }
  const date = new Date(isoText);
  if (Number.isNaN(date.getTime())) {
    return isoText;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}`;
}

function getTriggerMeta(trigger) {
  if (trigger === "after_chat") {
    return { label: "对话后自动", cls: "badge after-chat" };
  }
  if (trigger === "manual") {
    return { label: "手动整理", cls: "badge manual" };
  }
  if (trigger === "legacy") {
    return { label: "历史记录", cls: "badge" };
  }
  return { label: "定时自动", cls: "badge auto" };
}

function formatProjectLabel(projectSlug, workspacePath) {
  if (workspacePath) {
    const cleaned = String(workspacePath).replace(/[\\/]+$/, "");
    const parts = cleaned.split(/[\\/]/);
    const last = parts[parts.length - 1];
    if (last) {
      return last;
    }
  }
  if (projectSlug) {
    return projectSlug.replace(/-[0-9a-f]{8}$/i, "");
  }
  return "通用对话";
}

async function copyConversationId(conversationId, btn) {
  if (!conversationId) {
    return;
  }
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(conversationId);
      copied = true;
    }
  } catch {
    // 沙箱 iframe 下回退到 textarea 选区复制
  }

  if (!copied) {
    const ta = document.createElement("textarea");
    ta.value = conversationId;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    ta.remove();
  }

  const prev = btn.textContent;
  btn.textContent = copied ? "已复制 ID" : conversationId.slice(0, 8);
  setTimeout(() => {
    btn.textContent = prev;
  }, 1800);
}

async function jumpToMemoryFile(fileKey) {
  state.currentFileKey = fileKey;
  state.dirty = false;
  const select = $("memory-select");
  if (!Array.from(select.options).some((opt) => opt.value === fileKey)) {
    await loadOverview(false);
  }
  select.value = fileKey;
  switchTab("memories");
  await loadMemoryFile(fileKey);
}

async function toggleRawPreview(fileName, btn, previewEl) {
  if (!previewEl.classList.contains("hidden")) {
    previewEl.classList.add("hidden");
    btn.textContent = "查看提炼笔记";
    return;
  }

  if (state.rawCache.has(fileName)) {
    previewEl.innerHTML = renderMarkdown(state.rawCache.get(fileName));
    previewEl.classList.remove("hidden");
    btn.textContent = "收起笔记";
    return;
  }

  btn.disabled = true;
  btn.textContent = "读取中...";
  try {
    const data = await callTool("get_raw_memory", { file: fileName });
    state.rawCache.set(fileName, data.content);
    previewEl.innerHTML = renderMarkdown(data.content);
    previewEl.classList.remove("hidden");
    btn.textContent = "收起笔记";
  } catch (error) {
    previewEl.textContent = `读取失败：${error.message}`;
    previewEl.classList.remove("hidden");
    btn.textContent = "收起笔记";
  } finally {
    btn.disabled = false;
  }
}

function renderHistory(data) {
  const summaryEl = $("history-summary");
  const listEl = $("history-list");
  const batches = Array.isArray(data.batches) ? data.batches : [];

  summaryEl.textContent = `共记录 ${batches.length} 批整理`;
  listEl.innerHTML = "";

  if (batches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "还没有整理记录；等有新对话完成首次整理后，这里会自动按批次展示每次提炼结果。";
    listEl.appendChild(empty);
    return;
  }

  for (let idx = 0; idx < batches.length; idx += 1) {
    const batch = batches[idx];
    const details = document.createElement("details");
    details.className = "batch-card";
    if (idx === 0) {
      details.open = true;
    }

    const summary = document.createElement("summary");
    summary.className = "batch-summary";

    const topRow = document.createElement("div");
    topRow.className = "batch-top";

    const timeSpan = document.createElement("span");
    timeSpan.className = "batch-time";
    timeSpan.textContent = formatBatchTime(batch.completedAt);

    const badges = document.createElement("div");
    badges.className = "batch-badges";

    const trig = getTriggerMeta(batch.trigger);
    const trigBadge = document.createElement("span");
    trigBadge.className = trig.cls;
    trigBadge.textContent = trig.label;
    badges.appendChild(trigBadge);

    const countBadge = document.createElement("span");
    countBadge.className = "badge";
    countBadge.textContent = `整理 ${batch.sessionCount} 场 · 提炼 ${batch.extractedCount} 份`;
    badges.appendChild(countBadge);

    topRow.appendChild(timeSpan);
    topRow.appendChild(badges);

    const projectNames = [];
    for (const s of batch.sessions || []) {
      const name = formatProjectLabel(s.projectSlug, s.workspacePath);
      if (!projectNames.includes(name)) {
        projectNames.push(name);
      }
    }
    const metaRow = document.createElement("div");
    metaRow.className = "batch-meta";
    metaRow.textContent = `涉及项目：${projectNames.join("、") || "通用"}`;

    summary.appendChild(topRow);
    summary.appendChild(metaRow);
    details.appendChild(summary);

    const body = document.createElement("div");
    body.className = "batch-body";

    const filesSection = document.createElement("div");
    const filesTitle = document.createElement("div");
    filesTitle.className = "batch-section-title";
    filesTitle.textContent =
      batch.trigger === "legacy" ? "关联记忆文件（点击跳转查看）" : "本批更新的记忆文件（点击跳转查看）";
    filesSection.appendChild(filesTitle);

    const filePills = document.createElement("div");
    filePills.className = "file-pills";
    const updatedFiles = Array.isArray(batch.updatedFiles) ? batch.updatedFiles : [];
    if (updatedFiles.length === 0) {
      const none = document.createElement("span");
      none.className = "muted";
      none.textContent = "本批未改动记忆文件（会话无新增长期价值内容）";
      filePills.appendChild(none);
    } else {
      for (const f of updatedFiles) {
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = f.exists ? "file-pill" : "file-pill missing";
        pill.textContent = f.key;
        if (f.exists) {
          pill.title = `前往“记忆文件”页打开 ${f.key}`;
          pill.addEventListener("click", () => jumpToMemoryFile(f.key));
        } else {
          pill.disabled = true;
          pill.title = "该文件已被移除";
        }
        filePills.appendChild(pill);
      }
    }
    filesSection.appendChild(filePills);
    body.appendChild(filesSection);

    const sessionsSection = document.createElement("div");
    const sessionsTitle = document.createElement("div");
    sessionsTitle.className = "batch-section-title";
    sessionsTitle.textContent = "本批处理的对话";
    sessionsSection.appendChild(sessionsTitle);

    const sessionList = document.createElement("div");
    sessionList.className = "session-list";
    for (const s of batch.sessions || []) {
      const card = document.createElement("div");
      card.className = "session-item";

      const row = document.createElement("div");
      row.className = "session-row";

      const left = document.createElement("div");
      const titleDiv = document.createElement("div");
      titleDiv.className = "session-title";
      const projName = formatProjectLabel(s.projectSlug, s.workspacePath);
      const shortId = String(s.conversationId || "").slice(0, 8);
      titleDiv.textContent = `${projName} · 会话 ${shortId}`;
      left.appendChild(titleDiv);

      if (s.workspacePath) {
        const pathDiv = document.createElement("div");
        pathDiv.className = "session-path";
        pathDiv.textContent = s.workspacePath;
        left.appendChild(pathDiv);
      }
      row.appendChild(left);

      const right = document.createElement("div");
      right.className = "batch-badges";
      const previewBox = document.createElement("div");
      previewBox.className = "raw-preview md-body hidden";

      if (s.conversationId) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "ghost-btn sm";
        copyBtn.textContent = "复制会话 ID";
        copyBtn.title = `复制完整会话 ID：${s.conversationId}`;
        copyBtn.addEventListener("click", () => copyConversationId(s.conversationId, copyBtn));
        right.appendChild(copyBtn);
      }

      if (s.rawExists && s.rawMemoryFile) {
        const rawBtn = document.createElement("button");
        rawBtn.type = "button";
        rawBtn.className = "ghost-btn sm";
        rawBtn.textContent = "查看提炼笔记";
        rawBtn.addEventListener("click", () => toggleRawPreview(s.rawMemoryFile, rawBtn, previewBox));
        right.appendChild(rawBtn);
      } else {
        const skipBadge = document.createElement("span");
        skipBadge.className = "badge";
        skipBadge.textContent = s.extracted ? "笔记已归档或移除" : "无长期价值跳过";
        right.appendChild(skipBadge);
      }

      row.appendChild(right);
      card.appendChild(row);
      card.appendChild(previewBox);
      sessionList.appendChild(card);
    }

    sessionsSection.appendChild(sessionList);
    body.appendChild(sessionsSection);
    details.appendChild(body);
    listEl.appendChild(details);
  }
}

async function loadHistory() {
  const summaryEl = $("history-summary");
  summaryEl.textContent = "正在加载历次整理记录...";
  try {
    const data = await callTool("get_history");
    state.rawCache.clear();
    renderHistory(data);
  } catch (error) {
    summaryEl.textContent = `读取整理记录失败：${error.message}`;
  }
}

async function checkForUpdate() {
  const btn = $("btn-check-update");
  const banner = $("update-banner");
  const title = $("update-title");
  const detail = $("update-detail");
  const applyBtn = $("btn-apply-update");

  btn.disabled = true;
  btn.textContent = "检查中...";
  banner.classList.remove("hidden", "has-update");
  applyBtn.classList.add("hidden");
  title.textContent = "正在连接 GitHub 检查最新版本...";
  detail.textContent = "";

  try {
    const data = await callTool("check_update");
    if (!data.ok) {
      title.textContent = "检查更新失败";
      detail.textContent = data.error || "未知网络错误";
      return;
    }

    if (data.hasUpdate) {
      banner.classList.add("has-update");
      title.textContent = `发现新版本 v${data.latestVersion}（当前 v${data.currentVersion}）`;
      detail.textContent = data.latestCommitMessage
        ? `最新变更（${data.latestCommitSha || "main"}）：${data.latestCommitMessage}`
        : "点击右侧按钮可一键无损更新，自动保留记忆文件与自定义设置。";
      applyBtn.classList.remove("hidden");
    } else {
      title.textContent = `当前已是最新版本（v${data.currentVersion}）`;
      detail.textContent = data.latestCommitSha
        ? `远程最新提交：${data.latestCommitSha}${data.latestCommitMessage ? ` · ${data.latestCommitMessage}` : ""}`
        : "无需更新。";
    }
  } catch (error) {
    title.textContent = "检查更新失败";
    detail.textContent = error.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "检查更新";
  }
}

async function applyUpdate() {
  const applyBtn = $("btn-apply-update");
  const checkBtn = $("btn-check-update");
  const title = $("update-title");
  const detail = $("update-detail");

  applyBtn.disabled = true;
  checkBtn.disabled = true;
  applyBtn.textContent = "更新中...";
  title.textContent = "正在从 GitHub 拉取并执行无损更新...";
  detail.textContent = "更新过程会自动保留你原有的记忆文件和自定义定时/模型配置，请稍候。";

  try {
    const data = await callTool("apply_update");
    $("update-banner").classList.remove("has-update");
    applyBtn.classList.add("hidden");
    title.textContent = `已无损更新至 v${data.newVersion}（原 v${data.previousVersion}）`;
    detail.textContent =
      "原有记忆与自定义设置已完整保留；重新打开 Memory Anchor 即可加载最新界面（如后端脚本有更新，可在 Plugins > Installed > memory-anchor > MCP 里点一次 Restart）。";
    $("version-badge").textContent = `v${data.newVersion}`;
  } catch (error) {
    title.textContent = "一键更新失败";
    detail.textContent = error.message;
  } finally {
    applyBtn.disabled = false;
    checkBtn.disabled = false;
    applyBtn.textContent = "一键无损更新";
  }
}

function bindDomEvents() {
  for (const tabBtn of document.querySelectorAll(".tab")) {
    tabBtn.addEventListener("click", () => switchTab(tabBtn.dataset.tab));
  }

  for (const modeCard of document.querySelectorAll(".mode-card")) {
    modeCard.addEventListener("click", () =>
      setTriggerModeUi(modeCard.dataset.triggerMode, { fromUserClick: true })
    );
  }

  for (const segBtn of document.querySelectorAll(".seg-btn")) {
    segBtn.addEventListener("click", () =>
      setCadenceUi(segBtn.dataset.cadence, { fromUserClick: true })
    );
  }

  $("select-debounce").addEventListener("change", () => {
    const isCustom = $("select-debounce").value === "__custom__";
    $("custom-debounce-field").classList.toggle("hidden", !isCustom);
    if (!isCustom) {
      $("input-custom-debounce").value = $("select-debounce").value;
    }
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("input-custom-debounce").addEventListener("input", () => {
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS);
  });
  $("input-custom-debounce").addEventListener("blur", flushPendingAutoSave);

  $("switch-trigger-on-idle").addEventListener("change", () => {
    if (!$("switch-trigger-on-idle").checked && !$("switch-trigger-on-switch").checked) {
      $("switch-trigger-on-idle").checked = true;
      showMsg($("schedule-msg"), "“停手自动整理”和“切换对话整理”至少需要开启一项。", "warn");
      return;
    }
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("switch-trigger-on-switch").addEventListener("change", () => {
    if (!$("switch-trigger-on-switch").checked && !$("switch-trigger-on-idle").checked) {
      $("switch-trigger-on-switch").checked = true;
      showMsg($("schedule-msg"), "“停手自动整理”和“切换对话整理”至少需要开启一项。", "warn");
      return;
    }
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("switch-respect-quiet").addEventListener("change", () => {
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("after-quiet-start").addEventListener("change", () => {
    $("quiet-start").value = $("after-quiet-start").value;
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("after-quiet-end").addEventListener("change", () => {
    $("quiet-end").value = $("after-quiet-end").value;
    renderAfterChatPreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("select-session-cleanup").addEventListener("change", () => {
    if (state.triggerMode === "after_chat") {
      renderAfterChatPreview();
    }
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });

  for (const chip of document.querySelectorAll(".chip")) {
    chip.addEventListener("click", () => {
      const preset = chip.dataset.preset;
      if (preset === "off") {
        $("quiet-enabled").checked = false;
      } else {
        const [s, e] = preset.split("-");
        $("quiet-enabled").checked = true;
        $("quiet-start").value = s;
        $("quiet-end").value = e;
        $("after-quiet-start").value = s;
        $("after-quiet-end").value = e;
      }
      renderSchedulePreview();
      scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
    });
  }

  initTimeSelects();

  $("quiet-enabled").addEventListener("change", () => {
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("quiet-start").addEventListener("change", () => {
    $("after-quiet-start").value = $("quiet-start").value;
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("quiet-end").addEventListener("change", () => {
    $("after-quiet-end").value = $("quiet-end").value;
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("daily-hour").addEventListener("change", () => {
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("daily-minute").addEventListener("change", () => {
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("input-tz").addEventListener("input", () => {
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS);
  });
  $("input-tz").addEventListener("blur", flushPendingAutoSave);
  $("input-cron").addEventListener("input", () => {
    renderSchedulePreview();
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS);
  });
  $("input-cron").addEventListener("blur", flushPendingAutoSave);

  $("input-idle-minutes").addEventListener("input", () =>
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS)
  );
  $("input-idle-minutes").addEventListener("blur", flushPendingAutoSave);
  $("input-max-sessions").addEventListener("input", () =>
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS)
  );
  $("input-max-sessions").addEventListener("blur", flushPendingAutoSave);

  $("select-model").addEventListener("change", () => {
    state.modelTouched = true;
    const isCustom = $("select-model").value === "__custom__";
    $("custom-model-field").classList.toggle("hidden", !isCustom);
    if (state.triggerMode === "after_chat") {
      renderAfterChatPreview();
    }
    if (isCustom && !$("input-custom-model").value.trim()) {
      showMsg($("schedule-msg"), "请输入自定义模型 ID，输入完成后自动保存生效", "warn");
      $("input-custom-model").focus();
      return;
    }
    scheduleAutoSave(AUTO_SAVE_CLICK_DELAY_MS);
  });
  $("input-custom-model").addEventListener("input", () => {
    state.modelTouched = true;
    if (state.triggerMode === "after_chat") {
      renderAfterChatPreview();
    }
    scheduleAutoSave(AUTO_SAVE_TYPING_DELAY_MS);
  });
  $("input-custom-model").addEventListener("blur", flushPendingAutoSave);
  $("btn-refresh-models").addEventListener("click", () => loadAvailableModels(true));

  showMsg($("schedule-msg"), AUTO_SAVE_IDLE_HINT, "");
  $("btn-refresh").addEventListener("click", () => {
    loadOverview($("panel-memories").classList.contains("active"));
    if ($("panel-history").classList.contains("active")) {
      loadHistory();
    }
  });
  $("btn-check-update").addEventListener("click", checkForUpdate);
  $("btn-apply-update").addEventListener("click", applyUpdate);
  $("btn-close-update").addEventListener("click", () => {
    $("update-banner").classList.add("hidden");
  });

  $("memory-select").addEventListener("change", (ev) => loadMemoryFile(ev.target.value));
  $("btn-reload-file").addEventListener("click", () => loadMemoryFile(state.currentFileKey));
  $("btn-save-file").addEventListener("click", saveMemoryFile);

  for (const modeBtn of document.querySelectorAll(".mode-tab")) {
    modeBtn.addEventListener("click", () =>
      setMemoryViewMode(modeBtn.dataset.viewMode, { focusEditor: true })
    );
  }
  setMemoryViewMode(state.memoryViewMode);

  $("memory-preview").addEventListener("click", handleMarkdownLinkClick);
  $("history-list").addEventListener("click", handleMarkdownLinkClick);

  $("memory-editor").addEventListener("input", () => {
    state.dirty = true;
    updateCharCount();
    updateDirtyUi();
    if (state.memoryViewMode === "split") {
      syncMemoryPreview();
    }
  });
  $("memory-editor").addEventListener("scroll", () => {
    if (state.memoryViewMode !== "split") {
      return;
    }
    const editor = $("memory-editor");
    const preview = $("memory-preview");
    const maxEditorScroll = editor.scrollHeight - editor.clientHeight;
    const maxPreviewScroll = preview.scrollHeight - preview.clientHeight;
    if (maxEditorScroll > 0 && maxPreviewScroll > 0) {
      preview.scrollTop = (editor.scrollTop / maxEditorScroll) * maxPreviewScroll;
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (
      $("panel-memories").classList.contains("active") &&
      (ev.ctrlKey || ev.metaKey) &&
      ev.key.toLowerCase() === "s"
    ) {
      ev.preventDefault();
      saveMemoryFile();
    }
  });
}

async function bootstrap() {
  bindDomEvents();

  // 先注册回调再 connect，避免漏收宿主推送的首次 toolresult 与主题变化
  mcpApp.ontoolresult = (result) => {
    if (result && result.structuredContent && result.structuredContent.status) {
      applyOverviewToUi(result.structuredContent);
    }
  };

  mcpApp.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  await mcpApp.connect();
  applyHostContext(mcpApp.getHostContext());

  // 并发拉取模型列表；若宿主尚未通过 ontoolresult 下发初始总览则主动拉一次
  loadAvailableModels(false);
  if (!state.initialOverviewApplied) {
    await loadOverview(false);
  }
}

bootstrap().catch((err) => {
  showMsg($("schedule-msg"), `初始化连接失败：${err.message}`, "err");
});
