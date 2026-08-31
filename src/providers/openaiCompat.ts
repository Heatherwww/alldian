/**
 * OpenAI 兼容客户端：fetch 流式 POST {baseURL}/chat/completions，
 * 手写 SSE 解析（纯函数，便于脱离 Obsidian 单测），支持文本增量与 tool_calls 增量合并。
 */
import {
	ApiMessage,
	AssistantResult,
	ProviderConfig,
	StreamChunk,
	ToolCall,
	ToolCallDelta,
} from "./types";

/** 带 HTTP 状态码的 API 错误，message 统一为中文提示 */
export class ApiError extends Error {
	constructor(message: string, public readonly status?: number) {
		super(message);
		this.name = "ApiError";
	}
}

/**
 * SSE 解析：从缓冲区中切出所有完整事件的 data 载荷，返回剩余未完整部分。
 * 纯函数：调用方维护缓冲区，跨 chunk 的半截事件会留在 rest 里等下一段数据。
 */
export function parseSseBuffer(raw: string): { events: string[]; rest: string } {
	// 统一换行符。若 \r\n 恰好被拆在两个 chunk 里，会多出一个空事件，
	// 下面"无 data 行则跳过"的逻辑会把它忽略掉，不影响正确性。
	const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const events: string[] = [];
	let start = 0;
	while (true) {
		const end = normalized.indexOf("\n\n", start);
		if (end === -1) break; // 没有完整事件了，剩余部分留到下次
		const block = normalized.slice(start, end);
		start = end + 2;
		const dataLines: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith("data:")) {
				dataLines.push(line.slice(5).replace(/^ /, ""));
			}
		}
		if (dataLines.length > 0) events.push(dataLines.join("\n"));
	}
	return { events, rest: normalized.slice(start) };
}

/** 把流式 tool_calls 增量按 index 合并为完整 ToolCall 列表 */
export function mergeToolCallDeltas(acc: ToolCall[], deltas: ToolCallDelta[]): ToolCall[] {
	const out = acc.map((t) => ({ ...t }));
	for (const d of deltas) {
		const i = typeof d.index === "number" ? d.index : out.length;
		while (out.length <= i) out.push({ id: "", name: "", arguments: "" });
		const prev = out[i];
		out[i] = {
			// id 一般只在首个增量里出现，取先到的；name/arguments 按流式拼接
			id: prev.id || d.id || "",
			name: prev.name + (d.name ?? ""),
			arguments: prev.arguments + (d.argumentsChunk ?? ""),
		};
	}
	return out;
}

export function isAbortError(e: unknown): boolean {
	return (e as Error)?.name === "AbortError";
}

/** 从错误响应体里提取可读信息（各家服务格式不一，尽量取 error.message） */
function extractErrorDetail(body: string): string {
	try {
		const j = JSON.parse(body);
		return j?.error?.message ?? j?.message ?? "";
	} catch {
		return body.trim().slice(0, 300);
	}
}

/** HTTP 状态码 → 中文错误提示 */
function mapHttpError(status: number, body: string): ApiError {
	const detail = extractErrorDetail(body);
	const suffix = detail ? `：${detail}` : "";
	if (status === 401) {
		return new ApiError(`API Key 无效或未授权（401），请检查设置中的 API Key${suffix}`, status);
	}
	if (status === 429) {
		return new ApiError(`请求过于频繁或额度不足（429），请稍后重试或检查账户余额${suffix}`, status);
	}
	return new ApiError(`请求失败（HTTP ${status}）${suffix}`, status);
}

export interface StreamChatOptions {
	provider: ProviderConfig;
	messages: ApiMessage[];
	/** OpenAI tool calling 的 tools 定义；不传则为普通对话 */
	tools?: unknown[];
	temperature?: number;
	maxTokens?: number;
	signal?: AbortSignal;
	onChunk?: (chunk: StreamChunk) => void;
}

/**
 * 发起一次流式 chat completion。
 * 通过 onChunk 回调文本与 tool_calls 增量，返回汇总后的完整结果。
 * 网络错误 / 401 / 429 等抛出中文 ApiError；用户停止时抛出 AbortError。
 */
export async function streamChatCompletion(opts: StreamChatOptions): Promise<AssistantResult> {
	const { provider } = opts;
	const url = provider.baseUrl.replace(/\/+$/, "") + "/chat/completions";

	const body: Record<string, unknown> = {
		model: provider.model,
		messages: opts.messages,
		stream: true,
	};
	if (opts.temperature !== undefined) body.temperature = opts.temperature;
	if (opts.maxTokens !== undefined && opts.maxTokens > 0) body.max_tokens = opts.maxTokens;
	if (opts.tools && opts.tools.length > 0) {
		body.tools = opts.tools;
		body.tool_choice = "auto";
	}

	let resp: Response;
	try {
		resp = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${provider.apiKey}`,
			},
			body: JSON.stringify(body),
			signal: opts.signal ?? null,
		});
	} catch (e) {
		if (isAbortError(e)) throw e;
		throw new ApiError(`网络连接失败，请检查 baseURL 与网络连接（${(e as Error)?.message ?? e}）`);
	}

	if (!resp.ok) {
		const text = await resp.text().catch(() => "");
		throw mapHttpError(resp.status, text);
	}
	if (!resp.body) throw new ApiError("响应没有内容流（body 为空）");

	const reader = resp.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let content = "";
	let toolCalls: ToolCall[] = [];
	let finishReason: string | null = null;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const parsed = parseSseBuffer(buffer);
			buffer = parsed.rest;
			for (const data of parsed.events) {
				const payload = data.trim();
				if (payload === "[DONE]") continue;
				let json: any;
				try {
					json = JSON.parse(payload);
				} catch {
					continue; // 忽略坏行（心跳、注释等）
				}
				const choice = json?.choices?.[0];
				if (!choice) continue;
				const delta = choice.delta ?? {};
				if (typeof delta.content === "string" && delta.content.length > 0) {
					content += delta.content;
					opts.onChunk?.({ textDelta: delta.content });
				}
				if (Array.isArray(delta.tool_calls)) {
					const deltas: ToolCallDelta[] = delta.tool_calls.map((t: any, i: number) => ({
						index: typeof t?.index === "number" ? t.index : i,
						id: t?.id,
						name: t?.function?.name,
						argumentsChunk: t?.function?.arguments,
					}));
					toolCalls = mergeToolCallDeltas(toolCalls, deltas);
					opts.onChunk?.({ toolCallDeltas: deltas });
				}
				if (choice.finish_reason) finishReason = choice.finish_reason;
			}
		}
	} finally {
		reader.releaseLock();
	}

	return { content, toolCalls, finishReason };
}

/** 从 OpenAI 兼容服务拉取当前可用模型 id 列表（GET {baseURL}/models） */
export async function fetchModelIds(baseUrl: string, apiKey: string): Promise<string[]> {
	const url = baseUrl.replace(/\/+$/, "") + "/models";
	let resp: Response;
	try {
		resp = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
	} catch (e) {
		throw new ApiError(`网络连接失败，请检查 baseURL 与网络连接（${(e as Error)?.message ?? e}）`);
	}
	if (!resp.ok) {
		const text = await resp.text().catch(() => "");
		throw mapHttpError(resp.status, text);
	}
	const json: any = await resp.json().catch(() => null);
	if (!Array.isArray(json?.data)) {
		throw new ApiError("该服务的 /models 返回格式不符，请手动填写模型名");
	}
	return json.data
		.map((m: any) => m?.id)
		.filter((x: unknown): x is string => typeof x === "string" && x.length > 0)
		.sort();
}
