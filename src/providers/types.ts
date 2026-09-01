/**
 * Alldian 数据模型：Provider 配置、聊天消息、工具调用与流式增量。
 * 同时放置 ApiError / isAbortError（纯运行时、不依赖 obsidian），
 * 便于 CLI 后端脱离 Obsidian 环境单测。
 */

/** 带 HTTP 状态码的 API 错误，message 统一为中文提示（CLI 后端复用，status 可空） */
export class ApiError extends Error {
	constructor(message: string, public readonly status?: number) {
		super(message);
		this.name = "ApiError";
	}
}

export function isAbortError(e: unknown): boolean {
	return (e as Error)?.name === "AbortError";
}

/** 后端类型：OpenAI 兼容 HTTP 接口 / 本机 Codex CLI */
export type ProviderType = "openai" | "codex-cli";

export const PROVIDER_TYPE_LABELS: Record<ProviderType, string> = {
	openai: "OpenAI 兼容接口",
	"codex-cli": "Codex CLI",
};

/** 一个服务商配置（OpenAI 兼容服务 或 本机 CLI 后端） */
export interface ProviderConfig {
	id: string;
	/** 显示名称，如 "DeepSeek" */
	name: string;
	/** 后端类型；旧数据无此字段，由 main.ts 迁移补 "openai" */
	type: ProviderType;
	/** 【openai】OpenAI 兼容接口根地址，如 https://api.deepseek.com/v1 */
	baseUrl: string;
	/** 【openai】API Key */
	apiKey: string;
	/** 模型名：openai 必填，如 deepseek-chat；CLI 可选，留空用 CLI 默认模型 */
	model: string;
	/** 设置页「拉取列表」缓存的可用模型 id（持久化，供聊天头部下拉使用） */
	knownModels?: string[];
	/** 【CLI】可执行文件路径，留空自动探测 */
	cliPath?: string;
	/** 【CLI】追加给 CLI 的额外参数（空格分隔），留空不加 */
	extraArgs?: string;
}

/** 聊天角色（与 OpenAI 对齐） */
export type ChatRole = "system" | "user" | "assistant" | "tool";

/** 一次完整的工具调用（assistant 消息上携带） */
export interface ToolCall {
	id: string;
	name: string;
	/** JSON 字符串形式的参数 */
	arguments: string;
}

/** @ 引用注入的笔记附件 */
export interface AttachedFile {
	path: string;
	content: string;
}

/** 会话中的一条消息（同时用于 UI 渲染与持久化） */
export interface ChatMessage {
	role: ChatRole;
	content: string;
	/** assistant 消息上的工具调用 */
	toolCalls?: ToolCall[];
	/** tool 消息对应的调用 id */
	toolCallId?: string;
	/** tool 消息的工具名（便于 UI 展示） */
	name?: string;
	/** user 消息引用的附件（发送时合并进上下文） */
	attachments?: AttachedFile[];
	/** 消息被手动停止时的前端标记 */
	interrupted?: boolean;
	timestamp?: number;
}

/** 流式工具调用增量（OpenAI delta.tool_calls 元素） */
export interface ToolCallDelta {
	index: number;
	id?: string;
	name?: string;
	argumentsChunk?: string;
}

/** 解析后的流式增量 */
export interface StreamChunk {
	textDelta?: string;
	toolCallDeltas?: ToolCallDelta[];
	finishReason?: string | null;
}

/** 发送给 OpenAI 兼容接口的消息结构 */
export interface ApiMessage {
	role: ChatRole;
	content: string | null;
	tool_calls?: {
		id: string;
		type: "function";
		function: { name: string; arguments: string };
	}[];
	tool_call_id?: string;
}

/** 流式请求完成后的汇总结果 */
export interface AssistantResult {
	content: string;
	toolCalls: ToolCall[];
	finishReason: string | null;
}
