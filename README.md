# Memory Anchor

仿 OpenAI Codex 双轨制架构的 **Antigravity 本地 Markdown 长期记忆插件**，全平台（Windows / macOS / Linux）零第三方依赖，所有记忆纯文本可见、可编辑、自动脱敏。

## 它能做什么

- **开机按门牌号精准发小抄（`SessionStart` 钩子）**：每次开启新对话，自动注入跨项目全局精简摘要（`memory_summary.md`）+ **当前工作区的专属记忆速览**（从 `projects/<slug>.md` 顶部自动提取）+ 其他项目的单行轻量文件名索引；哪怕积累上百个项目，每次启动注入也稳定在约 1,500 字，老项目永不失忆、上下文永不膨胀。
- **下班毫秒级排队（`Stop` 钩子）**：每轮对话结束仅花极短时间登记会话元数据到待整理队列，绝不拖慢聊天，同时自动跳过整理任务本身防止死循环。
- **左侧常驻管理中心 & 右侧辅助栏（官方 MCP App）**：在 Antigravity 桌面端左侧导航栏（`Automations`、`Plugins` 下方）直接提供常驻 **`Memory Anchor`** 按钮一键打开全宽管理页（也支持从右侧栏 `+` 号或 `Plugins` 菜单打开）。一站式切换 **「每次对话后自动整理（轻快实时）」** 与 **「按时间表定期批量整理」** 两种模式，自由组合开关停手自动整理（30 秒 / 1 分钟 / 2 分钟 / 5 分钟 / 10 分钟 / 自定义）与切对话立即触发、完成后自动归档、定时频率、夜间免打扰时段、整理模型（默认轻快档 `flash_lite`，并自动同步当前账号可用的 `Gemini Helium` / `Hydrogen` / `Carbon` / `Neon` / `Orchestrator` / `Claude` 模型随时切换），按批次查看历次整理记录与提炼笔记，实时查看后台状态与日志，并在线检查更新和编辑本地记忆文件。
- **双模式零消耗后台整理 + 两步脱敏整理（内置 Sidecar + 技能手册）**：
  - **每次对话后实时守护（`consolidation_daemon.mjs`）**：后台零模型消耗监听待整理队列，同场多轮续聊自动重置倒计时；支持独立开关“停手超时触发”与“切换新对话立即触发”（自动避开仍在运行的多窗口对话），满足任一已开启条件时立即调用轻快模型精准整理刚才那一场，并支持整理完自动归档隐藏后台会话防刷屏；
  - **按时间表零消耗门卫（`consolidation_gate.mjs`）**：每次到点先花极短时间纯本地检查有没有达到闲置条件的新对话——**没有就直接退出，不启动任何会话、零额度消耗**；有才拉起整理会话；
  - **Phase 1**：自动用正则涂黑密码、API Key、Token 与私钥为 `[REDACTED_SECRET]`，再做二次把关提取看代码看不出来的隐性长期经验；
  - **Phase 2（防膨胀分层治理）**：项目笔记采用“项目速览 + 当前状态黑板（擦旧写新） + 长期避坑字典”三段式结构；`prepare` 自动检测字数预算（超标自动亮黄牌触发瘦身），`complete` 自动将超过 30 天的旧 `raw_memories` 按月装订为 `archive-YYYY-MM.md` 并滚动修剪 `state.json`。

---

## 环境前提

- 已安装 **Antigravity**（App / CLI / IDE）
- 已安装 **Node.js 18+**（`node -v` 可用，零额外 npm 依赖）

---

## 方式一：让新电脑上的 Antigravity 一句话自动安装部署（推荐）

在任意一台新电脑上打开 Antigravity，直接发送：

> 请帮我自动安装并部署这个长期记忆插件仓库：https://github.com/wangbo-96/memory-anchor

### 给 Antigravity Agent 的自动部署标准步骤

如果你是正在帮用户部署本仓库的 Antigravity Agent，请按以下顺序执行：

