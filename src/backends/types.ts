/**
 * 后端抽象（纯类型文件，全部 type-only 导入，构建时会被擦除）：
 * ChatView 只面向 BackendRunOptions / runBackend 分发函数；
 * OpenAI 兼容后端 = 现有 agent loop，CLI 后端 = spawn 子进程跑 headless CLI。
 */
import type { App } from "obsidian";
import type { AlldianSettings } from "../settings";
import type { ProviderConfig, ToolCall } from "../providers/types";
import type { ChatSession } from "../sessions/store";

export interface AgentCallbacks {
	/** 每轮开始时调用（UI 开一个新的 assistant 气泡） */
	onRoundStart(): void;
	/** 流式文本增量 */
	onTextDelta(delta: string): void;
	/** 模型发起了一个工具调用 */
	onToolStart(call: ToolCall): void;
	/** 工具执行完成（或被拒绝） */
	onToolResult(call: ToolCall, result: string, approved: boolean): void;
}

/** 写操作审批回调：返回 true 表示允许执行（仅 openai 后端使用） */
export type ApprovalFn = (call: ToolCall) => Promise<boolean>;

export type BackendRunResult = "done" | "max_rounds";

/** 全后端通用的运行参数（ChatView 组装） */
export interface BackendRunOptions {
	app: App;
	settings: AlldianSettings;
	provider: ProviderConfig;
	/** 当前会话（本轮用户消息已 push 到 messages 末尾）：
	 *  openai 后端原地追加 assistant/tool 消息；CLI 后端读写 cliSessions 续聊 id */
	session: ChatSession;
	systemPrompt: string;
	signal: AbortSignal;
	/** 写操作审批弹窗回调（CLI 后端不用，权限由 CLI 自身管理） */
	requestApproval: ApprovalFn;
	callbacks: AgentCallbacks;
	/** vault 根目录，作为 CLI 的工作目录；非文件系统 vault 为空字符串 */
	vaultRoot: string;
}

/** CLI 后端的精简参数（不含 obsidian App，便于脱离 Obsidian 用 node 单测） */
export interface CliBackendOptions {
	settings: AlldianSettings;
	provider: ProviderConfig;
	session: ChatSession;
	systemPrompt: string;
	signal: AbortSignal;
	callbacks: AgentCallbacks;
	vaultRoot: string;
}

export interface ChatBackend {
	run(opts: BackendRunOptions): Promise<BackendRunResult>;
}
