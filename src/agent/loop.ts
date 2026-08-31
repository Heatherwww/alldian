/**
 * Agent 循环：流式回复 → 收集 tool_calls → 审批 → 执行 → 回灌，最多 10 轮。
 * 循环直接操作会话消息数组（原地追加 assistant / tool 消息），
 * 通过 callbacks 向 UI 汇报进度。
 */
import { App } from "obsidian";
import type { AlldianSettings } from "../settings";
import { ChatMessage, ProviderConfig, ToolCall } from "../providers/types";
import { isAbortError, streamChatCompletion } from "../providers/openaiCompat";
import { executeTool, TOOL_SCHEMAS, WRITE_TOOLS } from "./tools";
import { toApiMessages } from "./context";

/** agent 循环轮次上限，防止工具调用失控 */
export const MAX_AGENT_ROUNDS = 10;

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

/** 写操作审批回调：返回 true 表示允许执行 */
export type ApprovalFn = (call: ToolCall) => Promise<boolean>;

export interface AgentLoopOptions {
	app: App;
	settings: AlldianSettings;
	provider: ProviderConfig;
	/** 会话消息（已含本轮用户消息），循环中原地追加 assistant/tool 消息 */
	messages: ChatMessage[];
	systemPrompt: string;
	signal: AbortSignal;
	requestApproval: ApprovalFn;
	callbacks: AgentCallbacks;
}

/** 返回 "done" 正常结束，"max_rounds" 达到轮次上限 */
export async function runAgentLoop(opts: AgentLoopOptions): Promise<"done" | "max_rounds"> {
	const { app, settings, provider, messages, signal } = opts;

	for (let round = 0; round < MAX_AGENT_ROUNDS; round++) {
		opts.callbacks.onRoundStart();

		// 本轮流式文本的本地累积：被中止时把已生成的部分内容存入会话
		let roundText = "";
		let result;
		try {
			result = await streamChatCompletion({
				provider,
				messages: toApiMessages(messages, opts.systemPrompt),
				tools: TOOL_SCHEMAS,
				temperature: settings.temperature,
				maxTokens: settings.maxTokens,
				signal,
				onChunk: (c) => {
					if (c.textDelta) {
						roundText += c.textDelta;
						opts.callbacks.onTextDelta(c.textDelta);
					}
				},
			});
		} catch (e) {
			if (isAbortError(e) && roundText) {
				messages.push({
					role: "assistant",
					content: roundText,
					interrupted: true,
					timestamp: Date.now(),
				});
			}
			throw e;
		}

		// 记录本轮 assistant 消息（含可能的工具调用）
		messages.push({
			role: "assistant",
			content: result.content,
			toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
			timestamp: Date.now(),
		});

		// 没有工具调用，对话收尾
		if (result.toolCalls.length === 0) return "done";

		// 逐个审批并执行工具，结果作为 tool 消息回灌
		for (const call of result.toolCalls) {
			opts.callbacks.onToolStart(call);
			let approved = true;
			if (WRITE_TOOLS.has(call.name) && settings.approvalMode === "ask") {
				approved = await opts.requestApproval(call);
			}
			let resultText: string;
			if (!approved) {
				resultText = "用户拒绝了此次操作。";
			} else {
				resultText = await executeTool(app, call);
			}
			opts.callbacks.onToolResult(call, resultText, approved);
			messages.push({
				role: "tool",
				toolCallId: call.id,
				name: call.name,
				content: resultText,
				timestamp: Date.now(),
			});
		}
	}
	return "max_rounds";
}
