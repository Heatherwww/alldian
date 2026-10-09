# Alldian

Alldian 是一个 Obsidian AI 助手插件：可以直接通过 **OpenAI 兼容 HTTP 接口**对话，DeepSeek、Kimi、GLM、通义、Groq、OpenRouter、Ollama、LM Studio 等任何兼容 `POST /chat/completions` 的服务都能接入。

没有 API Key 的订阅用户（ChatGPT Plus/Pro 等）也可以用：Alldian 能**驱动本机已登录的 Codex CLI** 作为后端，见下文「订阅用户（无 API Key）：CLI 后端」。

## 功能

- **双后端架构**：每个服务商可选「OpenAI 兼容接口」或「本机 Codex CLI 后端」；聊天视图顶部随时切换
- **侧边栏聊天**：右侧边栏对话视图，流式输出并以 Markdown 渲染（标题/加粗/列表/代码块/表格/引用均有排版样式）；回复文本可选中复制，hover 气泡有「复制」按钮一键复制 Markdown 原文；支持多会话标签页（新建 / 切换 / 删除），会话历史持久化在插件 `data.json` 中
- **并行会话与生成状态**：生成按会话隔离——一个会话在生成时可随时切换或新建会话继续提问；生成中的会话标签有跳动圆点标记，发送后立刻显示「正在生成…（Ns）」耗时指示，切回会话流式内容接着渲染。标签页只显示编号（`#1`、`#2`…，完整标题 hover 显示），最多同时打开 5 个会话，超出自动关闭最旧的
- **顶部工具条**：聊天视图顶部可直接切换服务商与模型（含「自定义…」手动输入），并有 **YOLO 开关**——开启后写类工具自动批准，不再逐次弹窗
- **选中提问（选中即问）**：在笔记里用鼠标选中内容，输入框上方立刻出现「选区：…」chip（可见即确认，点 × 可移除）；之后点击聊天框选区消失也没关系，发送时选区自动作为引用带上，发完自动清除。也可以用 `Ctrl/Cmd+Shift+L`（或右键菜单「Alldian：将选中内容发送到聊天」）把选区预填进输入框手动编辑
- **`@` 引用笔记与外部文件**：输入框中输入 `@` 触发笔记模糊搜索，选中的笔记内容会随当条消息一起注入上下文；`@` 后输入绝对路径（如 `C:\Users\…`）可补全并引用 **vault 外的本地文件**（目录项选中后继续往下补全，文本文件注入内容、二进制自动跳过，超 2 万字符截断）；也可在设置中开启「默认携带当前笔记」，发消息时自动附上当前打开的笔记
- **`/` 提示词模板**：内置「总结 / 翻译 / 润色」三条模板；同时读取 vault 根目录 `AI 提示词/` 下的所有 `.md` 文件作为自定义模板。`/instruction`（或 `/i`）设置**会话级指令**，每条消息都生效，输入框上方显示可移除的指令 chip
- **`$` 引用 skill**：输入 `$` 补全 `~/.claude/skills/` 与 vault `.claude/skills/` 下的所有 skill；发送时自动在消息前加「请使用 skill」说明——CLI 后端由 CLI 的 Skill 工具接管，API 后端则把 SKILL.md 正文注入上下文（截断至 1 万字符）
- **恢复 CLI 历史会话**：CLI 后端时标签栏出现历史按钮，可浏览本机 Codex 在当前 vault 跑过的所有会话（含插件外跑的），选中即绑定到新标签页，发送消息从该会话继续
- **Agent 读写笔记库**：模型可通过工具调用自主操作笔记库，工具包括 `read_file`（读文件）、`write_file`（创建/覆盖）、`edit_file`（精确字符串替换）、`search_files`（内容搜索）、`list_files`（列目录）；写类工具默认逐次弹窗审批，也可在设置或 YOLO 开关中切换为自动批准；agent 循环上限默认 10 轮（可配置）防止失控
- **Inline Edit**：选中文本后按 `Ctrl/Cmd+Shift+E`（可在快捷键设置中修改），输入改写指令 → 流式生成 → **词级 diff** 对照视图（中文按字、英文按词，删除红色删除线 / 新增绿色高亮，超长选区退化为整段对照）→ 接受（替换选区）/ 取消（CLI 后端时为一次性生成，不流式）
- **随时停止**：生成过程中点击「停止」按钮中止请求（AbortController / 杀子进程），已生成内容保留
- **兼容性兜底**：服务无 CORS 头时自动降级为非流式请求；模型报 400 且错误涉及 temperature 时（如 Kimi k3 只允许 temperature=1）自动去掉温度参数重试一次

## 安装（从源码构建）

```bash
git clone https://github.com/Heatherwww/alldian.git
cd alldian
npm install
npm run build
```

仓库自带的 `esbuild.config.mjs` 会把构建产物（`main.js`、`manifest.json`、`styles.css`）直接输出到本机测试 vault 的插件目录 `Documents/Obsidian Vault/.obsidian/plugins/alldian/`。如果你的 vault 在别处，改 `esbuild.config.mjs` 顶部的 `outdir` 即可。

