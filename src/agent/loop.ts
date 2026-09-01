/**
 * Agent 循环：流式回复 → 收集 tool_calls → 审批 → 执行 → 回灌，
 * 轮数上限取 settings.maxAgentRounds（默认 10）。
 * 循环直接操作会话消息数组（原地追加 assistant / tool 消息），
 * 通过 callbacks 向 UI 汇报进度。
 */
import { App } from "obsidian";
import type { AlldianSettings } from "../settings";
import { ChatMessage, ProviderConfig } from "../providers/types";
import { isAbortError, streamChatCompletion } from "../providers/openaiCompat";
import { executeTool, TOOL_SCHEMAS, WRITE_TOOLS } from "./tools";
import { toApiMessages } from "./context";
import type { AgentCallbacks, ApprovalFn } from "../backends/types";

/** agent 循环轮次上限的默认值（设置页可改），防止工具调用失控 */
export const MAX_AGENT_ROUNDS = 10;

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
	const maxRounds = settings.maxAgentRounds > 0 ? settings.maxAgentRounds : MAX_AGENT_ROUNDS;

	for (let round = 0; round < maxRounds; round++) {
		opts.callbacks.onRoundStart();

		// 本轮流式文本的本地累积：被中止时把已生成的部分内容存入会话
		let roundText = "";
		let result;
		try {
			result = await streamChatCompletion({
				provider,
				messages: toApiMessages(messages, opts.systemPrompt, settings.maxContextMessages),
				tools: TOOL_SCHEMAS,
				temperature: settings.temperature,
				maxTokens: settings.maxTokens,
				stream: settings.streamingEnabled,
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

		// 逐个审批并执行工具，结果作为 tool 消息回灌；全程感知停止信号
		for (const call of result.toolCalls) {
			if (signal.aborted) {
				// 已停止：剩余工具不再审批/执行，统一标记「已停止」
				opts.callbacks.onToolStart(call);
				opts.callbacks.onToolResult(call, "（已停止）", false);
				messages.push({
					role: "tool",
					toolCallId: call.id,
					name: call.name,
					content: "（已停止）",
					timestamp: Date.now(),
				});
				continue;
			}
			opts.callbacks.onToolStart(call);
			let approved = true;
			if (WRITE_TOOLS.has(call.name) && settings.approvalMode === "ask") {
				approved = await opts.requestApproval(call);
			}
			if (signal.aborted) {
				// 审批返回时用户已停止：跳过执行
				opts.callbacks.onToolResult(call, "（已停止）", false);
				messages.push({
					role: "tool",
					toolCallId: call.id,
					name: call.name,
					content: "（已停止）",
					timestamp: Date.now(),
				});
				continue;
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
		// 工具处理完但用户已停止：结束循环，不再发起下一轮请求
		if (signal.aborted) {
			const err = new Error("已停止");
			err.name = "AbortError";
			throw err;
		}
	}
	return "max_rounds";
}
