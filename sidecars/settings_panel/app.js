/**
 * Memory Anchor 侧边栏设置页前端逻辑（纯原生 JS，零第三方依赖）。
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const PRESET_MODELS = new Set(["", "flash_lite", "flash", "pro"]);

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
      title.textContent = "内置定时整理：运行中（已隐藏于插件内部）";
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

  function applyModelToUi(modelValue) {
    const val = String(modelValue || "").trim();
    if (PRESET_MODELS.has(val)) {
      $("select-model").value = val;
      $("custom-model-field").classList.add("hidden");
      $("input-custom-model").value = "";
    } else {
      $("select-model").value = "__custom__";
      $("custom-model-field").classList.remove("hidden");
      $("input-custom-model").value = val;
    }
  }

  function getSelectedModel() {
    const selected = $("select-model").value;
    if (selected === "__custom__") {
      return $("input-custom-model").value.trim();
    }
    return selected;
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

    applyModelToUi(sc.model || "");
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

  // 绑定 Tab 切换
  for (const tabBtn of document.querySelectorAll(".tab")) {
    tabBtn.addEventListener("click", () => {
      const target = tabBtn.dataset.tab;
      for (const b of document.querySelectorAll(".tab")) {
        const active = b.dataset.tab === target;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      }
      $("panel-schedule").classList.toggle("active", target === "schedule");
      $("panel-memories").classList.toggle("active", target === "memories");
      if (target === "memories" && !state.dirty) {
        loadMemoryFile(state.currentFileKey);
      }
    });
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
    $("custom-model-field").classList.toggle("hidden", $("select-model").value !== "__custom__");
  });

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
  $("btn-refresh").addEventListener("click", () => loadOverview(true));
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
})();