然后在 Obsidian 中：**设置 → 第三方插件 → 关闭安全模式 → 已安装插件 → 启用 Alldian**。

开发时用 `npm run dev` 进入 watch 模式，改完代码在 Obsidian 里 `Ctrl+R` 重载即可。

## 订阅用户（无 API Key）：CLI 后端

ChatGPT Plus/Pro 订阅用户拿不到 API Key，可以让 Alldian 驱动**本机已登录的 Codex CLI** 作为后端——CLI 自己管理 OAuth 登录态，Alldian 只负责 spawn 子进程（headless 模式）并解析它输出的 JSONL 事件流。

**前提**：本机已安装并登录对应 CLI（CLI 后端的登录、额度、模型可用性完全由 CLI 自身管理）：

- Codex：`npm i -g @openai/codex`，然后 `codex login`

**配置**：设置 → Alldian → 添加服务商 → 类型选「Codex CLI」。字段只有三个：

- **CLI 路径**：留空自动探测（依次查：npm 全局安装位置 → PATH）；探测不到时手动填写可执行文件完整路径，或点「检测路径」验证
- **模型**：可选，留空用 CLI 默认模型。点「发现」自动列出已知可用模型（从 `~/.codex/config.toml` 与近期会话记录里找实际用过的模型），聊天头部的模型下拉也会自动带出这份列表
- **额外参数**：可选，空格分隔，原样追加给 CLI 命令行
- **连接测试**：每个服务商卡片底部的「测试」按钮发一条最小请求，立即验证模型可用性（OpenAI 类型走 HTTP ping，CLI 类型跑一次一次性生成）

**工作方式与限制**：

- CLI 以 vault 根目录为工作目录启动，CLI 自带的读写/搜索工具直接操作 vault
- 会话连续性：首轮对话后插件把 CLI 侧的 session id 存进会话数据，后续自动 `--resume` / `exec resume` 续聊；同一 Alldian 会话里换 CLI 服务商则各记各的 session
- **YOLO 开关映射**：开 = `--sandbox workspace-write`，关 = `--sandbox read-only`。注意 Codex 的 resume 会话继承首轮的沙箱模式：会话中途切换 YOLO 对已有 thread 不生效，新建会话后生效（CLI 限制）
- resume 失败自愈：CLI 侧的 session/thread 丢失或损坏时，插件自动清掉失效 id 并以全新会话重试一次，不会直接报错
- 工具调用以卡片展示（Codex 的 command_execution/file_change 等），但**审批弹窗只对 OpenAI 后端生效**——CLI 后端的权限由 CLI 自身权限系统管理
- 流式粒度：OpenAI 后端逐 token；CLI 后端按事件到达（Codex 按 agent_message 事件）
- 仅支持桌面端 Obsidian（需要 spawn 子进程）

## 配置

**设置 → Alldian** 中添加一个或多个服务商（添加时先选类型：OpenAI 兼容接口 / Codex CLI），并单选「当前使用的服务商」。OpenAI 类型的模型名可手动填写，也可点模型栏右侧的「拉取列表」从服务实时获取可用模型后下拉选择（Kimi Code 等少数服务不返回标准模型列表时仍需手动填，如 `k3`）。CLI 类型的配置见上文「订阅用户（无 API Key）：CLI 后端」。

常见服务配置示例（模型名以服务方最新文档为准，建议直接拉取列表选择）：

| 服务 | Base URL | 模型示例 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| Kimi（月之暗面） | `https://api.moonshot.cn/v1` | `kimi-k2-0905-preview` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.6` |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` |
| Ollama（本地） | `http://localhost:11434/v1` | `qwen3:8b`（API Key 可随便填） |

全局参数：

- **温度**：0–2，默认 0.7。部分模型（如 Kimi k3）只允许 temperature=1，遇到 400 报错会自动不带温度重试
- **最大输出 tokens**：默认 4096，填 0 不限制
- **系统提示词**：每次对话作为 system 消息发送
- **工具审批模式**：「每次询问」（写类工具弹窗确认）或「自动批准」

对话参数（设置页「对话」组）：

- **流式输出**：默认开启；关闭后所有请求强制走非流式路径（兼容性更好，但回复一次性出现）
- **默认携带当前笔记**：默认关闭；开启后发消息时自动把当前打开的笔记全文作为上下文（超过 2 万字符会截断并注明）
- **上下文最大消息数**：默认 50，发送给模型的历史消息条数上限，超出则从最早的开始裁剪（system 消息不受影响）
- **Agent 最大轮数**：默认 10，一次提问中「工具调用 → 回灌结果」的最大循环轮数

## 使用说明