1. 将仓库克隆到本地临时目录（或使用 `agy plugin install https://github.com/wangbo-96/memory-anchor` 安装插件）。
2. 在仓库根目录执行跨平台一键部署脚本：
   ```bash
   node scripts/deploy.mjs
   ```
   - 该脚本会自动把插件安装到全局目录 `~/.gemini/config/plugins/memory-anchor/`；
   - 自动初始化 `~/.gemini/memories/`（绝不覆盖已有记忆文件）；
   - 自动检测当前电脑的真实用户路径与本地 IANA 时区，在插件内部生成专属定时整理配置 `~/.gemini/config/plugins/memory-anchor/sidecars/consolidator/sidecar.json`（不占用左侧 Automations 列表；默认 **21:00-08:00 夜间免打扰**，仅在每天 `8:00-20:00` 整点检查一次；可通过侧边栏或参数随时自定义）；
   - 如检测到旧版独立 Automations 任务，会自动无损迁移原配置并清理旧目录；
   - 在临时目录执行端到端自检，验证钩子、门卫脚本和脱敏流程正常运行。
   - 如已通过 `agy plugin install` 装好插件，也可直接运行：
     `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only`
3. 严禁直接修改 `~/.gemini/config/config.json` 或替用户私自启用插件。
4. 验证插件已被 Antigravity 发现后，在回复中给出：
   - 插件管理入口链接：`[memory-anchor](customization://memory-anchor)`（若因插件内置定时任务权限审查而处于停用状态，引导用户点此链接确认开启即可）
   - 插件启用后，Antigravity 左侧导航栏会自动出现常驻 **`Memory Anchor`** 按钮（一键打开全宽管理页），也可在右侧栏 `+` 号或 `Plugins` 菜单中打开。

---

## 方式二：终端手动两行部署

### macOS / Linux

```bash
agy plugin install https://github.com/wangbo-96/memory-anchor
node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only
```

### Windows（PowerShell）

```powershell
agy plugin install https://github.com/wangbo-96/memory-anchor
node "$HOME\.gemini\config\plugins\memory-anchor\scripts\deploy.mjs" --setup-automation-only
```

部署完成后，定时整理已内置于插件中（不会在 Automations 列表多出独立条目）。如首次安装因权限审查使插件处于待启用状态，到 **Customizations > Installed** 打开 **`memory-anchor`** 点一下启用即可。

### 常用部署参数（支持随时切换“每次对话后”或“按时间表”模式）

- 切换为 **每次对话后自动整理**（默认轻快档 `flash_lite`，停手 2 分钟或切新对话时触发，完成后自动归档后台会话）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --trigger-mode after_chat --debounce-seconds 120 --model "flash_lite"`
- 仅在切换新对话时触发整理（关闭停手倒计时，避免聊天中途离开被提前整理）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --trigger-mode after_chat --no-trigger-on-idle --trigger-on-switch`
- 自定义对话后整理等待时间与具体模型（例如停手 1 分钟、使用 `gemini-helium-low`，并开启夜间暂停）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --trigger-mode after_chat --debounce-seconds 60 --model "gemini-helium-low" --respect-quiet-hours --quiet-hours "23-8"`
- 切回 **按时间表定期批量整理** 并修改夜间免打扰时段（默认 `21-8`，即 21:00 到次日 8:00 不自动运行；传 `off` 可切回全天运行）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --trigger-mode scheduled --quiet-hours "23-8"`
- 直接指定允许自动运行的白天小时段（例如每天 9:00-22:00 整点运行）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --active-hours "9-22"`
- 直接自定义完整 5 段 cron 表达式（优先级最高，例如每天 20:00 运行一次）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --cron "0 20 * * *"`
- 手动指定 IANA 时区：
  `node scripts/deploy.mjs --tz "Asia/Shanghai"`
