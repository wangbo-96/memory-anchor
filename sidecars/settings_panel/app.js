/**
 * Memory Anchor 侧边栏设置页前端逻辑（纯原生 JS，零第三方依赖）。
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const DEFAULT_TIER_VALUES = new Set(["", "flash_lite", "flash", "pro"]);

  function apiFetch(url, options) {
    const fn =
      window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return fn(url, options);
  }

  // 根据宿主注入的 --background 亮度同步明暗色标记，确保原生控件和状态色跟随主题
  function syncThemeScheme() {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background, #f7f7f8)";
    document.documentElement.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();

    const nums = (color.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) {
      return;
    }
    const scale = color.startsWith("color(") ? 1 : 255;
    const luminance = (0.2126 * nums[0] + 0.7152 * nums[1] + 0.0722 * nums[2]) / scale;
    const nextTheme = luminance < 0.5 ? "dark" : "light";
    if (document.documentElement.dataset.theme !== nextTheme) {
      document.documentElement.dataset.theme = nextTheme;
    }
  }

  syncThemeScheme();
  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });

  const state = {
    cadence: "hourly",
    currentFileKey: "memory_summary.md",
    dirty: false,
    reloadTimer: null,
    rawCache: new Map(),
    knownModelValues: new Set(DEFAULT_TIER_VALUES),
    modelsLoaded: false,
    savedModel: "",
    modelTouched: false,
  };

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
    // 调度器日志格式为 "2026-12-21 08:00:00 UTC"，转为标准 ISO 方便浏览器换算本地时间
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
      for (const id of ["quiet-start", "quiet-end", "daily-hour"]) {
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

  function setCadenceUi(nextCadence) {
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

    if (!live || !live.available) {
      dot.className = "status-dot";
      title.textContent = "内置定时整理状态：暂无法连接本地调度服务";
      sub.textContent = "仍可正常修改并保存设置，保存后在 Antigravity 桌面端会自动生效。";
      return;
    }

    if (!live.discovered) {
      dot.className = "status-dot disabled";
      title.textContent = "内置定时整理：尚未初始化";
      sub.textContent = "点下方“保存全部设置并生效”即可在插件内部生成定时整理配置。";
      return;
    }

    if (!live.enabled) {
      dot.className = "status-dot disabled";
      title.textContent = "内置定时整理：待启用（DISABLED）";
      sub.textContent =
        "请在 Customizations > Installed > memory-anchor 页面确认开启插件并批准权限即可启动。";
      return;
    }

    if (live.status === "SIDECAR_STATUS_ERRORED") {
      dot.className = "status-dot error";
      title.textContent = "内置定时整理：已启用但运行异常";
      sub.textContent = live.lastError || "请展开下方日志或检查 Cron 表达式。";
      return;
    }

    if (live.status === "SIDECAR_STATUS_RUNNING") {
      dot.className = "status-dot running";
      title.textContent = "内置定时整理：运行中";
      const parts = [];
      if (live.nextRunUtc) {
        const localNext = formatLocalTime(live.nextRunUtc);
        const localBy = live.willRunByUtc ? formatLocalTime(live.willRunByUtc) : "";
        parts.push(localBy ? `下次巡检：${localNext}（约 ${localBy} 前触发）` : `下次巡检：${localNext}`);
      }
      if (live.activeSchedule) {
        parts.push(`当前生效：${live.activeSchedule}`);
      }
      sub.textContent = parts.join(" · ") || "调度器运行正常。";
      return;
    }

    dot.className = "status-dot running";
    title.textContent = `内置定时整理：已启用（${live.status || "启动中"}）`;
    sub.textContent = live.lastError || "正在初始化调度器...";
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
      return;
    }

    // 模型列表仍在后台加载时，先用临时项占住已保存的具体模型 ID，避免自定义输入框闪现后又收起
    if (!state.modelsLoaded && val) {
      const tempOpt = document.createElement("option");
      tempOpt.value = val;
      tempOpt.dataset.temp = "1";
      tempOpt.textContent = `${val}（读取账号模型列表中...）`;
      select.insertBefore(tempOpt, select.firstChild);
      select.value = val;
      $("custom-model-field").classList.add("hidden");
      $("input-custom-model").value = "";
      return;
    }

    select.value = "__custom__";
    $("custom-model-field").classList.remove("hidden");
    $("input-custom-model").value = val;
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

    // 1. 顶部自动档位分组（跨账号兜底通用）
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

    // 2. 当前账号可用具体模型（按系列分组）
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

    // 3. 底部手动自定义模型 ID 入口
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
      const url = forceRefresh ? "/api/models?refresh=1" : "/api/models";
      const res = await apiFetch(url, { method: "GET" });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `拉取失败 (${res.status})`);
      }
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
    if (overview.plugin && overview.plugin.version) {
      $("version-badge").textContent = `v${overview.plugin.version}`;
    }
    renderLiveStatus(overview.liveStatus);

    const st = overview.status;
    $("stat-pending").textContent = String(st.pendingCount);
    $("stat-processed").textContent = String(st.processedCount);
    $("stat-projects").textContent = String(st.projectMemoryCount);
    $("stat-last").textContent = formatLocalTime(st.lastConsolidatedAt) || "尚未整理";

    const sc = overview.schedule;
    $("input-tz").value = sc.timeZone || "Asia/Shanghai";
    $("input-cron").value = sc.cronExpr || "0 8-20 * * *";
    $("quiet-enabled").checked = Boolean(sc.quietEnabled);
    $("quiet-start").value = String(sc.quietStart ?? 21);
    $("quiet-end").value = String(sc.quietEnd ?? 8);
    $("daily-hour").value = String(sc.dailyHour ?? 20);

    // 每日分钟下拉按 5 分钟步进，若原配置不是 5 的倍数则动态补一项
    const minVal = String(sc.dailyMinute ?? 0);
    const minSel = $("daily-minute");
    if (!Array.from(minSel.options).some((o) => o.value === minVal)) {
      const extra = document.createElement("option");
      extra.value = minVal;
      extra.textContent = `${pad2(minVal)} 分`;
      minSel.appendChild(extra);
    }
    minSel.value = minVal;

    state.savedModel = String(sc.model || "").trim();
    state.modelTouched = false;
    applyModelToUi(state.savedModel);
    $("input-idle-minutes").value = String(sc.idleMinutes ?? 15);
    $("input-max-sessions").value = String(sc.maxSessions ?? 10);
    $("select-reuse").value = sc.reuseConversation ? "true" : "false";

    setCadenceUi(sc.cadence || "hourly");

    const select = $("memory-select");
    const prevKey = select.value || state.currentFileKey;
    select.innerHTML = "";
    for (const file of overview.files) {
      const opt = document.createElement("option");
      opt.value = file.key;
      opt.textContent = file.label;
      select.appendChild(opt);
    }
    const stillExists = overview.files.some((f) => f.key === prevKey);
    state.currentFileKey = stillExists ? prevKey : "memory_summary.md";
    select.value = state.currentFileKey;
  }

  async function refreshLiveStatusOnly() {
    try {
      const res = await apiFetch("/api/live-status", { method: "GET" });
      if (res.ok) {
        renderLiveStatus(await res.json());
      }
    } catch {
      // 忽略静默刷新异常
    }
  }

  async function loadOverview(alsoLoadFile = false) {
    try {
      const res = await apiFetch("/api/overview", { method: "GET" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `加载失败 (${res.status})`);
      }
      applyOverviewToUi(data);
      if (alsoLoadFile) {
        await loadMemoryFile(state.currentFileKey);
      }
    } catch (error) {
      showMsg($("schedule-msg"), `读取状态失败：${error.message}`, "err");
    }
  }

  async function saveSchedule() {
    const btn = $("btn-save-schedule");
    const msg = $("schedule-msg");

    const isInterval =
      state.cadence === "hourly" || state.cadence === "every_2h" || state.cadence === "every_4h";
    const quietEnabled = $("quiet-enabled").checked;
    const quietStart = Number($("quiet-start").value);
    const quietEnd = Number($("quiet-end").value);
    const model = getSelectedModel();

    if (isInterval && quietEnabled && quietStart === quietEnd) {
      showMsg(msg, "开始休息和恢复运行不能选同一个整点（如需全天运行请关闭开关）", "err");
      return;
    }
    if ($("select-model").value === "__custom__" && !model) {
      showMsg(msg, "请填写自定义模型 ID，或切回预设模型档位", "err");
      return;
    }

    btn.disabled = true;
    showMsg(msg, "正在保存...", "");
    try {
      const res = await apiFetch("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cadence: state.cadence,
          quietEnabled,
          quietStart,
          quietEnd,
          dailyHour: Number($("daily-hour").value),
          dailyMinute: Number($("daily-minute").value),
          cronExpr: $("input-cron").value.trim(),
          timeZone: $("input-tz").value.trim(),
          model,
          idleMinutes: Number($("input-idle-minutes").value),
          maxSessions: Number($("input-max-sessions").value),
          reuseConversation: $("select-reuse").value === "true",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `保存失败 (${res.status})`);
      }
      $("input-cron").value = data.schedule.cronExpr;
      state.savedModel = String(data.schedule.model || "").trim();
      state.modelTouched = false;
      renderSchedulePreview();
      showMsg(msg, "已保存！后台调度器约 10 秒内自动热重载，状态条即将自动刷新。", "ok");

      if (state.reloadTimer) {
        clearTimeout(state.reloadTimer);
      }
      state.reloadTimer = setTimeout(refreshLiveStatusOnly, 11500);
    } catch (error) {
      showMsg(msg, `保存失败：${error.message}`, "err");
    } finally {
      btn.disabled = false;
    }
  }

  async function loadMemoryFile(key) {
    const msg = $("editor-msg");
    showMsg(msg, "读取中...", "");
    try {
      const res = await apiFetch(`/api/memory-file?key=${encodeURIComponent(key)}`, {
        method: "GET",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `读取失败 (${res.status})`);
      }
      state.currentFileKey = data.key;
      state.dirty = false;
      $("memory-editor").value = data.content;
      $("file-path-label").textContent = data.path;
      updateCharCount();
      showMsg(msg, "", "");
    } catch (error) {
      showMsg(msg, `读取失败：${error.message}`, "err");
    }
  }

  function updateCharCount() {
    const length = $("memory-editor").value.length;
    const label = $("file-chars-label");
    if (state.currentFileKey === "memory_summary.md" && length > 2500) {
      label.textContent = `${length} 字（建议摘要保持在 2500 字以内）`;
      label.style.color = "var(--ma-warn)";
    } else {
      label.textContent = `${length} 字`;
      label.style.color = "";
    }
  }

  async function saveMemoryFile() {
    const btn = $("btn-save-file");
    const msg = $("editor-msg");
    btn.disabled = true;
    showMsg(msg, "正在保存...", "");
    try {
      const res = await apiFetch("/api/memory-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: state.currentFileKey,
          content: $("memory-editor").value,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `保存失败 (${res.status})`);
      }
      state.dirty = false;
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

  function openOriginalConversation(conversationId, btn) {
    if (!conversationId) {
      return;
    }
    if (window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.toggleConversation === "function") {
      window.sidecar.ui.toggleConversation(conversationId);
      return;
    }
    const prevText = btn.textContent;
    btn.textContent = "需在桌面端打开";
    setTimeout(() => {
      btn.textContent = prevText;
    }, 2000);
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
      previewEl.textContent = state.rawCache.get(fileName);
      previewEl.classList.remove("hidden");
      btn.textContent = "收起笔记";
      return;
    }

    btn.disabled = true;
    btn.textContent = "读取中...";
    try {
      const res = await apiFetch(`/api/raw-memory?file=${encodeURIComponent(fileName)}`, {
        method: "GET",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `读取失败 (${res.status})`);
      }
      state.rawCache.set(fileName, data.content);
      previewEl.textContent = data.content;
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

      // 汇总本批涉及的项目名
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

      // 1. 本批更新的记忆文件（可点击跳转编辑）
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

      // 2. 本批整理的会话清单与原始提炼笔记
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
        const previewPre = document.createElement("pre");
        previewPre.className = "raw-preview hidden";

        if (s.conversationId) {
          const jumpBtn = document.createElement("button");
          jumpBtn.type = "button";
          jumpBtn.className = "ghost-btn sm";
          jumpBtn.textContent = "跳转对话";
          jumpBtn.title = `打开原对话 ${s.conversationId}`;
          jumpBtn.addEventListener("click", () => openOriginalConversation(s.conversationId, jumpBtn));
          right.appendChild(jumpBtn);
        }

        if (s.rawExists && s.rawMemoryFile) {
          const rawBtn = document.createElement("button");
          rawBtn.type = "button";
          rawBtn.className = "ghost-btn sm";
          rawBtn.textContent = "查看提炼笔记";
          rawBtn.addEventListener("click", () => toggleRawPreview(s.rawMemoryFile, rawBtn, previewPre));
          right.appendChild(rawBtn);
        } else {
          const skipBadge = document.createElement("span");
          skipBadge.className = "badge";
          skipBadge.textContent = s.extracted ? "笔记已归档或移除" : "无长期价值跳过";
          right.appendChild(skipBadge);
        }

        row.appendChild(right);
        card.appendChild(row);
        card.appendChild(previewPre);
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
      const res = await apiFetch("/api/history", { method: "GET" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `加载失败 (${res.status})`);
      }
      state.rawCache.clear();
      renderHistory(data);
    } catch (error) {
      summaryEl.textContent = `读取整理记录失败：${error.message}`;
    }
  }

  // 绑定 Tab 切换
  for (const tabBtn of document.querySelectorAll(".tab")) {
    tabBtn.addEventListener("click", () => switchTab(tabBtn.dataset.tab));
  }

  // 绑定频率分段按钮
  for (const segBtn of document.querySelectorAll(".seg-btn")) {
    segBtn.addEventListener("click", () => setCadenceUi(segBtn.dataset.cadence));
  }

  // 绑定免打扰快捷预设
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
      }
      renderSchedulePreview();
      showMsg($("schedule-msg"), "已应用预设，点“保存全部设置并生效”即可写入。", "");
    });
  }

  initTimeSelects();

  $("quiet-enabled").addEventListener("change", renderSchedulePreview);
  $("quiet-start").addEventListener("change", renderSchedulePreview);
  $("quiet-end").addEventListener("change", renderSchedulePreview);
  $("daily-hour").addEventListener("change", renderSchedulePreview);
  $("daily-minute").addEventListener("change", renderSchedulePreview);
  $("input-tz").addEventListener("input", renderSchedulePreview);
  $("input-cron").addEventListener("input", renderSchedulePreview);

  $("select-model").addEventListener("change", () => {
    state.modelTouched = true;
    $("custom-model-field").classList.toggle("hidden", $("select-model").value !== "__custom__");
  });
  $("input-custom-model").addEventListener("input", () => {
    state.modelTouched = true;
  });
  $("btn-refresh-models").addEventListener("click", () => loadAvailableModels(true));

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
      const res = await apiFetch("/api/check-update", { method: "GET" });
      const data = await res.json();
      if (!data.ok) {
        title.textContent = "检查更新失败";
        detail.textContent = data.error || "未知网络错误";
        return;
      }

      if (data.hasUpdate) {
        banner.classList.add("has-update");
        title.textContent = `发现新版本 v${data.latestVersion}（当前 v${data.currentVersion}）`;
        const extra = data.latestCommitMessage
          ? `最新变更（${data.latestCommitSha || "main"}）：${data.latestCommitMessage}`
          : "点击右侧按钮可一键无损更新，自动保留记忆文件与自定义设置。";
        detail.textContent = extra;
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
      const res = await apiFetch("/api/apply-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `更新失败 (${res.status})`);
      }

      $("update-banner").classList.remove("has-update");
      applyBtn.classList.add("hidden");
      title.textContent = `已无损更新至 v${data.newVersion}（原 v${data.previousVersion}）`;
      detail.textContent = "原有记忆与自定义设置已完整保留；后台服务约 10 秒内自动重载，点击刷新即可加载最新界面。";
      $("version-badge").textContent = `v${data.newVersion}`;
      setTimeout(() => loadOverview(false), 3000);
    } catch (error) {
      title.textContent = "一键更新失败";
      detail.textContent = error.message;
    } finally {
      applyBtn.disabled = false;
      checkBtn.disabled = false;
      applyBtn.textContent = "一键无损更新";
    }
  }

  $("btn-save-schedule").addEventListener("click", saveSchedule);
  $("btn-refresh").addEventListener("click", () => {
    loadOverview(true);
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

  $("memory-editor").addEventListener("input", () => {
    state.dirty = true;
    updateCharCount();
  });
  $("memory-editor").addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      saveMemoryFile();
    }
  });

  loadOverview(true);
  loadAvailableModels(false);
})();