- **打开聊天**：点击左侧 ribbon 的机器人图标，或命令面板执行「Alldian: 打开聊天侧边栏」
- **发送消息**：`Enter` 发送，`Shift+Enter` 换行
- **切换服务商 / 模型**：聊天视图顶部的两个下拉直接切换；模型下拉列出「拉取列表」缓存过的模型，选「自定义…」可手动输入，切换会写回该服务商的配置
- **YOLO 开关**：聊天视图右上角，开启后（红色高亮 + 闪电图标）写类工具自动批准，等同设置里的「自动批准」
- **选中提问**：编辑器里鼠标选中内容 → 输入框上方自动出现「选区」chip（关掉/点击别处都不影响）→ 直接发送即带上选区；也可用 `Ctrl/Cmd+Shift+L` 预填到输入框手动编辑。可在设置「发送时携带编辑器选区」关闭该行为
- **会话指令**：输入 `/instruction`（或 `/i`）选「会话指令」→ 输入指令内容后 `Enter` 保存；指令对当前会话每条消息都生效，输入框上方的指令 chip 点 `×` 可移除
- **引用 skill**：输入 `$` 选择 skill，以 `$skill名` 插入输入框，发送时生效
- **引用笔记与外部文件**：输入 `@` 后输入关键词模糊搜索 vault 笔记；输入绝对路径（如 `@C:\Users\…`）则补全本地文件，目录项选中后继续往下补全。选中后以 chip 挂在输入框上方，可点 `×` 移除
- **恢复历史会话（CLI 后端）**：标签栏的时钟图标按钮打开本机历史会话列表（按时间倒序，显示首条消息预览），点击即绑定到新标签页继续聊
- **提示词模板**：输入 `/` 选择模板，模板内容会填入输入框，可继续编辑后发送
- **Inline Edit**：在编辑器中选中文本 → `Ctrl/Cmd+Shift+E` → 输入指令 → 生成 → 查看 diff → 接受或取消
- **工具审批**：审批弹窗中展示工具名、目标文件与内容预览，点「允许」执行、「拒绝」跳过（模型会收到"用户拒绝"的结果并继续）

## 错误提示

- `401`：API Key 无效或未授权 —— 检查设置中的 Key
- `429`：请求过于频繁或额度不足 —— 稍后重试或检查账户余额
- `400` 且报错提到 temperature —— 模型不接受当前温度值（如 Kimi k3 只允许 1），插件会自动去掉温度参数重试一次，无需手动处理
- 网络连接失败 —— 检查 baseURL 是否填写正确、网络/代理是否可用
- 「未找到 Codex CLI」—— CLI 未安装或不在已知位置，在设置页手动填写 CLI 路径或点「检测路径」
- CLI 后端报 `401 / authentication` 类错误 —— CLI 登录态失效，在终端重新 `codex login`

## 目录结构

```
alldian/
├── manifest.json
├── package.json / tsconfig.json / esbuild.config.mjs
├── styles.css
└── src/
    ├── main.ts                  # 入口：注册 view / 命令 / 设置 / ribbon；旧数据迁移（补 provider.type）
    ├── settings.ts              # 设置页 + 数据模型（按 provider 类型渲染不同字段）
    ├── providers/
    │   ├── types.ts             # ProviderConfig / ChatMessage / ApiError 等基础类型
    │   └── openaiCompat.ts      # OpenAI 兼容：fetch + SSE 流式 chat completions
    ├── backends/
    │   ├── types.ts             # ChatBackend 接口与回调类型（纯类型）
    │   ├── backend.ts           # 按 provider.type 分发：openai loop / codex-cli
    │   ├── cliCommon.ts         # CLI 探测（npm 全局/PATH）+ spawn + JSONL 行解析
    │   ├── cliHistory.ts        # CLI 历史会话扫描（恢复会话入口）
    │   ├── cliModels.ts         # CLI 可用模型发现（别名 / 配置 / 使用记录）
    │   └── codexCli.ts          # Codex CLI 后端（exec --json、exec resume、--sandbox）
    ├── agent/
    │   ├── tools.ts             # 5 个 vault 工具的 schema + 实现
    │   ├── loop.ts              # OpenAI 后端的 agent 循环（轮数上限可配置，默认 10）+ 审批
    │   ├── context.ts           # @ 附件与上下文拼装（含历史消息条数裁剪）
    │   ├── externalFiles.ts     # vault 外文件的路径补全与读取
    │   ├── skills.ts            # skills 扫描与解析（$ 补全）
    │   └── wordDiff.ts          # Inline Edit 的词级 diff（中英混合切词 + LCS）
    ├── sessions/
    │   └── store.ts             # 会话 CRUD + 持久化（含 CLI 续聊 session id）
    └── ui/
        ├── ChatView.ts          # 侧边栏主视图（含顶部 provider/model/YOLO 工具条）
        ├── MessageRenderer.ts   # 消息气泡 / 工具卡片渲染
        ├── SuggestPopup.ts      # @ 与 / 的补全弹层
        ├── InlineEditModal.ts   # 选中改写 + diff 预览（兼容 CLI 后端一次性生成）
        └── ConfirmModal.ts      # 写操作审批弹窗（仅 OpenAI 后端）
```
