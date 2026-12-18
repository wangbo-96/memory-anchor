# 长期记忆使用规则（memory-anchor）

本机启用了 `memory-anchor` 仿 Codex 双轨制本地长期记忆系统，记忆文件统一存放在用户主目录下的 `.gemini/memories/`（即 `~/.gemini/memories/`）：

1. **职责分工**
   - `AGENTS.md` / `GEMINI.md` 存放人工定义的硬性规范，优先级最高。
   - `~/.gemini/memories/` 存放从历史对话中自动沉淀的软经验、偏好与避坑记录：
     - `memory_summary.md`：精简目录与核心摘要，每次新会话启动时已自动注入。
     - `MEMORY.md`：跨项目全局详细记忆，需要深入查阅时按需读取。
     - `projects/<project-slug>.md`：单个工作区的专属详细记忆，需要时按需读取。

2. **使用原则**
   - 长期记忆只是历史经验参考；如果它与当前仓库里的真实代码、文件现状或用户最新明确要求冲突，始终以当前代码和用户最新要求为准，切勿盲从过时记忆。
   - 不要每次对话都把所有记忆文件全读一遍，先看启动时注入的摘要，确实需要细节时再读取对应的 `MEMORY.md` 或 `projects/` 文件。

3. **用户显式要求“记住”或“忘掉”时**
   - 当用户明确说出“记住……”“以后别再……”或“删掉那条记忆”时：
     - 跨项目通用内容直接更新 `~/.gemini/memories/MEMORY.md`；
     - 仅属于当前项目的内容更新 `~/.gemini/memories/projects/<project-slug>.md`；
     - 同步精简更新 `~/.gemini/memories/memory_summary.md`（总长度保持在 2500 字以内）。
   - **安全红线**：严禁将密码、API Key、Token、私钥、Cookie 等敏感凭据写入任何记忆文件。

4. **手动触发整理或查看状态**
   - 当用户要求“整理记忆”“汇总最近对话经验”或“查看记忆状态”时，请读取并使用 `memory-consolidation` 技能执行标准两步整理流程。