- 指定整理使用的模型与策略（可直接传 `agy models` 中的具体模型 ID 如 `gemini-helium-medium`，或传自动档位 `flash_lite` / `flash` / `pro`）：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/deploy.mjs --setup-automation-only --model "gemini-helium-medium" --idle-minutes 30 --max-sessions 15`
- 也可以直接点击 Antigravity 左侧栏常驻的 **`Memory Anchor`** 按钮，在可视化页面中调整全部排期、模型与策略参数，并查看最近调度日志（定时任务已内置在插件内，启停随插件本身控制）。
- 只装插件、不创建定时任务（纯手动整理模式）：
  `node scripts/deploy.mjs --skip-automation`

---

## 数据存放与日常使用

所有记忆文件默认保存在 `~/.gemini/memories/`（Windows 为 `%USERPROFILE%\.gemini\memories\`）：

```text
~/.gemini/memories/
├── memory_summary.md     # 跨项目全局精简摘要（≤1800 字，不含项目目录，每次新会话自动注入）
├── MEMORY.md             # 跨项目全局长期记忆（≤3500 字，可随时手改）
├── projects/             # 各工作区三段式专属记忆（当前工作区的“项目速览”启动自动注入）
├── raw_memories/         # Phase 1 单会话提取底稿（超 30 天自动按月装订为 archive-YYYY-MM.md）
├── pending/              # 待后台整理的会话登记队列
└── state.json            # 已处理会话进度记录（自动滚动保留最近 500 条）
```

- **图形化管理中心（推荐，Antigravity 桌面端）**：直接点击左侧导航栏常驻的 **`Memory Anchor`** 按钮（或右侧栏 `Plugins` 菜单），用开关和下拉框调整夜间免打扰时段、整理模型，查阅历次整理记录，或直接编辑记忆文件。
- **随时手改**：也可以直接用任意编辑器打开 `MEMORY.md` 或 `memory_summary.md` 修改或删除。
- **口头操作**：对话中直接说“记住：……”或“删掉关于……的记忆”。
- **立即整理**：对助手说“立刻整理一下最近的记忆”或输入 `/memory-consolidation`。
- **查看状态**：
  `node ~/.gemini/config/plugins/memory-anchor/scripts/memory_helper.mjs status`

---

## 其他电脑如何无损更新版本

所有更新方式都会**自动保留原有记忆文件（`~/.gemini/memories/`）和该电脑已自定义的定时、免打扰、模型与策略设置**，不会重置你的个性化配置，也无需重新开启已经启用过的定时开关。

### 方式一：在管理界面里一键检查并更新（推荐）
点左侧栏 **`Memory Anchor`** 打开管理页，点右上角的 **检查更新**；检测到 GitHub 有新版本后，直接点 **一键无损更新** 即可。

### 方式二：一句话让 Antigravity 自动更新
在对话框直接发送：
> 请帮我把 memory-anchor 更新到 GitHub 最新版本：https://github.com/wangbo-96/memory-anchor

### 方式三：终端两行无损更新
- 已克隆过仓库的电脑：
  ```bash
  cd memory-anchor
  git pull origin main
  node scripts/deploy.mjs
  ```
- 未保留源码目录的电脑（macOS / Linux）：
  ```bash
  git clone --depth 1 https://github.com/wangbo-96/memory-anchor.git /tmp/memory-anchor-up && node /tmp/memory-anchor-up/scripts/deploy.mjs
  ```
- 未保留源码目录的电脑（Windows PowerShell）：
  ```powershell
  $up = Join-Path $env:TEMP "memory-anchor-up"; if (Test-Path $up) { Remove-Item -Recurse -Force $up }; git clone --depth 1 https://github.com/wangbo-96/memory-anchor.git $up; node "$up\scripts\deploy.mjs"
  ```

*(如果确实想清空自定义定时设置恢复出厂默认值，在 `deploy.mjs` 后加上 `--reset-defaults` 即可。)*

## 校验插件包

```bash
agy plugin validate --strict .
```
