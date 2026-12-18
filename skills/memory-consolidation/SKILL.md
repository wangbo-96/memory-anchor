---
name: memory-consolidation
description: >-
  执行 memory-anchor 的仿 Codex 两步长期记忆整理流程（Phase 1 单会话脱敏提取 + Phase 2 跨会话合并去重并刷新摘要），
  或查询当前长期记忆队列状态。在后台定时整理任务、或用户要求“整理记忆”“查看记忆状态”时使用。
---

# 长期记忆两步整理手册（memory-consolidation）

本技能用于把已结束的历史对话转化为干净、脱敏、去重、低噪声的本地 Markdown 长期记忆。

- **全局记忆目录**：用户主目录下的 `.gemini/memories/`（Windows 为 `%USERPROFILE%\.gemini\memories\`，macOS/Linux 为 `~/.gemini/memories/`）
- **辅助脚本**：位于本技能目录上级插件根路径中的 `../../scripts/memory_helper.mjs`（全局安装后通常在 `~/.gemini/config/plugins/memory-anchor/scripts/memory_helper.mjs`）

## 安全与格式红线

1. **绝不落盘任何敏感信息**：虽然脚本已做过第一轮正则脱敏，你在阅读和提炼时仍须执行二次人工把关。凡是密码、API Key、Token、私钥、Cookie、数据库连接密码等，一律替换为 `[REDACTED_SECRET]` 或直接丢弃。
2. **遵守 `.ignore` / `.ignores` 限制**：不得读取、引用或记录任何 `.ignore` 或 `.ignores` 目录下的文档内容。
3. **控制体积与噪声**：只记录跨会话真正有复用价值的经验，不记一次性寒暄、临时拼写错误、流水账或已经随手修掉的琐碎过程。
4. **Markdown 格式规范**：所有记忆文档使用简洁中文；表示数值或字母范围时使用短横线 `-`，表示大约时使用中文“约”，避免在正文中裸用英文波浪号。

---

## 执行步骤

### 第 0 步：准备并拉取待整理会话

使用辅助脚本加锁并导出待整理会话摘要到全局记忆目录的 `staging/` 子目录（将 `<helper>` 替换为 `memory_helper.mjs` 的实际绝对路径）：

- **后台定时整理**（默认跳过 15 分钟内仍在活跃的会话）：
  ```bash
  node "<helper>" prepare --idle-minutes 15 --max-sessions 10
  ```
- **用户手动触发整理**（需要立刻整理包括刚聊完的会话时加 `--force`）：
  ```bash
  node "<helper>" prepare --force --max-sessions 10
  ```
- **仅查看记忆库状态**：
  ```bash
  node "<helper>" status
  ```

查看脚本输出的 JSON：
- 若 `status` 为 `"noop"`（没有待整理的新会话）或 `"locked"`（已有另一个整理任务在运行），直接简要汇报状态并结束，不要做多余写入。
- 若 `status` 为 `"ready"`，继续执行 Phase 1 和 Phase 2。

---

### Phase 1：单会话提取与二次脱敏

逐个读取 `staged` 列表中的每一个 `stagingFile`（位于全局记忆目录的 `staging/` 下）：

1. 判断该会话是否包含**值得长期记住**的信息：
   - **用户偏好与纠正**：用户的明确喜好、表达风格要求、工具偏好、对助手行为的纠正。
   - **环境与工具链事实**：本机工具路径、系统特点、常用命令和踩坑环境细节。
   - **项目级经验**：某个具体工作区的架构约定、关键入口、踩过的坑和已确认的设计决策。
2. 若该会话只是纯闲聊、简单百科问答或没有长期价值的内容，直接跳过（无需创建 `raw_memories` 文件，收尾时仍会标记为已处理，避免重复扫描）。
3. 若有长期价值，将提炼后的要点写入全局记忆目录的：
   `raw_memories/YYYY-MM-DD_<conversationId前8位>.md`
   每份原始记忆包含：
   - 来源会话 ID、日期、工作区路径与项目标识（`projectSlug`）
   - 全局可复用要点（用户偏好 / 通用环境与工程经验）
   - 项目专属要点（仅限当前项目有效的内容）

---

### Phase 2：跨会话合并、去重、纠偏与摘要刷新

如果 Phase 1 产出了至少一条新的有效记忆：

1. 读取全局记忆目录中的现有记忆文件：
   - `MEMORY.md`
   - 本批涉及到的项目笔记 `projects/<projectSlug>.md`（如尚不存在则按清晰结构新建）
   - `memory_summary.md`
2. 按四条合并原则更新 `MEMORY.md` 和对应的 `projects/<projectSlug>.md`：
   - **去重合并**：与已有条目含义相同的，合并为更精炼的一条，不要重复堆砌。
   - **以新纠旧**：如果新对话推翻或修正了旧结论，删掉旧条目、保留最新结论。
   - **严分边界**：跨项目通用的放 `MEMORY.md`，只针对单个项目的放 `projects/<projectSlug>.md`。
   - **避免与硬规则重复**：不必把用户全局 `AGENTS.md` 里已经明文写死的规则整段抄进记忆，重点沉淀动态新增的经验和事实。
3. 同步刷新精简摘要 `memory_summary.md`：
   - 只保留最核心、高频的要点和项目索引，总长度严格控制在 2500 字以内（约 4000 字符上限内），保证每次新会话启动注入既精准又轻量。
   - 在“项目记忆目录”小节中列出每个 `projects/<projectSlug>.md` 的工作区名、文件名和一句话主题说明。

---

### 第 3 步：收尾提交与解锁（必须执行）

完成本批全部 staged 会话的处理后，**必须**执行收尾命令记录进度、清理临时队列并释放锁：

```bash
node "<helper>" complete --all-staged
```

如果执行过程中发生不可恢复的错误导致中断，请务必执行解锁命令，避免锁文件长时间残留：

```bash
node "<helper>" release-lock
```

最后用简洁中文汇报本次整理的会话数量、新增或更新了哪些记忆文件，以及是否跳过敏感信息。
