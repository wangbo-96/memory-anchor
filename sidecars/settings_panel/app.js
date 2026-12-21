/**
 * Memory Anchor 侧边栏设置页前端逻辑（纯原生 JS，零第三方依赖）。
 */
(() => {
  const $ = (id) => document.getElementById(id);

  // 使用 window.sidecar.fetch 自动附带安全令牌；脱离宿主独立打开时回退到浏览器 fetch
  function apiFetch(url, options) {
    const fn = window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return fn(url, options);
  }

  // 根据宿主注入的 --background 亮度同步明暗色标记，确保原生下拉框与状态色匹配主题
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
    const r = nums[0] / scale;
    const g = nums[1] / scale;
    const b = nums[2] / scale;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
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
    overview: null,
    currentFileKey: "memory_summary.md",
    dirty: false,
  };

  function padHour(hour) {
    return `${String(hour).padStart(2, "0")}:00`;
  }

  function formatLocalTime(isoText) {
    if (!isoText) {
      return "尚未整理";
    }
    const date = new Date(isoText);
    if (Number.isNaN(date.getTime())) {
      return isoText;
    }
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `${m}-${d} ${hh}:${mm}`;
  }

  function showMsg(el, text, level) {
    el.textContent = text || "";
    el.className = level ? `inline-msg ${level}` : "inline-msg";
  }

  // 初始化 00:00 - 23:00 小时下拉选项
  function initHourSelects() {
    const startSel = $("quiet-start");
    const endSel = $("quiet-end");
    for (let h = 0; h < 24; h += 1) {
      const opt1 = document.createElement("option");
      opt1.value = String(h);
      opt1.textContent = padHour(h);
      startSel.appendChild(opt1);

      const opt2 = document.createElement("option");
      opt2.value = String(h);
      opt2.textContent = padHour(h);
      endSel.appendChild(opt2);
    }
  }

  // 按当前表单值计算 24 小时运行分布与 cron 预览
  function computePreview() {
    const useCustom = $("use-custom-cron").checked;
    const tz = $("input-tz").value.trim() || "Asia/Shanghai";

    if (useCustom) {
      const cron = $("input-cron").value.trim() || "0 8-20 * * *";
      return {
        activeSet: parseActiveHoursPreview(cron),
        previewText: `CRON_TZ=${tz} ${cron}`,
      };
    }

    const quietEnabled = $("quiet-enabled").checked;
    if (!quietEnabled) {
      const all = new Set();
      for (let h = 0; h < 24; h += 1) {
        all.add(h);
      }
      return {
        activeSet: all,
        previewText: `CRON_TZ=${tz} 0 * * * *（全天每小时整点运行）`,
      };
    }

    const start = Number($("quiet-start").value);
    const end = Number($("quiet-end").value);
    const active = [];
    for (let h = 0; h < 24; h += 1) {
      const isQuiet = start < end ? h >= start && h < end : h >= start || h < end;
      if (!isQuiet) {
        active.push(h);
      }
    }
    const cronHours = compressHours(active);
    return {
      activeSet: new Set(active),
      previewText: `CRON_TZ=${tz} 0 ${cronHours} * * *（${padHour(start)} - ${padHour(end)} 休息）`,
    };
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

  function parseActiveHoursPreview(cronText) {
    const set = new Set();
    const fields = cronText.split(/\s+/);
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
    for (const piece of hourField.split(",")) {
      const m = piece.trim().match(/^(\d{1,2})-(\d{1,2})$/);
      if (m) {
        for (let h = Number(m[1]); h <= Number(m[2]) && h < 24; h += 1) {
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

  function renderSchedulePreview() {
    const quietEnabled = $("quiet-enabled").checked;
    const useCustom = $("use-custom-cron").checked;

    $("quiet-controls").classList.toggle("disabled", !quietEnabled || useCustom);
    $("custom-cron-field").style.display = useCustom ? "flex" : "none";

    const { activeSet, previewText } = computePreview();
    const strip = $("hour-strip");
    strip.innerHTML = "";
    for (let h = 0; h < 24; h += 1) {
      const cell = document.createElement("div");
      cell.className = activeSet.has(h) ? "hour-cell active" : "hour-cell";
      cell.textContent = String(h).padStart(2, "0");
      cell.title = activeSet.has(h) ? `${padHour(h)} 整点巡检` : `${padHour(h)} 夜间休息`;
      strip.appendChild(cell);
    }
    $("schedule-preview").textContent = previewText;
  }

  function applyOverviewToUi(overview) {
    state.overview = overview;
    const st = overview.status;
    $("stat-pending").textContent = String(st.pendingCount);
    $("stat-processed").textContent = String(st.processedCount);
    $("stat-projects").textContent = String(st.projectMemoryCount);
    $("stat-last").textContent = formatLocalTime(st.lastConsolidatedAt);

    const sc = overview.schedule;
    $("input-tz").value = sc.timeZone || "Asia/Shanghai";
    $("input-cron").value = sc.cronExpr || "0 8-20 * * *";
    $("quiet-start").value = String(sc.quietStart ?? 21);
    $("quiet-end").value = String(sc.quietEnd ?? 8);

    if (sc.mode === "custom") {
      $("use-custom-cron").checked = true;
      $("quiet-enabled").checked = true;
      $("advanced-box").open = true;
    } else {
      $("use-custom-cron").checked = false;
      $("quiet-enabled").checked = Boolean(sc.quietEnabled);
    }
    renderSchedulePreview();

    // 刷新记忆文件下拉选项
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

    const useCustom = $("use-custom-cron").checked;
    const quietEnabled = $("quiet-enabled").checked;
    const quietStart = Number($("quiet-start").value);
    const quietEnd = Number($("quiet-end").value);
    const timeZone = $("input-tz").value.trim();
    const cronExpr = $("input-cron").value.trim();

    if (!useCustom && quietEnabled && quietStart === quietEnd) {
      showMsg(msg, "开始休息和恢复运行不能选同一个整点（如需全天运行请关闭开关）", "err");
      return;
    }

    btn.disabled = true;
    showMsg(msg, "正在保存...", "");
    try {
      const res = await apiFetch("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: useCustom ? "custom" : "quiet",
          quietEnabled,
          quietStart,
          quietEnd,
          timeZone,
          cronExpr,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `保存失败 (${res.status})`);
      }
      $("input-cron").value = data.schedule.cronExpr;
      renderSchedulePreview();
      showMsg(msg, "已保存！后台调度器约 10 秒内自动生效。", "ok");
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

  // 绑定快捷预设按钮
  for (const chip of document.querySelectorAll(".chip")) {
    chip.addEventListener("click", () => {
      const preset = chip.dataset.preset;
      $("use-custom-cron").checked = false;
      if (preset === "off") {
        $("quiet-enabled").checked = false;
      } else {
        const [s, e] = preset.split("-");
        $("quiet-enabled").checked = true;
        $("quiet-start").value = s;
        $("quiet-end").value = e;
      }
      renderSchedulePreview();
      showMsg($("schedule-msg"), "已应用预设，点“保存并生效”即可写入。", "");
    });
  }

  initHourSelects();

  $("quiet-enabled").addEventListener("change", renderSchedulePreview);
  $("quiet-start").addEventListener("change", renderSchedulePreview);
  $("quiet-end").addEventListener("change", renderSchedulePreview);
  $("use-custom-cron").addEventListener("change", renderSchedulePreview);
  $("input-tz").addEventListener("input", renderSchedulePreview);
  $("input-cron").addEventListener("input", renderSchedulePreview);

  $("btn-save-schedule").addEventListener("click", saveSchedule);
  $("btn-refresh").addEventListener("click", () => loadOverview(true));

  $("memory-select").addEventListener("change", (ev) => {
    loadMemoryFile(ev.target.value);
  });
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
