# Alldian

Alldian 是一个**不依赖任何 CLI** 的 Obsidian AI 助手插件：直接通过 **OpenAI 兼容 HTTP 接口**对话，DeepSeek、Kimi、GLM、通义、Groq、OpenRouter、Ollama、LM Studio 等任何兼容 `POST /chat/completions` 的服务都能接入。

## 功能

- **侧边栏聊天**：右侧边栏对话视图，流式输出并以 Markdown 渲染；支持多会话标签页（新建 / 切换 / 删除），会话历史持久化在插件 `data.json` 中
- **`@` 引用笔记**：输入框中输入 `@` 触发笔记模糊搜索，选中的笔记内容会随当条消息一起注入上下文
- **`/` 提示词模板**：内置「总结 / 翻译 / 润色」三条模板；同时读取 vault 根目录 `AI 提示词/` 下的所有 `.md` 文件作为自定义模板
- **Agent 读写笔记库**：模型可通过工具调用自主操作笔记库，工具包括 `read_file`（读文件）、`write_file`（创建/覆盖）、`edit_file`（精确字符串替换）、`search_files`（内容搜索）、`list_files`（列目录）；写类工具默认逐次弹窗审批，也可在设置中切换为自动批准；agent 循环上限 10 轮防止失控
- **Inline Edit**：选中文本后按 `Ctrl/Cmd+Shift+E`（可在快捷键设置中修改），输入改写指令 → 流式生成 → 行级 diff 对照视图 → 接受（替换选区）/ 取消
- **随时停止**：生成过程中点击「停止」按钮中止请求（AbortController），已生成内容保留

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

## 配置

**设置 → Alldian** 中添加一个或多个服务商，并单选「当前使用的服务商」。模型名可手动填写，也可点模型栏右侧的「拉取列表」从服务实时获取可用模型后下拉选择（Kimi Code 等少数服务不返回标准模型列表时仍需手动填，如 `k3`）。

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

- **温度**：0–2，默认 0.7
- **最大输出 tokens**：默认 4096，填 0 不限制
- **系统提示词**：每次对话作为 system 消息发送
- **工具审批模式**：「每次询问」（写类工具弹窗确认）或「自动批准」

## 使用说明

- **打开聊天**：点击左侧 ribbon 的机器人图标，或命令面板执行「Alldian: 打开聊天侧边栏」
- **发送消息**：`Enter` 发送，`Shift+Enter` 换行
- **引用笔记**：输入 `@` 后输入关键词模糊搜索，选中后笔记以 chip 形式挂在输入框上方，可点 `×` 移除
- **提示词模板**：输入 `/` 选择模板，模板内容会填入输入框，可继续编辑后发送
- **Inline Edit**：在编辑器中选中文本 → `Ctrl/Cmd+Shift+E` → 输入指令 → 生成 → 查看 diff → 接受或取消
- **工具审批**：审批弹窗中展示工具名、目标文件与内容预览，点「允许」执行、「拒绝」跳过（模型会收到"用户拒绝"的结果并继续）

## 错误提示

- `401`：API Key 无效或未授权 —— 检查设置中的 Key
- `429`：请求过于频繁或额度不足 —— 稍后重试或检查账户余额
- 网络连接失败 —— 检查 baseURL 是否填写正确、网络/代理是否可用

## 目录结构

```
alldian/
├── manifest.json
├── package.json / tsconfig.json / esbuild.config.mjs
├── styles.css
└── src/
    ├── main.ts                  # 入口：注册 view / 命令 / 设置 / ribbon
    ├── settings.ts              # 设置页 + 数据模型
    ├── providers/
    │   ├── types.ts             # ChatMessage / ToolCall / StreamChunk 类型
    │   └── openaiCompat.ts      # fetch + SSE 流式 chat completions
    ├── agent/
    │   ├── tools.ts             # 5 个 vault 工具的 schema + 实现
    │   ├── loop.ts              # agent 循环（上限 10 轮）+ 审批
    │   └── context.ts           # @ 附件与上下文拼装
    ├── sessions/
    │   └── store.ts             # 会话 CRUD + 持久化
    └── ui/
        ├── ChatView.ts          # 侧边栏主视图
        ├── MessageRenderer.ts   # 消息气泡 / 工具卡片渲染
        ├── SuggestPopup.ts      # @ 与 / 的补全弹层
        ├── InlineEditModal.ts   # 选中改写 + diff 预览
        └── ConfirmModal.ts      # 写操作审批弹窗
```
